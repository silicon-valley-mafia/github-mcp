// custom GitHub MCP Worker - extra GitHub tokens, source A (TODO #131).
// PATs of OTHER accounts (e.g. a friend's PAT for a joint project) added on the admin page. Stored in KV
// "extra_tokens" encrypted with AES-GCM; the key is derived (HKDF-SHA256) from RUNNER_KEY, so a KV dump alone does
// not reveal a token. The runner fetches the decrypted list from GET /runner/tokens with its runner key every 60 s and
// picks a token per call (runner/extra-tokens.mjs). The admin page only ever sees name, account, hint, expiry.
// KV shape: { version, prefer_default: "mine"|"this", tokens: [{ name, enc, iv, hint, prefer, account, expires, added_at }] }
// 2026-12-13 (owner): a GitHub App can be added the same way (action add_app: name, App ID, private key). Same list,
// kind "app": { name, kind, app_id, enc/iv = the sealed PEM key, hint "App <slug>", account "<slug>[bot]", app_owner,
// installations [login], installs, expires "never", prefer, added_at }. The runner mints its installation tokens.
import { parseRepoRules, parseInternalToken, ruleText } from "./token-rules.js";
import { RESERVED_TOKEN_NAMES } from "./token-rules.js";
import { normalizePem, validAppId, checkApp } from "./app-key.js";
export const EXTRA_KV = "extra_tokens";
export const EXTRA_MAX = 20;
export const EXTRA_PREFS = ["mine", "this"];
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED = new Set(["primary", "app", "reserve_pat", "main", "mine"]);
export const validExtraName = (n) => NAME_RE.test(String(n || "")) && !RESERVED.has(String(n));
// Agent review G16 (2026-12-13): a NEW name may not be a keyword of rules / connection lists either ("bot", "user",
// "all", "none", ...). Tokens already stored under such a name keep working (validExtraName above).
export const newExtraNameOk = (n) => validExtraName(n) && !RESERVED_TOKEN_NAMES.has(String(n));
const NEW_NAME_ERR = "name: 1-32 of a-z 0-9 _ -, and not a keyword (" + [...RESERVED_TOKEN_NAMES].join(", ") + ")";

const enc = new TextEncoder();
const b64 = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8)));
const unb64 = (s) => Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));

async function keyOf(secret) {
  if (!secret || String(secret).length < 16) throw new Error("RUNNER_KEY is not set (needed to encrypt extra tokens)");
  const base = await crypto.subtle.importKey("raw", enc.encode(String(secret)), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("custom-github-mcp/extra-tokens/v1"), info: enc.encode("aes-gcm") },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
export async function sealToken(secret, token) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyOf(secret), enc.encode(String(token)));
  return { enc: b64(ct), iv: b64(iv) };
}
export async function openToken(secret, rec) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(rec.iv) }, await keyOf(secret), unb64(rec.enc));
  return new TextDecoder().decode(pt);
}

export async function loadExtra(env) {
  const d = env.STATE ? await env.STATE.get(EXTRA_KV, "json") : null;
  return { version: Number((d && d.version) || 0), prefer_default: EXTRA_PREFS.includes(d && d.prefer_default) ? d.prefer_default : "mine",
    tokens: Array.isArray(d && d.tokens) ? d.tokens : [],
    // #156 / #157 (token-rules.js): per-repository token rules and the internal-actions choice.
    repo_rules: Array.isArray(d && d.repo_rules) ? parseRepoRules(d.repo_rules).rules : [],
    // 2026-12-11 (owner): the rules text as typed, so "# ..." comment lines survive a save
    repo_rules_raw: typeof (d && d.repo_rules_raw) === "string" ? d.repo_rules_raw : "",
    internal_token: typeof (d && d.internal_token) === "string" ? parseInternalToken(d.internal_token).canonical : "" };
}
async function saveExtra(env, d) {
  d.version = (Number(d.version) || 0) + 1;
  await env.STATE.put(EXTRA_KV, JSON.stringify(d));
  return d;
}
// What the admin page sees: never the token.
export function publicView(d) {
  return { prefer_default: d.prefer_default, max: EXTRA_MAX,
    tokens: d.tokens.map((t) => ({ name: t.name, account: t.account || null, hint: t.hint || "", prefer: t.prefer || "default",
      expires: t.expires || null, added_at: t.added_at || null,
      ...(t.kind === "app" ? { kind: "app", app_id: t.app_id, app_owner: t.app_owner || null, installations: t.installations || [], installs: t.installs || 0 } : {}) })),
    repo_rules: d.repo_rules || [], repo_rules_text: rulesTextOf(d), internal_token: d.internal_token || "" };
}
// The text shown on the admin page: as typed (with its comments) when it still means exactly the saved rules, else
// the rules written out one per line.
export function rulesTextOf(d) {
  const rules = (d && d.repo_rules) || [];
  const canon = rules.map(ruleText).join("\n");
  const raw = d && typeof d.repo_rules_raw === "string" ? d.repo_rules_raw : "";
  if (raw && parseRepoRules(raw).rules.map(ruleText).join("\n") === canon) return raw;
  return canon;
}

// GitHub check of a new token: the account it belongs to + its expiry ("never" for none).
async function checkWithGitHub(token, fetchImpl) {
  const r = await fetchImpl("https://api.github.com/user", { headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json",
    "user-agent": "custom-github-mcp-worker", "x-github-api-version": "2022-11-28" } });
  if (r.status === 401) return { error: "GitHub rejected this token (mistyped, revoked or expired)" };
  if (r.status !== 200) return { error: `GitHub answered HTTP ${r.status} to GET /user; try again` };
  const d = await r.json().catch(() => ({}));
  const ex = r.headers.get("github-authentication-token-expiration");
  return { account: d && d.login ? String(d.login) : null, expires: ex ? String(ex) : "never" };
}

// Admin API body { action: add | remove | prefer | default, ... } -> { ok, ...publicView } or { error, status }.
export async function extraAdmin(env, b, { fetchImpl = fetch, primaryLogin = null, now = () => new Date() } = {}) {
  const d = await loadExtra(env);
  const action = String((b && b.action) || "");
  const name = String((b && b.name) || "").trim().toLowerCase();
  const pref = (v) => { const s = String(v || "default").trim().toLowerCase(); return s === "default" || EXTRA_PREFS.includes(s) ? s : null; };
  if (action === "add") {
    const token = String((b && b.token) || "").trim();
    if (!newExtraNameOk(name)) return { status: 400, error: NEW_NAME_ERR };
    if (d.tokens.some((t) => t.name === name)) return { status: 409, error: `a token named "${name}" exists; remove it first to replace it` };
    if (d.tokens.length >= EXTRA_MAX) return { status: 400, error: `at most ${EXTRA_MAX} extra tokens` };
    if (!/^[A-Za-z0-9_]{20,255}$/.test(token)) return { status: 400, error: "that does not look like a GitHub token (ghp_..., github_pat_...)" };
    if (env.MCP_GH_PAT && token === env.MCP_GH_PAT) return { status: 400, error: "this is the main token itself" };
    const p = pref(b.prefer);
    if (!p) return { status: 400, error: "prefer: default, mine or this" };
    const c = await checkWithGitHub(token, fetchImpl);
    if (c.error) return { status: 400, error: c.error };
    if (!primaryLogin && env.MCP_GH_PAT) { try { primaryLogin = (await checkWithGitHub(env.MCP_GH_PAT, fetchImpl)).account || null; } catch {} }
    if (primaryLogin && c.account && c.account.toLowerCase() === String(primaryLogin).toLowerCase())
      return { status: 400, error: `this token belongs to ${c.account}, the main account: it reaches nothing new` };
    const s = await sealToken(env.RUNNER_KEY, token);
    d.tokens.push({ name, ...s, hint: `${token.slice(0, 4)}…${token.slice(-4)}`, prefer: p, account: c.account, expires: c.expires, added_at: now().toISOString() });
    await saveExtra(env, d);
    return { ok: true, added: { name, account: c.account, expires: c.expires }, ...publicView(d) };
  }
  // An extra GitHub App: App ID (or Client ID) + private key (.pem). Checked once with GitHub (GET /app), then sealed.
  if (action === "add_app") {
    const appId = String((b && b.app_id) || "").trim();
    if (!newExtraNameOk(name)) return { status: 400, error: NEW_NAME_ERR };
    if (d.tokens.some((t) => t.name === name)) return { status: 409, error: `a token or App named "${name}" exists; remove it first to replace it` };
    if (d.tokens.length >= EXTRA_MAX) return { status: 400, error: `at most ${EXTRA_MAX} extra tokens and Apps together` };
    if (!validAppId(appId)) return { status: 400, error: "App ID: the number on the App's settings page (or its Client ID, Iv...)" };
    if (d.tokens.some((t) => t.kind === "app" && String(t.app_id) === appId)) return { status: 409, error: `App ${appId} is already on the list` };
    const raw = String((b && b.private_key) || "");
    if (raw.length > 10000) return { status: 400, error: "the private key is longer than 10,000 characters" };
    const k = normalizePem(raw);
    if (!k) return { status: 400, error: "private key: paste the whole .pem file (-----BEGIN RSA PRIVATE KEY----- ... END ...)" };
    const p = pref(b.prefer);
    if (!p) return { status: 400, error: "prefer: default, mine or this" };
    const c = await checkApp(appId, k.pem, fetchImpl);
    if (c.error) return { status: 400, error: c.error };
    const s = await sealToken(env.RUNNER_KEY, k.pem);
    d.tokens.push({ name, kind: "app", app_id: appId, ...s, hint: `App ${c.slug || appId}`, prefer: p, account: c.slug ? `${c.slug}[bot]` : null,
      app_owner: c.owner, installations: c.installations, installs: c.installs, expires: "never", added_at: now().toISOString() });
    await saveExtra(env, d);
    return { ok: true, added: { name, account: c.slug ? `${c.slug}[bot]` : null, expires: "never", installs: c.installs, installations: c.installations }, ...publicView(d) };
  }
  if (action === "remove") {
    const n = d.tokens.length;
    d.tokens = d.tokens.filter((t) => t.name !== name);
    if (d.tokens.length === n) return { status: 404, error: `no token named "${name}"` };
    await saveExtra(env, d);
    return { ok: true, ...publicView(d) };
  }
  if (action === "prefer") {
    const t = d.tokens.find((x) => x.name === name);
    const p = pref(b.prefer);
    if (!t) return { status: 404, error: `no token named "${name}"` };
    if (!p) return { status: 400, error: "prefer: default, mine or this" };
    t.prefer = p;
    await saveExtra(env, d);
    return { ok: true, ...publicView(d) };
  }
  if (action === "default") {
    const p = String((b && b.prefer) || "").trim().toLowerCase();
    if (!EXTRA_PREFS.includes(p)) return { status: 400, error: "default preference: mine or this" };
    d.prefer_default = p;
    await saveExtra(env, d);
    return { ok: true, ...publicView(d) };
  }
  // #156: replace the whole rule list (text lines or [{ repo, token, only }]). A rule naming an unknown extra token is
  // refused here (secret EXTRA_GH_PATS names are allowed via b.known: the runner reports them in its status).
  if (action === "rules") {
    const p = parseRepoRules(b.rules);
    if (p.errors.length) return { status: 400, error: p.errors.join("; ") };
    const known = new Set(["main", "reserve", ...d.tokens.map((t) => t.name), ...(Array.isArray(b.known) ? b.known.map((x) => String(x).toLowerCase()) : [])]);
    const unknown = [...new Set(p.rules.map((r) => r.token).filter((t) => !known.has(t) && !t.startsWith("app:")))];
    if (unknown.length) return { status: 400, error: `no extra token named ${unknown.map((u) => `"${u}"`).join(", ")} (add it first, or use main / reserve)` };
    if (typeof b.rules === "string" && b.rules.length > 20000) return { status: 400, error: "the rules text is longer than 20,000 characters" };
    d.repo_rules = p.rules;
    d.repo_rules_raw = typeof b.rules === "string" ? b.rules.replace(/\r\n/g, "\n").replace(/\s+$/, "") : "";
    await saveExtra(env, d);
    return { ok: true, ...publicView(d) };
  }
  // #157: which token the server's own GitHub calls use.
  if (action === "internal") {
    const p = parseInternalToken(b.value);
    if (p.error) return { status: 400, error: p.error };
    d.internal_token = p.canonical;
    await saveExtra(env, d);
    return { ok: true, ...publicView(d) };
  }
  return { status: 400, error: "action: add, add_app, remove, prefer, default, rules or internal" };
}

// POST /runner/tokens/status (runner key checked by the caller): the runner's view of every extra token (admin and
// secret ones) - enabled / reason / account / repo count / expiry. Never a token: only known short fields are kept.
export const STATUS_KV = "extra_tokens_status";
const str = (v, n) => (v === null || v === undefined ? null : String(v).slice(0, n));
export async function saveRunnerStatus(env, b, now = () => new Date()) {
  const arr = Array.isArray(b && b.tokens) ? b.tokens.slice(0, 50) : null;
  if (!arr) return { status: 400, error: "tokens must be a list" };
  const tokens = arr.filter((t) => t && validExtraName(t.name)).map((t) => ({
    name: t.name, source: t.source === "secret" ? "secret" : "admin", enabled: t.enabled !== false, reason: str(t.reason, 200),
    account: str(t.account, 40), repos: Number.isFinite(Number(t.repos)) ? Math.max(0, Math.round(Number(t.repos))) : 0,
    token_expires_at: str(t.token_expires_at, 40),
    // #176: GitHub's hourly limit for the token's account, and the runner's warning when it is below 5,000.
    limit: Number.isFinite(Number(t.limit)) && t.limit !== null ? Math.max(0, Math.round(Number(t.limit))) : null,
    warning: str(t.warning, 300),
    ...(t.kind === "app" ? { kind: "app", installs: Number.isFinite(Number(t.installs)) ? Math.max(0, Math.round(Number(t.installs))) : 0 } : {}),
  }));
  const env_errors = (Array.isArray(b.env_errors) ? b.env_errors : []).slice(0, 20).map((x) => String(x).slice(0, 160));
  const d = { at: now().toISOString(), tokens, env_errors };
  await env.STATE.put(STATUS_KV, JSON.stringify(d));
  return { ok: true, saved: tokens.length };
}
export async function loadRunnerStatus(env) {
  const d = env.STATE ? await env.STATE.get(STATUS_KV, "json") : null;
  return d && Array.isArray(d.tokens) ? d : null;
}

// GET /runner/tokens (runner key checked by the caller): the decrypted list for the runner.
export async function runnerTokens(env) {
  const d = await loadExtra(env);
  const tokens = [];
  const errors = [];
  for (const t of d.tokens) {
    try {
      if (t.kind === "app") tokens.push({ name: t.name, kind: "app", app_id: t.app_id, key: await openToken(env.RUNNER_KEY, t), prefer: t.prefer || "default" });
      else tokens.push({ name: t.name, token: await openToken(env.RUNNER_KEY, t), prefer: t.prefer || "default" });
    }
    catch { errors.push(`${t.name}: cannot be decrypted (RUNNER_KEY changed?); remove and add it again`); }
  }
  return { version: d.version, prefer_default: d.prefer_default, tokens, repo_rules: d.repo_rules, internal_token: d.internal_token,
    ...(errors.length ? { errors } : {}) };
}
