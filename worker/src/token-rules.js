// custom GitHub MCP - which GitHub token to use: per-repository rules (#156) and internal actions (#157).
// Shared by BOTH sides (keep dependency-free): the Worker validates and stores them (KV "extra_tokens", admin page ->
// "Token rules"), the runner gets them from GET /runner/tokens every 60 s (runner/token-pool.mjs applies them).
//
// Repository rules (server-wide, optional, first match wins):
//   "owner/repo = main"            prefer the main token (the owner's PAT) for this repository
//   "owner/* = reserve"            prefer the reserve GitHub App for every repository of owner
//   "friend/game = friend only"    only the extra token "friend"; if it cannot do the call, the call is refused
// A rule NEVER widens what a connection may use (connection -> "GitHub tokens it may use" / "extra tokens" still
// apply) and an explicit per-call `token` argument or a connection pin wins over it. A preferred token that cannot do
// the call (not allowed, not set up, out of calls, no access) falls back to the normal choice; "only" refuses instead.
//
// Internal actions (INTERNAL_TOKEN): GitHub calls the server makes for itself, not as a tool result:
//   audit  - writing the audit log (AUDIT_LOG_REPO)
//   labels - repository look-ups for the IFC labels on results
//   guards - read-only safety checks before writes (workflow-file guard)
//   polling - wait_for_checks polls (#164: many small reads; default "reserve" to spare the owner's 5,000/h). A "soft"
//             area: a repository rule or an extra token for the repository still comes first.
//   logs   - #172 (b): copying finished runner job logs to LOG_KEEP_REPO (default "reserve")
// Value: "auto" (the normal choice, main token until it runs low) | "user" | "reserve", or per area:
// "audit=reserve, labels=auto, guards=user" ("*=reserve" sets the rest). Unset areas take INTERNAL_DEFAULTS
// (audit/labels/guards auto, polling/logs reserve). A choice that cannot run falls back to auto.

export const RULE_MAX = 100;
export const INTERNAL_AREAS = ["audit", "labels", "guards", "polling", "logs"];
export const INTERNAL_DEFAULTS = { audit: "auto", labels: "auto", guards: "auto", polling: "reserve", logs: "reserve" };
// #164: areas whose choice only replaces the main/reserve pick; repository rules and extra tokens still apply first.
export const SOFT_INTERNAL_AREAS = new Set(["polling"]);
const ALIASES = { main: "main", mine: "main", me: "main", pat: "main", user: "main", primary: "main",
  reserve: "reserve", app: "reserve", bot: "reserve" };
const EXTRA_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// Agent review G16 (2026-12-13): words with a meaning of their own in rules / connection lists can't be extra-token
// names - "bot" or "user" typed in a rule meant the reserve App / main token, not a token of that name.
export const RESERVED_TOKEN_NAMES = new Set(["primary", "app", "reserve_pat", "main", "mine", "me", "pat", "user", "reserve", "bot",
  "auto", "default", "all", "none", "on", "off", "yes", "no"]);
const PATTERN_RE = /^[A-Za-z0-9_.*-]{1,100}\/[A-Za-z0-9_.*-]{1,100}$/;

// "main" | "reserve" | an extra token name | null (invalid).
export function normRuleToken(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (Object.hasOwn(ALIASES, s)) return ALIASES[s]; // low list: "constructor" was a valid token name
  return EXTRA_NAME_RE.test(s) || /^app:[a-z0-9][a-z0-9-]{0,38}$/.test(s) ? s : null; // #187 app:<account>
}

// One rule from { repo, token, only } or a text line "owner/repo = token [only]". -> { rule } | { error }
export function parseRule(x) {
  let repo, token, only = false;
  if (typeof x === "string") {
    const m = /^\s*([^=\s]+)\s*=\s*([^\s]+)(?:\s+(only|prefer))?\s*$/i.exec(x);
    if (!m) return { error: `"${x.slice(0, 60)}": write owner/repo = token (main, reserve or an extra token name), optionally followed by "only"` };
    [, repo, token] = m; only = /^only$/i.test(m[3] || "");
  } else if (x && typeof x === "object") {
    repo = x.repo; token = x.token; only = x.only === true || x.only === "true" || x.mode === "only";
  } else return { error: "a rule is a line of text or { repo, token, only }" };
  repo = String(repo ?? "").trim();
  if (!PATTERN_RE.test(repo)) return { error: `"${repo.slice(0, 60)}": the repository must be owner/repo (* allowed, e.g. owner/* or */docs)` };
  const t = normRuleToken(token);
  if (!t) return { error: `"${String(token).slice(0, 40)}": the token must be main, reserve or an extra token name` };
  return { rule: { repo: repo.toLowerCase(), token: t, only } };
}

// Text (lines, ";" also separates) or a list -> { rules, errors }. Blank lines and lines starting with # are skipped.
export function parseRepoRules(input) {
  const items = Array.isArray(input) ? input
    // 2026-12-11 (owner): "# ..." comment lines AND a trailing "# note" after a rule are allowed (no repository or
    // token name contains "#"). The admin page keeps the text as typed (extra-tokens.js repo_rules_raw).
    : String(input ?? "").split(/[\n;]+/).map((l) => l.replace(/#.*$/, "").trim()).filter(Boolean);
  const rules = [], errors = [];
  for (const it of items) {
    const r = parseRule(it);
    if (r.error) errors.push(r.error); else rules.push(r.rule);
  }
  if (rules.length > RULE_MAX) { errors.push(`at most ${RULE_MAX} rules`); rules.length = RULE_MAX; }
  return { rules, errors };
}

export const ruleText = (r) => `${r.repo} = ${r.token}${r.only ? " only" : ""}`;

const globRe = (g) => new RegExp("^" + g.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$", "i");
// First rule whose pattern matches owner/repo, or null.
export function ruleFor(rules, owner, repo) {
  if (!Array.isArray(rules) || !rules.length || !owner || !repo) return null;
  const k = `${owner}/${repo}`.toLowerCase();
  for (const r of rules) { try { if (globRe(r.repo).test(k)) return r; } catch {} }
  return null;
}

const CHOICES = { auto: "auto", user: "user", main: "user", mine: "user", pat: "user", reserve: "reserve", app: "reserve", bot: "reserve" };
// INTERNAL_TOKEN text -> { value: { audit, labels, guards, polling, logs }, canonical, error? }. Empty = INTERNAL_DEFAULTS
// (canonical ""); one word = every area; invalid -> INTERNAL_DEFAULTS + error. canonical is "" for the defaults, one
// word when all areas agree, else every area listed.
export function parseInternalToken(raw) {
  const all = (c) => Object.fromEntries(INTERNAL_AREAS.map((a) => [a, c]));
  const defaults = () => ({ ...INTERNAL_DEFAULTS });
  const canon = (v) => {
    if (INTERNAL_AREAS.every((a) => v[a] === INTERNAL_DEFAULTS[a])) return "";
    if (INTERNAL_AREAS.every((a) => v[a] === v[INTERNAL_AREAS[0]])) return v[INTERNAL_AREAS[0]];
    return INTERNAL_AREAS.map((a) => `${a}=${v[a]}`).join(",");
  };
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "" || s === "default") return { value: defaults(), canonical: "" };
  if (Object.hasOwn(CHOICES, s)) { const v = all(CHOICES[s]); return { value: v, canonical: canon(v) }; }
  let star = null;
  const set = {};
  for (const part of s.split(/[\s,;]+/).filter(Boolean)) {
    const m = /^([a-z*]+)=([a-z]+)$/.exec(part);
    if (!m) return { value: defaults(), canonical: "", error: `INTERNAL_TOKEN: "${part.slice(0, 30)}" is not area=choice (areas ${INTERNAL_AREAS.join(", ")}, *; choices auto, user, reserve)` };
    const c = Object.hasOwn(CHOICES, m[2]) ? CHOICES[m[2]] : null;
    if (!c) return { value: defaults(), canonical: "", error: `INTERNAL_TOKEN: "${m[2]}" is not auto, user or reserve` };
    if (m[1] === "*") star = c;
    else if (INTERNAL_AREAS.includes(m[1])) set[m[1]] = c;
    else return { value: defaults(), canonical: "", error: `INTERNAL_TOKEN: "${m[1]}" is not an area (${INTERNAL_AREAS.join(", ")}, *)` };
  }
  const v = {};
  for (const a of INTERNAL_AREAS) v[a] = set[a] || star || INTERNAL_DEFAULTS[a];
  return { value: v, canonical: canon(v) };
}
