import { statsError } from './redact.mjs';
// custom GitHub MCP - extra GitHub tokens (TODO #131, owner ruling 2026-12-06: "both A and B", "every connection with
// write access by default", "prefer mine, configurable").
// An extra token is a PAT of ANOTHER account (e.g. a friend's PAT for a joint project). Each call that names a repository
// one of these tokens can reach may run with it, so repositories the main token cannot reach become usable without
// any manual choice. Sources:
//   A  admin page -> "Extra GitHub tokens": stored encrypted in the Worker (KV), fetched by the runner every 60 s from
//      WORKER_URL/runner/tokens (runner key). Adding / removing applies within a minute, no restart.
//   B  secret EXTRA_GH_PATS: one token per line, "name=token" or "name=token,prefer" (prefer: mine | this).
//      Read when the runner starts. Local mode: the same variable.
// Per token the runner learns (GET /user, GET /user/repos) the account, the repositories it can reach (+ push
// permission) and the expiry. Choice per call (resolve):
//   1. tokens that reach owner/repo (push permission for writes), allowed for this connection (x-mcp-tokens from the
//      Worker: "*" = all, "-" = none, else names), not disabled / rate limited;
//   2. a token whose preference is "this" wins; otherwise ("mine", the default) the main token is used when IT can do
//      the call (read / push access, checked once per repository and cached 10 min), else the extra token with the
//      most calls left.
// Tokens never leave this module except as the Authorization of a GitHub request; stats() shows names and numbers.
import { allowedExtraTokens, noteExtraTokenUsed, readOnlyNow } from "./call-context.mjs";
import { parseRepoRules, ruleFor as matchRule } from "../worker/src/token-rules.js";
import { appJwt, maskInActions } from "./token-pool.mjs";
import {countedFetch,rateRow,rateHandle,sampleRate} from './rate.mjs';

// 2026-12-13 (owner): extra GitHub Apps added on the admin page (App ID + private key). One record per App; every
// installation of it gets its own installation token (minted on demand, renewed when the 10-minute repository re-check finds under 10 min left) and
// its repositories go into the record's repo map ({ push: contents write, inst: installation id }). From there it is
// chosen exactly like an extra PAT (same prefer / allowed names / repository rules).
const APP_RENEW_MS = 10 * 60 * 1000;

const API = "https://api.github.com";
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED = new Set(["primary", "app", "reserve_pat", "main", "mine"]);
const ACCESS_TTL_MS = 10 * 60 * 1000;
const REPOS_TTL_MS = 10 * 60 * 1000;
// 2026-12-15: an extra App's installation list is re-read every minute, so a new install shows up for approval quickly
// (one App-JWT call + one per approved installation).
const APP_TTL_MS = 60 * 1000;
// Approved installations from the Worker: [{ id, account }] -> "id:account" set (account lower case).
const approvedSet = (arr) => new Set((Array.isArray(arr) ? arr : []).filter((a) => a && /^\d{1,20}$/.test(String(a.id)) && a.account)
  .map((a) => `${a.id}:${String(a.account).toLowerCase()}`));
const setKey = (set) => [...set].sort().join(",");
// 2026-12-15 (owner): token classes. use = how a connection on "default" gets the token: "full" (read + write, the
// old behaviour), "read" (reads only) or "off" (only connections that name it). scope = owner/repo globs the token may
// be used for (empty = everywhere it reaches). Named groups (@name) expand in a connection's token list.
const USES = ["full", "read", "off"];
const normUse = (v) => (USES.includes(v) ? v : "full");
const normScope = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && /^[A-Za-z0-9_.*-]+(\/[A-Za-z0-9_.*-]+)?$/.test(x)).slice(0, 50).map((x) => x.toLowerCase()) : []);
const globRe = (g) => new RegExp("^" + g.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
export function inScope(scope, k) {
  if (!scope || !scope.length) return true;
  return scope.some((g) => globRe(g.includes("/") ? g : `${g}/*`).test(k));
}
// Permissions GitHub offers only as write (no read level): left out of a read-only installation token.
const WRITE_ONLY = new Set(["workflows", "profile"]);
export function readPermissions(perms) {
  const out = {};
  for (const [k, v] of Object.entries(perms || {})) if (!WRITE_ONLY.has(k) && (v === "read" || v === "write" || v === "admin")) out[k] = "read";
  if (!out.metadata) out.metadata = "read";
  return out;
}
const MAX_REPO_PAGES = 10;

export const PREFS = ["mine", "this"];
export function validName(n) { return NAME_RE.test(String(n || "")) && !RESERVED.has(String(n)); }
const normPref = (p, d = "default") => (PREFS.includes(String(p || "").trim().toLowerCase()) ? String(p).trim().toLowerCase() : d);

// Secret EXTRA_GH_PATS: "name=token[,prefer]" per line, # comments. Bad lines are reported (never with the token).
export function parseEnvTokens(text) {
  const tokens = [], errors = [];
  String(text || "").split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const m = /^([^=\s]+)\s*=\s*([^,\s]+)\s*(?:,\s*(\S+))?$/.exec(line);
    if (!m) { errors.push(`line ${i + 1}: expected name=token[,mine|this]`); return; }
    const name = m[1].toLowerCase();
    if (!validName(name)) { errors.push(`line ${i + 1}: bad name "${name}" (a-z 0-9 _ -, max 32; not primary/app/main)`); return; }
    if (tokens.some((t) => t.name === name)) { errors.push(`line ${i + 1}: name "${name}" used twice`); return; }
    if (m[3] && !PREFS.includes(m[3].toLowerCase())) { errors.push(`line ${i + 1}: prefer must be mine or this`); return; }
    tokens.push({ name, token: m[2], prefer: m[3] ? m[3].toLowerCase() : "default", source: "secret" });
  });
  return { tokens, errors };
}

// owner/repo of a REST URL (api.github.com / uploads.github.com /repos/OWNER/REPO/...), else null.
// #176: a token GitHub accepted (account known) whose hourly limit is below the normal 5,000 for a signed-in token.
// GitHub sets this per ACCOUNT (60 = the unauthenticated number), so replacing the token does not help.
export const NORMAL_USER_LIMIT = 5000;
export function lowLimitWarning(r) {
  const lim = Number(r && r.limit);
  if (!r || !r.login || !Number.isFinite(lim) || lim <= 0 || lim >= NORMAL_USER_LIMIT) return null;
  return `GitHub allows this account (${r.login}) only ${lim} calls/hour instead of ${NORMAL_USER_LIMIT}: a new token will not change that - ` +
    `check the account (verified e-mail, restriction notices) or ask GitHub Support`;
}

export function repoOfUrl(url) {
  let p;
  try { p = new URL(String(url), API).pathname; } catch { return null; }
  const m = /^\/repos\/([^/]+)\/([^/]+)/.exec(p);
  return m ? { owner: decodeURIComponent(m[1]), repo: decodeURIComponent(m[2]) } : null;
}

export function cleanGroups(g) {
  const out = {};
  for (const [n, items] of Object.entries(g || {}).slice(0, 30)) {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(n) || !Array.isArray(items)) continue;
    out[n] = items.filter((x) => typeof x === "string" && !x.startsWith("@")).map((x) => x.toLowerCase()).slice(0, 30);
  }
  return out;
}

export function makeExtraTokens({ primary = "", envText = "", env = process.env, workerUrl = "", runnerKey = "",
  fetchImpl = fetch, now = () => Date.now(), log = () => {}, local = false, jwt = appJwt, mask = maskInActions } = {}) {
  const list = new Map(); // name -> record
  let primaryMeter,reserveReport;
  function rateTarget(tok){
    if(!tok)return;
    for(const r of list.values()){
      if(r.token===tok)return rateHandle(r);
      if(r.kind!=='app')continue;
      for(const x of r.insts.values())if(x.token===tok||x.rtoken===tok)return rateHandle(x);
      for(const u of r.users.values())if(u.token===tok)return rateHandle(u);
    }
  }
  function rateRows(){
    const rows=[],t=now();
    for(const r of list.values()){
      const state=r.enabled?'enabled':'disabled';
      if(r.kind!=='app'){
        rows.push(rateRow(r,{name:r.name,kind:'pat',account:r.login,state},t));
        continue;
      }
      const meta={name:r.name,kind:'extra_app',app_id:r.appId,app_name:r.slug||r.name};
      const installations=new Map((r.inventory||r.seen||[]).map(x=>[x.id,x]));
      for(const x of r.insts.values())if(!installations.has(x.id))installations.set(x.id,{id:x.id,account:x.login});
      if(!installations.size)rows.push(rateRow(r,{...meta,account:r.owner,permissions:r.permissions,state:'no installations reported'},t));
      for(const item of installations.values()){
        const x=r.insts.get(item.id);
        rows.push(rateRow(x,{...meta,account:item.account,installation_id:item.id,
          permissions:item.permissions||x?.perms,state:item.suspended?'suspended':stillApproved(r,x)?'approved':'pending'},t));
      }
      for(const [login,u] of r.users)rows.push(rateRow(u,{...meta,kind:'app_user',account:login,state:'signed in'},t));
      if(installations.size && r.jwtUsed)rows.push(rateRow(r,{...meta,kind:'app_jwt',account:r.owner,permissions:r.permissions,state:'App-level'},t));
    }
    return rows;
  }
  const stats = { resolved: 0, used: {}, primary_preferred: 0, access_checks: 0, worker_pulls: 0, worker_errors: 0, last_worker_error: null };
  let preferDefault = normPref(env.EXTRA_TOKENS_PREFER, "mine");
  // #156 / #157: env (REPO_TOKEN_RULES / INTERNAL_TOKEN, e.g. local mode) until the Worker sends its own.
  const envRules = parseRepoRules(env.REPO_TOKEN_RULES || "");
  let workerRules = null, workerInternal = null;
  let workerVersion = null;
  const envErrors = [];
  let primaryLogin = null; // the main token's account (init), to refuse an "extra" token of the same account
  const access = new Map(); // "o/r" -> { at, read, push }
  const hdrs = (tok) => ({ authorization: "Bearer " + tok, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" });
  let groups = {}; // name -> [items] (admin page "token groups")
  const rec = (t) => ({ name: t.name, token: t.token, prefer: normPref(t.prefer), source: t.source, enabled: true, reason: "starting",
    use: normUse(t.use), scope: normScope(t.scope),
    login: null, repos: new Map(), reposAt: 0, remaining: null, limit: null, resetAt: 0, exhaustedUntil: 0, expiry: null, checking: null,
    ...(t.kind === "app" ? { kind: "app", appId: String(t.app_id), key: t.key, token: null, insts: new Map(), seen: [], approved: approvedSet(t.approved), users: usersOf(t.users) } : {}) });
  // full_app user sign-ins (worker/src/app-device.js): login -> { token, expires }
  const usersOf = (u) => { const m = new Map(); for (const [k, v] of Object.entries(u && typeof u === "object" ? u : {})) if (v && typeof v.token === "string" && v.token) m.set(String(k).toLowerCase(), { token: v.token, expires: v.expires || null }); return m; };
  const sameEntry = (old, t) => (t.kind === "app" ? old.kind === "app" && old.appId === String(t.app_id) && old.key === t.key : !old.kind && old.token === t.token);

  function add(t) {
    const old = list.get(t.name);
    if (old && sameEntry(old, t) && old.source === t.source) {
      old.prefer = normPref(t.prefer); old.use = normUse(t.use); old.scope = normScope(t.scope);
      if (old.kind === "app") {
        const users=usersOf(t.users);
        for(const [login,u] of users)if(old.users.has(login))users.set(login,Object.assign(old.users.get(login),u));
        old.users=users;
      }
      return old;
    }
    if (old && old.source === "secret" && t.source === "admin") return old; // the secret keeps the name; that admin entry is ignored
    const r = rec(t);
    list.set(t.name, r);
    return r;
  }

  // --- extra GitHub Apps ---
  const jh = (r) => ({ authorization: "Bearer " + jwt(r.appId, r.key, Math.floor(now() / 1000)), accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" });
  // read: a token GitHub itself limits to read access (every permission of the installation downgraded to read).
  async function mintInst(r, x, read = false) {
    const tk = read ? "rtoken" : "token", ek = read ? "rexpiresAt" : "expiresAt";
    if (x[tk] && x[ek] - now() > APP_RENEW_MS) return x[tk];
    const init = { method: "POST", headers: jh(r) };
    if (read) { init.headers = { ...init.headers, "content-type": "application/json" }; init.body = JSON.stringify({ permissions: readPermissions(x.perms) }); }
    const m = await fetchImpl(`${API}/app/installations/${x.id}/access_tokens`, init);
    if (m.status !== 201) throw new Error(`minting a ${read ? "read-only " : ""}token for ${x.login}: HTTP ${m.status}`);
    const d = await m.json();
    x[tk] = String(d.token || ""); x[ek] = Date.parse(d.expires_at) || now() + 3600000;
    if (mask) { try { mask(x[tk]); } catch {} }
    return x[tk];
  }
  // 2026-12-15 (owner): only installations approved on the admin page (id AND account) get tokens; the others are only
  // reported (r.seen) so the page can offer Approve. Nothing is minted for a pending installation.
  async function discoverApp(r) {
    const a = await fetchImpl(API + "/app", { headers: jh(r) });
    if (a.status === 401) { r.enabled = false; r.reason = "GitHub rejected the App ID / private key (key deleted or App removed?)"; return; }
    if (a.status !== 200) { r.reason = `GET /app: HTTP ${a.status}`; return; }
    const ad = await a.json().catch(() => ({}));
    r.slug=ad?.slug;r.owner=ad?.owner?.login;r.permissions=ad?.permissions;
    r.login = ad && ad.slug ? `${ad.slug}[bot]` : `app-${r.appId}`;
    const all = [];
    for (let page = 1; page <= 10; page++) {
      const x = await fetchImpl(`${API}/app/installations?per_page=100&page=${page}`, { headers: jh(r) });
      if (x.status !== 200) throw new Error(`listing installations: HTTP ${x.status}`);
      const arr = await x.json().catch(() => []);
      if (!Array.isArray(arr)) break;
      all.push(...arr);
      if (arr.length < 100) break;
    }
    const insts = new Map(), repos = new Map();
    const problems = [];
    const seen = [];
    const ok = r.approved || new Set();
    for (const i of all) {
      if (!i) continue;
      const id = String(i.id);
      // enterprise installations name the enterprise by slug (no login)
      const login = String((i.account && (i.account.login || i.account.slug)) || "").toLowerCase();
      const approved = ok.has(`${id}:${login}`);
      const row = { id, account: login, type: i.target_type === "Enterprise" ? "Enterprise" : i.account && i.account.type === "Organization" ? "Organization" : "User",
        repository_selection: i.repository_selection === "all" ? "all" : "selected", repos: null, approved, suspended: !!i.suspended_at };
      row.permissions=i.permissions;
      seen.push(row);
      if (!approved || i.suspended_at) continue;
      const old = r.insts.get(id);
      const x = old || { id, token: null, expiresAt: 0 };
      x.login = login;
      x.type = row.type;
      x.push = !!(i.permissions && i.permissions.contents === "write");
      x.perms = i.permissions && typeof i.permissions === "object" ? { ...i.permissions } : {};
      insts.set(id, x);
      try {
        const tok = await mintInst(r, x);
        for (let page = 1; page <= 20; page++) {
          const y = await countedFetch(x,now,fetchImpl,`${API}/installation/repositories?per_page=100&page=${page}`, { headers: hdrs(tok) });
          observe(r, y.headers);
          if (y.status !== 200) throw new Error(`listing ${x.login}'s repositories: HTTP ${y.status}`);
          const d = await y.json().catch(() => ({}));
          const arr = Array.isArray(d && d.repositories) ? d.repositories : [];
          for (const it of arr) if (it && it.full_name) { repos.set(String(it.full_name).toLowerCase(), { push: x.push, inst: id }); row.repos = (row.repos || 0) + 1; }
          if (arr.length < 100) break;
        }
      } catch (e) { problems.push(String((e && e.message) || e).slice(0, 100)); }
    }
    // baOC02 review (PR #406): approvals may have changed while this ran - keep only what is approved NOW.
    const nowOk = r.approved || new Set();
    for (const [id, x] of insts) if (!nowOk.has(`${id}:${x.login}`)) { insts.delete(id); x.token = null; x.rtoken = null; }
    for (const [k, e] of repos) if (!insts.has(e.inst)) repos.delete(k);
    for (const row of seen) row.approved = nowOk.has(`${row.id}:${row.account}`);
    r.insts = insts; r.repos = repos; r.reposAt = now(); r.seen = seen.slice(0, 200);
    r.inventory=seen;
    r.expiry = "never";
    const waiting = seen.filter((x) => !x.approved).length;
    if (!all.length) { r.enabled = true; r.reason = "the App is not installed anywhere yet"; return; }
    if (!insts.size) { r.enabled = true; r.reason = `${waiting} installation(s) waiting for approval on the admin page; none approved yet`; return; }
    r.enabled = true; r.reason = problems.length ? problems.join("; ").slice(0, 200) : null;
  }
  // The installation token for owner/repo (async: may mint), or null.
  const stillApproved = (r, x) => !!x && !!r.approved && r.approved.has(`${x.id}:${x.login}`);
  async function appTokenFor(r, k, read = false) {
    const e = r.repos.get(k);
    const x = e && r.insts.get(e.inst);
    if (!x || !stillApproved(r, x)) return null;
    let tok;
    try { tok = await mintInst(r, x, read); } catch (err) { r.reason = String((err && err.message) || err).slice(0, 160); return null; }
    // baOC02 review round 2: a revoke may have arrived while the token was being minted
    return stillApproved(r, x) && r.insts.get(x.id) === x ? tok : null;
  }
  // Same, synchronous, from the warm cache (useNamed): null when no token with at least 1 minute left.
  function appTokenNow(r, k, read = false) {
    const e = r.repos.get(k);
    const x = e && r.insts.get(e.inst);
    const tk = read ? "rtoken" : "token", ek = read ? "rexpiresAt" : "expiresAt";
    return x && stillApproved(r, x) && x[tk] && x[ek] - now() > 60000 ? x[tk] : null;
  }
  const instLogin = (r, k) => { const e = r.kind === "app" && r.repos.get(k); const x = e && r.insts.get(e.inst); return x ? x.login : null; };
  async function discover(r) {
    if (r.checking) return r.checking;
    r.checking = (async () => {
      try {
        if (r.kind === "app") { await discoverApp(r); return; }
        if (primary && r.token === primary) { r.enabled = false; r.reason = "this is the main token itself"; return; }
        const u = await countedFetch(r,now,fetchImpl,API + "/user", { headers: hdrs(r.token) });
        observe(r, u.headers);
        if (u.status === 401) { r.enabled = false; r.reason = "GitHub rejected this token (revoked, expired or mistyped)"; return; }
        if (u.status !== 200) { r.reason = `GET /user: HTTP ${u.status}`; return; }
        const d = await u.json().catch(() => ({}));
        r.login = d && d.login ? String(d.login) : null;
        const ex = u.headers && typeof u.headers.get === "function" ? u.headers.get("github-authentication-token-expiration") : null;
        r.expiry = ex ? (Date.parse(String(ex).replace(" UTC", "Z").replace(" ", "T")) || null) : "never";
        if (primary && r.login && primaryLogin && r.login.toLowerCase() === primaryLogin.toLowerCase()) {
          r.enabled = false; r.reason = `same GitHub account as the main token (${r.login}): it reaches nothing new`; return;
        }
        const repos = new Map();
        for (let page = 1; page <= MAX_REPO_PAGES; page++) {
          const x = await countedFetch(r,now,fetchImpl,`${API}/user/repos?per_page=100&page=${page}`, { headers: hdrs(r.token) });
          observe(r, x.headers);
          if (x.status !== 200) break;
          const arr = await x.json().catch(() => []);
          if (!Array.isArray(arr) || !arr.length) break;
          for (const it of arr) {
            if (!it || !it.full_name) continue;
            const pm = it.permissions || {};
            repos.set(String(it.full_name).toLowerCase(), { push: !!(pm.push || pm.maintain || pm.admin) });
          }
          if (arr.length < 100) break;
        }
        r.repos = repos; r.reposAt = now();
        r.enabled = true; r.reason = null;
      } catch (e) {
        r.reason = `check failed: ${String(e && e.message || e).slice(0, 120)}`;
      } finally { r.checking = null; }
    })();
    return r.checking;
  }

  function observe(r, h) {
    if (!h || typeof h.get !== "function") return;
    const rem = h.get("x-ratelimit-remaining"), lim = h.get("x-ratelimit-limit"), rst = h.get("x-ratelimit-reset");
    const res = h.get("x-ratelimit-resource") || "core";
    if (rem !== null && rem !== undefined && res === "core") { r.remaining = Number(rem); if (lim) r.limit = Number(lim); if (rst) r.resetAt = Number(rst) * 1000; }
  }

  async function primaryAccess(owner, repo) {
    const k = `${owner}/${repo}`.toLowerCase();
    const c = access.get(k);
    if (c && now() - c.at < ACCESS_TTL_MS) return c;
    stats.access_checks++;
    let v = { at: now(), read: false, push: false };
    if (primary) {
      try {
        const r = await countedFetch(primaryMeter,now,fetchImpl,`${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { headers: hdrs(primary) });
        if (r.status === 200) {
          const d = await r.json().catch(() => ({}));
          const pm = (d && d.permissions) || {};
          v = { at: now(), read: true, push: !!(pm.push || pm.maintain || pm.admin) };
        }
      } catch {}
    }
    access.set(k, v);
    return v;
  }

  function allowedNow() {
    const a = allowedExtraTokens(); // null = no Worker header
    if (a === null) return local ? "*" : [];
    return a;
  }
  const allowedName = (a, n) => a === "*" || (Array.isArray(a) && a.includes(n));
  // @group items expand (one level; unknown groups give nothing).
  const expand = (a) => (Array.isArray(a) ? [...new Set(a.flatMap((x) => (x.startsWith("@") ? (groups[x.slice(1)] || []) : [x])))] : a);
  // May this call use extra token r on k, and at which level? { level: "full"|"read" } or { problem }.
  function accessOf(r, k, write) {
    const a = expand(allowedNow());
    let level;
    if (a === "*") {
      if (r.use === "off") return { problem: `extra token "${r.name}" is only for connections that name it (its class is "only listed")` };
      level = r.use === "read" ? "read" : "full";
    } else {
      const l = Array.isArray(a) ? a : [];
      const login = instLogin(r, k);
      if (!l.includes(r.name) && !l.includes(`${r.name}:*`) && !(login && l.includes(`${r.name}:${login}`))) return { problem: `this connection may not use the extra token "${r.name}"` };
      level = "full";
    }
    if (readOnlyNow()) level = "read";
    if (!inScope(r.scope, k)) return { problem: `extra token "${r.name}" is limited to ${r.scope.join(", ")}` };
    if (write && level === "read") return { problem: `extra token "${r.name}" is read-only for this connection` };
    return { level };
  }

  // Which extra token (if any) a call on owner/repo should use. Returns { name, token } or null (= main token).
  // noPrimary (#155): the connection may not use the main token, so an extra token that reaches the repo is used even
  // when the main token could do the call too.
  async function resolve({ owner, repo, write = false, noPrimary = false } = {}) {
    if (!owner || !repo || !list.size) return null;
    const k = `${owner}/${repo}`.toLowerCase();
    const a = allowedNow();
    if (a !== "*" && (!Array.isArray(a) || !a.length)) return null;
    const t = now();
    const lv = new Map();
    const cands = [...list.values()].filter((r) => {
      if (!(r.enabled && r.login && r.exhaustedUntil <= t && r.repos.has(k) && (!write || r.repos.get(k).push))) return false;
      const ac = accessOf(r, k, write);
      if (ac.problem) return false;
      lv.set(r.name, ac.level);
      return true;
    });
    if (!cands.length) return null;
    stats.resolved++;
    cands.sort((x, y) => (y.remaining ?? 5000) - (x.remaining ?? 5000));
    const forced = cands.find((r) => (r.prefer === "default" ? preferDefault : r.prefer) === "this");
    let pick = forced || null;
    if (!pick) {
      if (!noPrimary) {
        const pa = await primaryAccess(owner, repo);
        if (write ? pa.push : pa.read) { stats.primary_preferred++; return null; }
      }
      pick = cands[0];
    }
    const token = pick.kind === "app" ? await appTokenFor(pick, k, lv.get(pick.name) === "read") : pick.token;
    if (!token) return null;
    stats.used[pick.name] = (stats.used[pick.name] || 0) + 1;
    noteExtraTokenUsed(pick.name);
    return { name: pick.name, token };
  }

  // A GitHub reply to a request made with an extra token: rate counts, rate limit, rejected token.
  function noteReply(name, status, headers) {
    const r = list.get(name);
    if (!r) return;
    if(r.kind!=='app')sampleRate(r,headers,now());
    observe(r, headers);
    if (status === 401 && r.kind === "app") { for (const x of r.insts.values()) { x.token = null; x.expiresAt = 0; x.rtoken = null; x.rexpiresAt = 0; } } // re-mint next time
    else if (status === 401) { r.enabled = false; r.reason = "GitHub rejected this token (revoked or expired); fix or remove it"; log(`extra token ${name}: rejected by GitHub (401), disabled`); }
    if ((status === 403 || status === 429) && headers && typeof headers.get === "function" && (headers.get("x-ratelimit-remaining") === "0" || headers.get("retry-after"))) {
      const ra = Number(headers.get("retry-after"));
      r.exhaustedUntil = Number.isFinite(ra) && ra > 0 ? now() + ra * 1000 : (r.resetAt > now() ? r.resetAt : now() + 60000);
    }
  }

  // A: tokens from the Worker (admin page). Replaces every admin-sourced token by the Worker's list.
  // baOC02 review round 3 (PR #406): pulls run one after another, so an older answer (e.g. approvals before a revoke)
  // can never be applied after a newer one. A pull asked for while one runs waits for it and then reads afresh.
  let pullChain = Promise.resolve();
  function pullWorker() {
    const next = pullChain.then(() => pullWorkerOnce(), () => pullWorkerOnce());
    pullChain = next.catch(() => {});
    return next;
  }
  async function pullWorkerOnce() {
    if (!workerUrl || !runnerKey) return;
    stats.worker_pulls++;
    try {
      const r = await fetchImpl(String(workerUrl).replace(/\/+$/, "") + "/runner/tokens", { headers: { "x-runner-key": runnerKey } });
      if (r.status === 404) return; // older Worker
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (d && PREFS.includes(d.prefer_default)) preferDefault = d.prefer_default;
      // #156 / #157: rules and the internal choice come with the list (an older Worker sends neither: keep env ones).
      if (d && Array.isArray(d.repo_rules)) workerRules = parseRepoRules(d.repo_rules).rules;
      if (d && typeof d.internal_token === "string") workerInternal = d.internal_token;
      if (d && d.groups && typeof d.groups === "object") groups = cleanGroups(d.groups);
      if (d && d.version === workerVersion) return;
      const isApp = (x) => x.kind === "app" && typeof x.key === "string" && x.key && x.app_id;
      const got = Array.isArray(d && d.tokens) ? d.tokens.filter((x) => x && validName(x.name) && (isApp(x) || (typeof x.token === "string" && x.token))) : [];
      for (const [n, rr] of list) if (rr.source === "admin" && !got.some((x) => x.name === n && sameEntry(rr, x))) list.delete(n);
      for (const x of got) {
        const rr = add(isApp(x) ? { name: x.name, kind: "app", app_id: x.app_id, key: x.key, prefer: x.prefer, source: "admin", approved: x.approved, use: x.use, scope: x.scope }
          : { name: x.name, token: x.token, prefer: x.prefer, source: "admin", use: x.use, scope: x.scope });
        let reread = false;
        if (rr.kind === "app") {
          const nx = approvedSet(x.approved);
          if (setKey(nx) !== setKey(rr.approved || new Set())) {
            rr.approved = nx;
            for (const [id, it] of rr.insts) if (![...nx].some((k) => k.startsWith(`${id}:`))) { rr.insts.delete(id); it.token = null; it.rtoken = null; } // revoked: forget its tokens now
            for (const [k, e] of rr.repos) if (!rr.insts.has(e.inst)) rr.repos.delete(k);
            reread = true;
          }
        }
        if (reread && rr.checking) await rr.checking.catch(() => {}); // an in-flight discovery used the old approvals
        if ((!rr.login && rr.enabled) || reread) await discover(rr); else { rr.prefer = normPref(x.prefer); rr.use = normUse(x.use); rr.scope = normScope(x.scope); }
      }
      workerVersion = d ? d.version : null;
      stats.last_worker_error = null;
    } catch (e) { stats.worker_errors++; stats.last_worker_error = statsError(e); }
  }

  // Health of every extra token (admin AND secret ones) for the admin page: POST WORKER_URL/runner/tokens/status, only
  // when it changed (a KV write each time; the free plan has ~1,000 writes a day). Names, accounts, numbers - no tokens.
  let lastStatus = null;
  function statusBody() {
    return [...list.values()].map((r) => ({ name: r.name, source: r.source, enabled: r.enabled, reason: r.reason, account: r.login,
      repos: r.repos.size, token_expires_at: r.expiry === "never" ? "never" : (typeof r.expiry === "number" ? new Date(r.expiry).toISOString() : null),
      limit: r.limit, warning: r.kind === "app" ? null : lowLimitWarning(r), ...(r.kind === "app" ? { kind: "app", installs: r.insts.size, installations: r.seen || [] } : {}) }));
  }
  async function pushStatus() {
    if (!workerUrl || !runnerKey) return;
    const tokens = statusBody();
    // Keep only static metadata in the existing report; live rate changes
    // must not cause KV writes, even on a busy runner.
    const reserve=reserveReport?.()||[];
    const key = JSON.stringify([tokens,reserve]);
    if (key === lastStatus) return;
    try {
      const r = await fetchImpl(String(workerUrl).replace(/\/+$/, "") + "/runner/tokens/status", {
        method: "POST", headers: { "x-runner-key": runnerKey, "content-type": "application/json" },
        body: JSON.stringify({ tokens, env_errors: envErrors.slice(0, 20),...(reserve.length?{reserve}:{}) }),
      });
      if (r.status === 200 || r.status === 404) { lastStatus = key; stats.status_posts = (stats.status_posts || 0) + (r.status === 200 ? 1 : 0); }
    } catch {}
  }

  const api = {
    rateVisible(row,repoOk,ownerOk,fullApp){
      const r=list.get(row.name);
      if(!r?.enabled || !r.login)return false;
      if(row.kind==='pat' && r.kind!=='app'){
        for(const key of r.repos.keys())if(repoOk(key,r.name)&&!accessOf(r,key,false).problem)return true;
        return false;
      }
      if(row.kind!=='extra_app'||r.kind!=='app'||!ownerOk(row.account))return false;
      const x=r.insts.get(row.installation_id);
      if(!stillApproved(r,x)||x.login!==row.account||row.state!=='approved')return false;
      const command=fullApp?.name===r.name && fullApp.owners?.includes(x.login);
      for(const [key,entry] of r.repos){
        if(entry.inst!==x.id||!repoOk(key,r.name))continue;
        if(command || !accessOf(r,key,false).problem)return true;
      }
      return false;
    },
    async init({ primaryAccount = null } = {}) {
      primaryLogin = primaryAccount;
      const p = parseEnvTokens(envText);
      envErrors.push(...p.errors);
      for (const t of p.tokens) add(t);
      for (const r of list.values()) await discover(r);
      await pullWorker();
      await pushStatus();
      return api.stats();
    },
    setPrimaryAccount(login) { primaryLogin = login || primaryLogin; },
    // every 60 s: Worker list; every 10 min: repository lists (new repos / new collaborations).
    async refresh() {
      await pullWorker();
      for (const r of list.values()) {
        if (r.enabled === false) continue; // rejected / same account: fixed by replacing the token
        if (!r.login || now() - r.reposAt > (r.kind === "app" ? APP_TTL_MS : REPOS_TTL_MS)) await discover(r);
      }
      await pushStatus();
    },
    resolve,
    // #156: the named extra token for owner/repo if it may and can do the call now ({ name, token }), else
    // { problem } (why not). Same checks as resolve(), minus the preference logic.
    // 2026-12-15 full_app (the full-permission App's command tool): the App's approved installations, and a token for
    // one account's installation (read = GitHub-limited read-only token). Only approved installations, re-checked
    // after the mint like appTokenFor.
    fullAppAccounts(name) {
      const r = list.get(name);
      if (!r || r.kind !== "app") return null;
      return [...r.insts.values()].filter((x) => stillApproved(r, x)).map((x) => ({ account: x.login, type: x.type || null, installation: x.id, permissions: x.perms ? { ...x.perms } : null }));
    },
    // full_app commands that need a USER token: the signed-in user's token (admin page -> GitHub Apps -> Sign in a user)
    fullAppUsers(name) {
      const r = list.get(name);
      return r && r.kind === "app" && r.users ? [...r.users].map(([login, u]) => ({ login, expires: u.expires })) : [];
    },
    fullAppUserToken({ name, login = null } = {}) {
      const r = list.get(name);
      if (!r || r.kind !== "app") return { problem: `no extra GitHub App named "${name}" on this server (admin page -> GitHub Apps)` };
      const us = r.users ? [...r.users] : [];
      if (!us.length) return { problem: `no user is signed in to App "${name}", or user sign-in is switched off for it (admin page -> GitHub Apps -> Signed-in users)` };
      const want = login ? String(login).toLowerCase() : null;
      const hit = want ? us.find(([l]) => l === want) : us.length === 1 ? us[0] : null;
      if (!hit) return { problem: want ? `user "${want}" is not signed in to App "${name}" (signed in: ${us.map(([l]) => l).join(", ")})` : `say which user (argument account): signed in: ${us.map(([l]) => l).join(", ")}` };
      if (hit[1].expires && Date.parse(hit[1].expires) <= now()) return { problem: `the sign-in of ${hit[0]} expired; sign in again on the admin page (or add the App's client secret so it renews itself)` };
      stats.used[name] = (stats.used[name] || 0) + 1;
      return { token: hit[1].token, account: hit[0] };
    },
    // full_app App-level commands (/app/...): signed with the App's own key. Only /app paths.
    // onDispatch (PR #413 review): called right before the request is sent - never for a refusal above it
    async fullAppJwtFetch({ name, method = "GET", path = "/app", body, onDispatch } = {}) {
      const r = list.get(name);
      if (!r || r.kind !== "app") return { problem: `no extra GitHub App named "${name}" on this server (admin page -> GitHub Apps)` };
      if (!r.enabled) return { problem: `App "${name}" is not working (${r.reason || "not checked yet"})` };
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method))
        return { problem: "App-key method must be GET, POST, PUT, PATCH or DELETE" };
      // Check the raw segments before URL parsing can remove dot segments.
      // Query values are data, not path components.
      const invalid = { problem: "App-key calls require a canonical /app path without dot segments or encoded separators" };
      if (typeof path !== "string" || /[\x00-\x1f\x7f#]/.test(path)) return invalid;
      const raw = path.split("?", 1)[0];
      if (!/^\/app(?:\/|$)/.test(raw)) return invalid;
      let url;
      try {
        for (const segment of raw.split("/")) {
          const value = decodeURIComponent(segment);
          if (value === "." || value === ".." || /[\/\\\x00-\x1f\x7f]|%[0-9a-f]{2}/i.test(value)) return invalid;
        }
        url = new URL(path, API);
      } catch { return invalid; }
      if (url.origin !== API || !/^\/app(?:\/|$)/.test(url.pathname)) return invalid;
      const init = { method, signal:AbortSignal.timeout(30000), redirect:method==="GET"?"follow":"manual", headers: { ...jh(r), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) };
      stats.used[name] = (stats.used[name] || 0) + 1;
      if (typeof onDispatch === "function") onDispatch();
      r.jwtUsed=true;
      return { response: await countedFetch(r,now,fetchImpl,url.href, init) };
    },
    async fullAppToken({ name, account = null, read = false } = {}) {
      const r = list.get(name);
      if (!r || r.kind !== "app") return { problem: `no extra GitHub App named "${name}" on this server (admin page -> GitHub Apps)` };
      if (!r.enabled) return { problem: `App "${name}" is not working (${r.reason || "not checked yet"})` };
      const xs = [...r.insts.values()].filter((x) => stillApproved(r, x));
      if (!xs.length) return { problem: `App "${name}" has no approved installation yet (install it, then admin page -> GitHub Apps -> Approve)` };
      const acc = account ? String(account).toLowerCase() : null;
      const x = acc ? xs.find((y) => y.login === acc) : xs.length === 1 ? xs[0] : null;
      if (!x) return { problem: acc ? `App "${name}" has no approved installation on "${acc}" (approved: ${xs.map((y) => y.login).join(", ")})` : `say which account (argument account): approved installations: ${xs.map((y) => y.login).join(", ")}` };
      let tok;
      try { tok = await mintInst(r, x, read); } catch (e) { return { problem: String((e && e.message) || e).slice(0, 160) }; }
      if (!(stillApproved(r, x) && r.insts.get(x.id) === x)) return { problem: `the installation on ${x.login} was revoked just now` };
      stats.used[name] = (stats.used[name] || 0) + 1;
      return { token: tok, account: x.login, installation: x.id, type: x.type || null, perms: x.perms ? { ...x.perms } : null };
    },
    useNamed({ name, owner, repo, write = false } = {}) {
      const r = list.get(name);
      const k = `${owner}/${repo}`.toLowerCase();
      if (!r) return { problem: `extra token "${name}" is not on this server` };
      if (!r.enabled || !r.login) return { problem: `extra token "${name}" is not working (${r.reason || "not checked yet"})` };
      if (r.exhaustedUntil > now()) return { rateLimited: true, problem: `extra token "${name}" has no calls left this hour` };
      if (!r.repos.has(k)) return { problem: `extra token "${name}" does not reach ${owner}/${repo}` };
      const ac = accessOf(r, k, write);
      if (ac.problem) return { problem: ac.problem };
      if (write && !r.repos.get(k).push) return { problem: `extra token "${name}" cannot write to ${owner}/${repo}` };
      const token = r.kind === "app" ? appTokenNow(r, k, ac.level === "read") : r.token;
      if (!token) return { problem: `extra App "${name}": installation token not ready yet (try again in a minute)` };
      stats.used[name] = (stats.used[name] || 0) + 1;
      noteExtraTokenUsed(name);
      return { name, token };
    },
    rules() { return workerRules || envRules.rules; },
    ruleFor(owner, repo) { return matchRule(workerRules || envRules.rules, owner, repo); },
    internalToken() { return workerInternal !== null ? workerInternal : String(env.INTERNAL_TOKEN || ""); },
    ruleErrors() { return workerRules ? [] : envRules.errors; },
    rateRows,rateTarget,setPrimaryMeter(handle){primaryMeter=handle;},setReserveReport(read){reserveReport=read;},
    noteReply,
    names() { return [...list.keys()]; },
    nameOf(tok) {
      for (const r of list.values()) {
        if (r.kind === "app") { for (const x of r.insts.values()) if ((x.token && x.token === tok) || (x.rtoken && x.rtoken === tok)) return r.name; continue; }
        if (r.token === tok) return r.name;
      }
      return null;
    },
    secrets() {
      const out = [];
      for (const r of list.values()) {
        if (r.kind === "app") { out.push(r.key); for (const x of r.insts.values()) out.push(x.token, x.rtoken); } else out.push(r.token);
      }
      return out.filter((x) => typeof x === "string" && x.length >= 4);
    },
    // Owners whose repositories some extra token reaches (added to ALLOWED_OWNERS by the server).
    owners() {
      const s = new Set();
      for (const r of list.values()) if (r.enabled && r.login) for (const k of r.repos.keys()) if (inScope(r.scope, k)) s.add(k.split("/")[0]);
      return [...s];
    },
    preferDefault() { return preferDefault; },
    stats() {
      const t = now();
      return {
        prefer_default: preferDefault, ...stats, used: { ...stats.used }, env_errors: [...envErrors],
        tokens: [...list.values()].map((r) => ({
          name: r.name, source: r.source, enabled: r.enabled, reason: r.reason, account: r.login,
          prefer: r.prefer === "default" ? `default (${preferDefault})` : r.prefer, use: r.use, ...(r.scope.length ? { scope: r.scope } : {}),
          repos: r.repos.size, owners: [...new Set([...r.repos.keys()].map((k) => k.split("/")[0]))].slice(0, 20),
          remaining: r.remaining, limit: r.limit, exhausted_until: r.exhaustedUntil > t ? new Date(r.exhaustedUntil).toISOString() : null,
          token_expires_at: r.expiry === "never" ? "never" : (typeof r.expiry === "number" ? new Date(r.expiry).toISOString() : null),
          days_left: typeof r.expiry === "number" ? Math.floor((r.expiry - t) / 86400000) : null,
          warning: r.kind === "app" ? null : lowLimitWarning(r),
          ...(r.kind === "app" ? { kind: "app", app_id: r.appId, installations: [...r.insts.values()].map((x) => x.login) } : {}),
        })),
      };
    },
    _list: list,
  };
  return api;
}
