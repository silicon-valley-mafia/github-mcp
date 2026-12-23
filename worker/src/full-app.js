// full_app (owner 2026-12-15): one tool that runs ANY GitHub REST command a GitHub App with every permission can call
// (the "full App", e.g. svm-mcp-full), chosen by name from a generated catalog (full-app-catalog.js: 1242 commands,
// 112 permissions, each with a risk level 1-5). Shared by the Worker (judges each call) and the runner (runs it).
//
// Control (admin page -> App commands):
//   * global switch (KV "full_app_cfg" { on, app }): off = the tool is hidden and refused for EVERY connection, even
//     those allowed to use it; app = which extra App's installation tokens it uses;
//   * per connection (profile field full_app): "off" (default) | { max_risk 1-5, allow [patterns], deny [patterns] }.
//     Patterns: command globs (delete-*), perm:<permission> (perm:issues), kind:R|O|U|E, cat:<docs category>.
//     A deny always wins; with an allow list a command must match one entry.
// Every call is turned into the equivalent github_api request and judged by the same rules as github_api (tier,
// repos, write branches, protected paths, workflow files and the code guard), so nothing the connection could not do
// through github_api becomes possible here except reaching owners only the full App reaches.
import { FULL_APP_ROWS, FULL_APP_PERMISSIONS, FULL_APP_SOURCE, FULL_APP_JWT_ROWS } from "./full-app-catalog.js";
import { FULL_APP_FIELDS } from "./full-app-fields.js";

export const FULL_APP_TOOL_NAME = "full_app";
export const RISK_TEXT = { 1: "harmless read", 2: "sensitive read", 3: "normal write", 4: "destructive / security write", 5: "critical / account-wide" };
export const KIND_TEXT = { R: "repository", O: "organization", U: "user account", E: "enterprise", A: "the App itself (signed with its key)", G: "GraphQL (any scope)" };
export const FULL_APP_CFG_KEY = "full_app_cfg";

// Second pass (gaAA01 #14): App-level endpoints, signed with the App's own key (JWT), not an installation token.
// Not in GitHub's permission list (no permission needed), so listed here. kind "A" = the App itself.
// [command, method, path, risk, effect, docs category, docs subcategory]
export const APP_JWT_ROWS = FULL_APP_JWT_ROWS; // generated (scripts/full-app-risk.json app_level + overrides)
let byName = null;
export function catalog() {
  if (byName) return byName;
  byName = new Map();
  for (const r of APP_JWT_ROWS) byName.set(r[0], { name: r[0], method: r[1], path: r[2], risk: r[3], effect: r[4] === "r" ? "read" : r[4] === "d" ? "destructive" : "write",
    installation: false, jwt: true, perms: [], kinds: "A", category: r[5], sub: r[6], params: [...r[2].matchAll(/\{([^}]+)\}/g)].map((m) => m[1]) });
  for (const r of FULL_APP_ROWS) {
    const perms = r[6].split("|").map((x) => { const i = x.lastIndexOf(":"); return { perm: x.slice(0, i), access: x.slice(i + 1) }; });
    byName.set(r[0], { name: r[0], method: r[1], path: r[2], risk: r[3], effect: r[4] === "r" ? "read" : r[4] === "d" ? "destructive" : "write",
      installation: r[5] === 1, perms: [...new Map(perms.map((p) => [`${p.perm}:${p.access}`, p])).values()], kinds: r[7], category: r[8], sub: r[9],
      // second-pass review (gaAA01 #4): {enterprise-team} has a hyphen - take any name between the braces
      params: [...r[2].matchAll(/\{([^}]+)\}/g)].map((m) => m[1]) });
  }
  return byName;
}
export const commandCount = () => catalog().size;
export const permissionsList = () => Object.entries(FULL_APP_PERMISSIONS).map(([key, [kind, title]]) => ({ key, kind, title }));
export const docsUrl = (c) => `https://docs.github.com/en/rest/${c.category}/${c.sub}#${c.name.split("/").pop()}`;
export { FULL_APP_SOURCE };

// ---------- policy ----------
const compact = p => p.replace(/\*+/g,'*');
const tooManyStars = p => p.split('*').length>5;
export const APP_PATTERN_ERROR='App commands: use at most 4 * wildcards per pattern.';
export function overWildcardLimit(value){
  const fields=value && typeof value==='object' ? [value.allow,value.deny] : [value];
  return fields.some(field=>(Array.isArray(field)?field:String(field??'').split(/[\s,]+/))
    .some(pattern=>tooManyStars(String(pattern))));
}
const PAT_RE = /^(perm:[a-z0-9_]{1,80}|kind:[ROUEAG]|cat:[a-z0-9-]{1,60}|[a-z0-9*/-]{1,120})$/;
// input -> "off" | { max_risk, allow, deny }; undefined = invalid. Text form: "off" | "on" (= risk 5) | "3" |
// "3 +perm:issues +perm:pull_requests -delete-*" (+ = allow, - = deny; a bare pattern = allow). The word "tokens"
// lets the connection see credentials in replies (show_tokens; baOC02 review: never the caller's own choice).
export function parseFullAppPolicy(v, stored=false) {
  if (v === null || v === undefined || v === "" || v === false) return "off";
  if(!stored && overWildcardLimit(v))return undefined;
  if (typeof v === "object" && !Array.isArray(v)) {
    const r = Number(v.max_risk);
    if (!Number.isInteger(r) || r < 1 || r > 5) return undefined;
    const allow = listOf(v.allow,stored), deny = listOf(v.deny,stored);
    if (allow === undefined || deny === undefined) return undefined;
    return { max_risk: r, allow, deny, ...(v.tokens === true ? { tokens: true } : {}) };
  }
  const items = String(v).trim().split(/[\s,]+/).filter(Boolean);
  if (!items.length || (items.length === 1 && /^(off|no|none|-)$/i.test(items[0]))) return "off";
  let max = null, tokens = false; const allow = [], deny = [];
  for (const raw of items) {
    if (/^tokens$/i.test(raw)) { tokens = true; continue; }
    if (/^(on|yes|all)$/i.test(raw) && max === null) { max = 5; continue; }
    if (/^[1-5]$/.test(raw) && max === null) { max = Number(raw); continue; }
    if (/^risk[:=]?[1-5]$/i.test(raw) && max === null) { max = Number(raw.slice(-1)); continue; }
    if (/^\d+$/.test(raw)) return undefined; // a level other than 1-5, or a second level
    const neg = raw.startsWith("-") || raw.startsWith("!");
    const source=raw.replace(/^[-+!]/, "");
    if(source.length>120)return undefined;
    const p = stored && tooManyStars(source) ? source : compact(source);
    const q = p.startsWith("kind:") ? "kind:" + p.slice(5).toUpperCase() : p.toLowerCase();
    if (!PAT_RE.test(q)) return undefined;
    (neg ? deny : allow).push(q);
  }
  if (max === null) max = 1; // only patterns: reads of harmless data unless a level is given
  if (allow.length > 100 || deny.length > 100) return undefined;
  return { max_risk: max, allow: [...new Set(allow)], deny: [...new Set(deny)], ...(tokens ? { tokens: true } : {}) };
}
function listOf(v,stored) {
  if (v === undefined || v === null) return [];
  const arr = (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean)
    .map(p=>p.length>120?'':stored && tooManyStars(p)?p:compact(p)).map((p) => (p.startsWith("kind:") ? "kind:" + p.slice(5).toUpperCase() : p.toLowerCase()));
  if (arr.length > 100 || arr.some((p) => !PAT_RE.test(p))) return undefined;
  return [...new Set(arr)];
}
export function policyText(p) {
  if (!p || p === "off") return "off";
  return [String(p.max_risk), ...p.allow.map((x) => "+" + x), ...p.deny.map((x) => "-" + x), ...(p.tokens ? ["tokens"] : [])].join(" ");
}
// Cache bounded, literal segments. No nested wildcard regex backtracking.
const globs=new Map();
function globRe(raw){
  const g=compact(raw);
  if(tooManyStars(g))return {test:()=>false};
  if(!globs.has(g)){
    const parts=g.split('*'),first=parts.shift(),last=parts.pop();
    const test=value=>{
      if(last===undefined)return value===first;
      if(!value.startsWith(first)||!value.endsWith(last))return false;
      let pos=first.length;
      for(const part of parts){
        const i=value.indexOf(part,pos);
        if(i<0)return false;
        pos=i+part.length;
      }
      return pos<=value.length-last.length;
    };
    if(globs.size>=512)globs.delete(globs.keys().next().value);
    globs.set(g,{test});
  }
  return globs.get(g);
}
// A deny glob also matches the command's short name (gaOA01 #5: "delete-*" must catch "orgs/delete-attestations-by-id");
// allow globs keep matching the full name only (never silently widened).
export function patternMatches(pat, c, deny = false) {
  // Do not compile legacy oversized globs or turn a deny into a no-op.
  if(tooManyStars(pat))return deny;
  if (pat.startsWith("perm:")) return c.perms.some((p) => p.perm === pat.slice(5));
  if (pat.startsWith("kind:")) return c.kinds.includes(pat.slice(5));
  if (pat.startsWith("cat:")) return c.category === pat.slice(4);
  const re = globRe(pat);
  return re.test(c.name) || (deny && re.test(c.name.split("/").pop()));
}
// Second-pass review (gaAA01 #9): what makes a new policy WIDER than the old one (empty = not wider). The admin page
// asks for confirmation (big red warning) before saving a wider policy.
export function policyWidening(oldP, newP) {
  const o = !oldP || oldP === "off" ? null : oldP, n = !newP || newP === "off" ? null : newP;
  if (!n) return [];
  if (!o) return [`App commands switched on for this connection (up to risk ${n.max_risk}: ${RISK_TEXT[n.max_risk]})`];
  const out = [];
  if (n.max_risk > o.max_risk) out.push(`risk raised from ${o.max_risk} to ${n.max_risk} (${RISK_TEXT[n.max_risk]})`);
  const gone = o.deny.filter((d) => !n.deny.includes(d));
  if (gone.length) out.push(`deny pattern(s) removed: ${gone.join(" ")}`);
  if (o.allow.length && (!n.allow.length || n.allow.some((a) => !o.allow.includes(a)))) out.push(n.allow.length ? `allow pattern(s) added: ${n.allow.filter((a) => !o.allow.includes(a)).join(" ")}` : "allow list removed (every command up to the risk level)");
  if (n.tokens && !o.tokens) out.push("credentials in replies allowed (tokens)");
  return out;
}
// Second pass (gaAA01 #1): which of a command's permissions an installation does NOT have (its granted permissions
// object from GitHub; null / empty = unknown -> []). Levels: read < write < admin.
const LEVEL = { read: 1, write: 2, admin: 3 };
// github/docs permission names that differ from the names GitHub uses on installations / in App manifests
export const PERM_ALIAS = { emails: "email_addresses", keys: "git_ssh_keys" };
const grantedOf = (granted, perm) => granted[perm] || granted[PERM_ALIAS[perm]];
export function missingPerms(c, granted) {
  if (!granted || typeof granted !== "object" || !Object.keys(granted).length) return [];
  return c.perms.filter((p) => (LEVEL[grantedOf(granted, p.perm)] || 0) < (LEVEL[p.access] || 1)).map((p) => `${p.perm}:${p.access}`);
}
// every catalog permission at the highest level any command needs, minus what the installation has
export function missingForApp(granted) {
  if (!granted || typeof granted !== "object" || !Object.keys(granted).length) return null;
  const need = new Map();
  for (const c of catalog().values()) for (const p of c.perms) if ((LEVEL[p.access] || 1) > (LEVEL[need.get(p.perm)] || 0)) need.set(p.perm, p.access);
  return [...need].filter(([k, v]) => (LEVEL[grantedOf(granted, k)] || 0) < LEVEL[v]).map(([k, v]) => `${k}:${v}${grantedOf(granted, k) ? ` (has ${grantedOf(granted, k)})` : ""}`).sort();
}
// Every permission for an App manifest: the verified list (app-manifest.js) plus every catalog permission at the
// highest level a command needs (names mapped to GitHub's installation names). Opt-in on the admin page: GitHub's
// published manifest schema lags behind its web form, so the extra names are not guaranteed to be accepted.
export function allCatalogPermissions(base = {}) {
  const out = { ...base };
  for (const c of catalog().values()) for (const p of c.perms) {
    const k = PERM_ALIAS[p.perm] || p.perm;
    if ((LEVEL[p.access] || 1) > (LEVEL[out[k]] || 0)) out[k] = p.access;
  }
  return out;
}
// Second pass (gaAA01 #22): risk by arguments. A command whose body touches ONLY the listed harmless fields runs at
// the lower risk (e.g. editing a repository's description is not a risk-5 "rename / make public / archive").
const ARG_RISK = {
  "update-a-repository": { risk: 3, effect: "write", safe: ["description", "homepage", "has_issues", "has_projects", "has_wiki", "has_discussions",
    "allow_squash_merge", "allow_merge_commit", "allow_rebase_merge", "allow_auto_merge", "delete_branch_on_merge", "allow_update_branch",
    "use_squash_pr_title_as_default", "squash_merge_commit_title", "squash_merge_commit_message", "merge_commit_title", "merge_commit_message",
    "web_commit_signoff_required", "is_template", "allow_forking"] },
};
// baOC02 round 9 (PR #408): a custom media type (diff, patch, raw, octet-stream ...) turns a harmless read into file
// contents / code, so a risk-1 read with any accept other than plain JSON counts as a sensitive read (risk 2).
const PLAIN_ACCEPT = new Set(["application/vnd.github+json", "application/vnd.github.v3+json", "application/json"]);
export function effectiveCommand(c, args = {}, publicRepo=false) {
  if (c && c.risk === 1 && args && args.accept !== undefined && !PLAIN_ACCEPT.has(String(args.accept).trim().toLowerCase()))
    return { ...c, risk: 2, risk_note: `risk 2: accept "${String(args.accept).slice(0, 60)}" can return contents` };
  const rule = c && ARG_RISK[c.name];
  if (!rule) return c;
  const req = toRequest(c, args);
  const b = req.error ? null : req.body;
  if (!b || typeof b !== "object" || Array.isArray(b) || !Object.keys(b).length) return c;
  if (!Object.keys(b).every((k) => rule.safe.includes(k))) return c;
  if(!publicRepo && (Object.hasOwn(b,'is_template') || Object.hasOwn(b,'allow_forking')))return c;
  return { ...c, risk: Math.min(c.risk, rule.risk), effect: rule.effect, risk_note: `risk ${rule.risk}: only ${Object.keys(b).join(", ")} changed` };
}
// Only GitHub metadata can attest visibility. Do not follow a renamed repository.
export async function publicTarget(fetchImpl,path,token){
  if(!/^\/repos\/[^/]+\/[^/]+$/.test(path))return false;
  try{
    const headers={accept:'application/vnd.github+json','user-agent':'custom-github-mcp'};
    if(token)headers.authorization=`Bearer ${token}`;
    const r=await fetchImpl('https://api.github.com'+path,{method:'GET',headers,redirect:'manual',signal:AbortSignal.timeout(10000)});
    if(r.status!==200)return false;
    const repo=await r.json();
    return repo.private===false && repo.visibility==='public';
  }catch{return false}
}
// null = allowed, else the reason (names the setting to change).
export function policyProblem(policy, c) {
  if (!policy || policy === "off") return `full_app is off for this connection (admin page -> App commands -> per connection)`;
  if (c.risk > policy.max_risk) return `"${c.name}" is risk ${c.risk} (${RISK_TEXT[c.risk]}); this connection may use full_app commands up to risk ${policy.max_risk} (admin page -> App commands)`;
  const d = policy.deny.find((p) => patternMatches(p, c, true));
  if (d) return `"${c.name}" matches this connection's full_app deny pattern "${d}" (admin page -> App commands)`;
  if (c.method==='GRAPHQL' && policy.deny.some(p=>/^(perm|cat):/.test(p)) && !policy.allow.includes(c.name))
    return `GraphQL cannot enforce perm: or cat: denies. Explicitly allow +${c.name} by name to use it`;
  if (policy.allow.length && !policy.allow.some((p) => patternMatches(p, c))) return `"${c.name}" is not in this connection's full_app allow patterns (${policy.allow.join(" ")})`;
  return null;
}

// ---------- arguments -> request ----------
// baOC02 review round 2 (PR #408): the Worker and the runner must read the action identically; an action the runner
// does not know is "invalid" (refused by both), never a read that the runner then runs as a command.
export const ACTIONS = ["run", "find", "schema", "permissions", "accounts", "graphql"];
// Second pass (gaAA01 #2): GraphQL with the App's token (Discussions, Projects, merge queues... have little or no
// REST). Judged as two pseudo-commands so risk levels and patterns apply: graphql-query (risk 2, read) and
// graphql-mutation (risk 5, destructive: a mutation can delete anything - baOC02 round 7); "-graphql-*" in a policy denies both.
export function graphqlCommand(isWrite) {
  return isWrite
    ? { name: "graphql-mutation", method: "GRAPHQL", path: "/graphql", risk: 5, effect: "destructive", installation: true, perms: [], kinds: "G", category: "graphql", sub: "graphql", params: [] }
    : { name: "graphql-query", method: "GRAPHQL", path: "/graphql", risk: 2, effect: "read", installation: true, perms: [], kinds: "G", category: "graphql", sub: "graphql", params: [] };
}
export function actionOf(args) {
  if (args && args.action !== undefined) return typeof args.action === "string" && ACTIONS.includes(args.action) ? args.action : "invalid";
  if (args && args.command) return "run";
  if (args && typeof args.graphql === "string") return "graphql";
  return "find";
}
const SEG_RE = /^[^\x00-\x1f]{1,1000}$/;
// { method, path, query, body } for github_api, or { error }.
export function toRequest(c, args = {}) {
  const params = args.params && typeof args.params === "object" && !Array.isArray(args.params) ? { ...args.params } : {};
  let path = c.path;
  for (const name of c.params) {
    const v = params[name];
    if (v === undefined || v === null || v === "") return { error: `"${c.name}" needs params.${name} (path ${c.path})` };
    const s = String(v);
    if (!SEG_RE.test(s) || s.split("/").some((x) => x === ".." || x === ".")) return { error: `params.${name}: not a valid value` };
    // {path} (file paths) and {ref}-like values may contain "/"; everything else is one path segment
    const enc = name === "path" || name === "ref" || name === "basehead" || name === "file_path" || name === "branch"
      ? s.split("/").map(encodeURIComponent).join("/") : encodeURIComponent(s);
    path = path.replace(`{${name}}`, enc);
    delete params[name];
  }
  const out = { method: c.method, path };
  const q = args.query && typeof args.query === "object" && !Array.isArray(args.query) ? { ...args.query } : null;
  const b = args.body !== undefined ? args.body : null;
  const rest = Object.keys(params).length ? params : null;
  if (c.method === "GET" || c.method === "HEAD" || c.method === "DELETE" && b === null && !rest) {
    if (q || rest) out.query = { ...(rest || {}), ...(q || {}) };
    if (b !== null) out.body = b;
  } else {
    if (q) out.query = q;
    if (b !== null) out.body = b;
    else if (rest) out.body = rest;
  }
  if (args.accept !== undefined) out.accept = args.accept;
  if (args.all_pages !== undefined) out.all_pages = args.all_pages;
  if (args.max_items !== undefined) out.max_items = args.max_items;
  return out;
}
// The account whose installation of the full App runs the command: the path's owner / org / enterprise / username,
// else args.account (user-level and app-level commands), lower-cased; null = not known (the runner picks the only one).
export function accountOf(c, args = {}) {
  const p = args.params && typeof args.params === "object" ? args.params : {};
  for (const k of ["owner", "org", "enterprise", "template_owner"]) if (c.params.includes(k) && p[k]) return String(p[k]).toLowerCase();
  if (args.account) return String(args.account).toLowerCase();
  if (c.params.includes("username") && p.username) return String(p.username).toLowerCase();
  return null;
}

// ---------- discovery ----------
export function findCommands(args = {}, policy = null) {
  const words = String(args.find || args.words || "").toLowerCase().split(/[\s,]+/).filter(Boolean);
  const perm = args.permission ? String(args.permission).toLowerCase() : null;
  const kind = args.kind ? String(args.kind).toUpperCase() : null;
  const maxRisk = Number(args.max_risk) || 5;
  const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 300);
  const out = [];
  let total = 0;
  for (const c of catalog().values()) {
    if (perm && !c.perms.some((p) => p.perm === perm)) continue;
    if (kind && !c.kinds.includes(kind)) continue;
    if (c.risk > maxRisk) continue;
    const hay = `${c.name} ${c.method} ${c.path} ${c.category} ${c.sub} ${c.perms.map((p) => p.perm).join(" ")}`.toLowerCase();
    if (words.some((w) => !hay.includes(w))) continue;
    total++;
    if (out.length < limit) out.push(row(c, policy));
  }
  return { total, shown: out.length, commands: out };
}
export function row(c, policy = null) {
  const r = { command: c.name, method: c.method, path: c.path, risk: c.risk, effect: c.effect, permissions: c.perms.map((p) => `${p.perm}:${p.access}`) };
  if (c.jwt) r.signed_with = "the App's key";
  else if (!c.installation) r.needs = "a signed-in user (admin page -> GitHub Apps -> Sign in a user)";
  if (policy !== null) { const why = policyProblem(policy, c); if (why) r.allowed = false; }
  return r;
}
// query / body fields of a command (full-app-fields.js, from GitHub's REST description): [{name, type, required, enum?}]
const FT = { s: "string", i: "integer", n: "number", b: "boolean", a: "array", o: "object" };
export function fieldsOf(c) {
  const f = (c && FULL_APP_FIELDS[c.name]) || {};
  const m = (l) => (l || []).map(([name, t, r, e]) => ({ name, type: FT[t] || "string", required: r === 1, ...(e ? { enum: e } : {}) }));
  return { query: m(f.q), body: m(f.b), ...(f.bt ? { body_type: FT[f.bt] || f.bt } : {}), body_required: f.br === 1 };
}
// dry-run hints: fields GitHub's description does not list, and required body fields not given (never a refusal:
// the description can lag behind GitHub)
export function fieldHints(c, req) {
  const f = fieldsOf(c);
  const out = {};
  const qn = new Set(f.query.map((x) => x.name)), bn = new Set(f.body.map((x) => x.name));
  const uq = req.query ? Object.keys(req.query).filter((k) => !qn.has(k)) : [];
  const b = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null;
  const ub = b && f.body.length ? Object.keys(b).filter((k) => !bn.has(k)) : [];
  const miss = f.body.filter((x) => x.required && !(b && b[x.name] !== undefined)).map((x) => x.name);
  if (uq.length) out.unknown_query_fields = uq;
  if (ub.length) out.unknown_body_fields = ub;
  if (miss.length && (b || f.body_required)) out.missing_required_body_fields = miss;
  return out;
}
export function schemaOf(c) {
  return { command: c.name, fields: fieldsOf(c), method: c.method, path: c.path, path_params: c.params, risk: c.risk, risk_text: RISK_TEXT[c.risk], effect: c.effect,
    permissions: c.perms.map((p) => `${p.perm}:${p.access}`), kinds: c.kinds.split("").map((k) => KIND_TEXT[k]),
    works_with_installation_token: c.installation, ...(c.jwt ? { signed_with: "the App's key (JWT); no account needed" } : {}), docs: docsUrl(c),
    how: `full_app {command: "${c.name}", params: {${c.params.map((p) => `${p}: ...`).join(", ")}}${c.method === "GET" ? "" : ", body: {...}"}} - other params go to the ${c.method === "GET" || c.method === "HEAD" ? "query string" : c.method === "DELETE" ? "JSON body if any (none: query string; query: {...} forces the query string)" : "JSON body (query: {...} for the query string)"}` };
}

// ---------- the Worker -> runner header ----------
// owners (gaOA01 #8): for a repo-limited connection, the owner part of each repo pattern; the runner then lists /
// names only installations on those accounts (null = no limit).
export function ownersOfRepos(repos) {
  if (!Array.isArray(repos) || !repos.length) return null;
  return [...new Set(repos.map((r) => String(r).split("/")[0].toLowerCase()).filter(Boolean))].slice(0, 200);
}
// Deployment owners are literal logins, never connection glob patterns. Empty denies all.
export function deploymentOwners(env) {
  const names = String(env.ALLOWED_OWNERS || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (names.length) return [...new Set(names)];
  const owner = String(env.GH_REPO || '').split('/')[0].trim().toLowerCase();
  return owner ? [owner] : [];
}
export function appOwnerProblem(allowed, args = {}) {
  const cmd = args.command && catalog().get(String(args.command));
  const target = cmd && actionOf(args) === 'run' ? accountOf(cmd,args) : null;
  const destination=cmd?.name==='create-a-repository-using-a-template' && toRequest(cmd,args).body?.owner;
  if ([target,args.account,destination].some(x => x && !allowed.includes(String(x).toLowerCase())))
    return 'full_app: target account is not in ALLOWED_OWNERS';
  return null;
}
export function fullAppHeader(cfg, policy, readOnly = false, owners = null, allowed = null) {
  if (!cfg || !cfg.on || !policy || policy === "off") return "";
  return encodeURIComponent(JSON.stringify({ app: cfg.app || "", r: policy.max_risk, a: policy.allow, d: policy.deny, ro: readOnly ? 1 : 0, t: policy.tokens ? 1 : 0, ...(owners ? { o: owners } : {}), ...(allowed ? { deployment: allowed } : {}) }));
}

export function accountVisible(owners, login) {
  return !owners || owners.some((o) => globRe(o.toLowerCase()).test(String(login || "").toLowerCase()));
}
export function parseFullAppHeader(h) {
  if (typeof h !== "string" || !h) return null;
  try {
    const j = JSON.parse(decodeURIComponent(h));
    const p = parseFullAppPolicy({ max_risk: j.r, allow: j.a, deny: j.d, tokens: j.t === 1 },true);
    if (!p || p === "off") return null;
    const owners = Array.isArray(j.o) ? j.o.filter((x) => typeof x === "string" && x).slice(0, 200) : null;
    return { app: typeof j.app === "string" ? j.app : "", policy: p, readOnly: j.ro === 1, owners,
      ...(j.deployment !== undefined ? {deployment: Array.isArray(j.deployment) ? j.deployment.map(x=>String(x).toLowerCase()) : []} : {}) };
  } catch { return null; }
}
export function normFullAppCfg(v) {
  return { on: !!(v && v.on === true), app: v && typeof v.app === "string" ? v.app : "", at: (v && v.at) || null };
}
