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
import { allowedExtraTokens, noteExtraTokenUsed } from "./call-context.mjs";
import { parseRepoRules, ruleFor as matchRule } from "../worker/src/token-rules.js";

const API = "https://api.github.com";
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED = new Set(["primary", "app", "reserve_pat", "main", "mine"]);
const ACCESS_TTL_MS = 10 * 60 * 1000;
const REPOS_TTL_MS = 10 * 60 * 1000;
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

export function makeExtraTokens({ primary = "", envText = "", env = process.env, workerUrl = "", runnerKey = "",
  fetchImpl = fetch, now = () => Date.now(), log = () => {}, local = false } = {}) {
  const list = new Map(); // name -> record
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
  const rec = (t) => ({ name: t.name, token: t.token, prefer: normPref(t.prefer), source: t.source, enabled: true, reason: "starting",
    login: null, repos: new Map(), reposAt: 0, remaining: null, limit: null, resetAt: 0, exhaustedUntil: 0, expiry: null, checking: null });

  function add(t) {
    const old = list.get(t.name);
    if (old && old.token === t.token && old.source === t.source) { old.prefer = normPref(t.prefer); return old; }
    if (old && old.source === "secret" && t.source === "admin") return old; // the secret keeps the name; that admin entry is ignored
    const r = rec(t);
    list.set(t.name, r);
    return r;
  }

  async function discover(r) {
    if (r.checking) return r.checking;
    r.checking = (async () => {
      try {
        if (primary && r.token === primary) { r.enabled = false; r.reason = "this is the main token itself"; return; }
        const u = await fetchImpl(API + "/user", { headers: hdrs(r.token) });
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
          const x = await fetchImpl(`${API}/user/repos?per_page=100&page=${page}`, { headers: hdrs(r.token) });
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
        const r = await fetchImpl(`${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { headers: hdrs(primary) });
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

  // Which extra token (if any) a call on owner/repo should use. Returns { name, token } or null (= main token).
  // noPrimary (#155): the connection may not use the main token, so an extra token that reaches the repo is used even
  // when the main token could do the call too.
  async function resolve({ owner, repo, write = false, noPrimary = false } = {}) {
    if (!owner || !repo || !list.size) return null;
    const k = `${owner}/${repo}`.toLowerCase();
    const a = allowedNow();
    if (a !== "*" && (!Array.isArray(a) || !a.length)) return null;
    const t = now();
    const cands = [...list.values()].filter((r) => r.enabled && r.login && allowedName(a, r.name) && r.exhaustedUntil <= t
      && r.repos.has(k) && (!write || r.repos.get(k).push));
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
    stats.used[pick.name] = (stats.used[pick.name] || 0) + 1;
    noteExtraTokenUsed(pick.name);
    return { name: pick.name, token: pick.token };
  }

  // A GitHub reply to a request made with an extra token: rate counts, rate limit, rejected token.
  function noteReply(name, status, headers) {
    const r = list.get(name);
    if (!r) return;
    observe(r, headers);
    if (status === 401) { r.enabled = false; r.reason = "GitHub rejected this token (revoked or expired); fix or remove it"; log(`extra token ${name}: rejected by GitHub (401), disabled`); }
    if ((status === 403 || status === 429) && headers && typeof headers.get === "function" && (headers.get("x-ratelimit-remaining") === "0" || headers.get("retry-after"))) {
      const ra = Number(headers.get("retry-after"));
      r.exhaustedUntil = Number.isFinite(ra) && ra > 0 ? now() + ra * 1000 : (r.resetAt > now() ? r.resetAt : now() + 60000);
    }
  }

  // A: tokens from the Worker (admin page). Replaces every admin-sourced token by the Worker's list.
  async function pullWorker() {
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
      if (d && d.version === workerVersion) return;
      const got = Array.isArray(d && d.tokens) ? d.tokens.filter((x) => x && validName(x.name) && typeof x.token === "string" && x.token) : [];
      for (const [n, rr] of list) if (rr.source === "admin" && !got.some((x) => x.name === n && x.token === rr.token)) list.delete(n);
      for (const x of got) { const rr = add({ name: x.name, token: x.token, prefer: x.prefer, source: "admin" }); if (!rr.login && rr.enabled) await discover(rr); else rr.prefer = normPref(x.prefer); }
      workerVersion = d ? d.version : null;
      stats.last_worker_error = null;
    } catch (e) { stats.worker_errors++; stats.last_worker_error = String(e && e.message || e).slice(0, 160); }
  }

  // Health of every extra token (admin AND secret ones) for the admin page: POST WORKER_URL/runner/tokens/status, only
  // when it changed (a KV write each time; the free plan has ~1,000 writes a day). Names, accounts, numbers - no tokens.
  let lastStatus = null;
  function statusBody() {
    return [...list.values()].map((r) => ({ name: r.name, source: r.source, enabled: r.enabled, reason: r.reason, account: r.login,
      repos: r.repos.size, token_expires_at: r.expiry === "never" ? "never" : (typeof r.expiry === "number" ? new Date(r.expiry).toISOString() : null),
      limit: r.limit, warning: lowLimitWarning(r) }));
  }
  async function pushStatus() {
    if (!workerUrl || !runnerKey) return;
    const tokens = statusBody();
    const key = JSON.stringify(tokens);
    if (key === lastStatus) return;
    try {
      const r = await fetchImpl(String(workerUrl).replace(/\/+$/, "") + "/runner/tokens/status", {
        method: "POST", headers: { "x-runner-key": runnerKey, "content-type": "application/json" },
        body: JSON.stringify({ tokens, env_errors: envErrors.slice(0, 20) }),
      });
      if (r.status === 200 || r.status === 404) { lastStatus = key; stats.status_posts = (stats.status_posts || 0) + (r.status === 200 ? 1 : 0); }
    } catch {}
  }

  const api = {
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
        if (!r.login || now() - r.reposAt > REPOS_TTL_MS) await discover(r);
      }
      await pushStatus();
    },
    resolve,
    // #156: the named extra token for owner/repo if it may and can do the call now ({ name, token }), else
    // { problem } (why not). Same checks as resolve(), minus the preference logic.
    useNamed({ name, owner, repo, write = false } = {}) {
      const r = list.get(name);
      const k = `${owner}/${repo}`.toLowerCase();
      if (!r) return { problem: `extra token "${name}" is not on this server` };
      if (!allowedName(allowedNow(), name)) return { problem: `this connection may not use the extra token "${name}"` };
      if (!r.enabled || !r.login) return { problem: `extra token "${name}" is not working (${r.reason || "not checked yet"})` };
      if (r.exhaustedUntil > now()) return { problem: `extra token "${name}" has no calls left this hour` };
      if (!r.repos.has(k)) return { problem: `extra token "${name}" does not reach ${owner}/${repo}` };
      if (write && !r.repos.get(k).push) return { problem: `extra token "${name}" cannot write to ${owner}/${repo}` };
      stats.used[name] = (stats.used[name] || 0) + 1;
      noteExtraTokenUsed(name);
      return { name, token: r.token };
    },
    rules() { return workerRules || envRules.rules; },
    ruleFor(owner, repo) { return matchRule(workerRules || envRules.rules, owner, repo); },
    internalToken() { return workerInternal !== null ? workerInternal : String(env.INTERNAL_TOKEN || ""); },
    ruleErrors() { return workerRules ? [] : envRules.errors; },
    noteReply,
    names() { return [...list.keys()]; },
    nameOf(tok) { for (const r of list.values()) if (r.token === tok) return r.name; return null; },
    secrets() { return [...list.values()].map((r) => r.token).filter((x) => typeof x === "string" && x.length >= 4); },
    // Owners whose repositories some extra token reaches (added to ALLOWED_OWNERS by the server).
    owners() {
      const s = new Set();
      for (const r of list.values()) if (r.enabled && r.login) for (const k of r.repos.keys()) s.add(k.split("/")[0]);
      return [...s];
    },
    preferDefault() { return preferDefault; },
    stats() {
      const t = now();
      return {
        prefer_default: preferDefault, ...stats, used: { ...stats.used }, env_errors: [...envErrors],
        tokens: [...list.values()].map((r) => ({
          name: r.name, source: r.source, enabled: r.enabled, reason: r.reason, account: r.login,
          prefer: r.prefer === "default" ? `default (${preferDefault})` : r.prefer,
          repos: r.repos.size, owners: [...new Set([...r.repos.keys()].map((k) => k.split("/")[0]))].slice(0, 20),
          remaining: r.remaining, limit: r.limit, exhausted_until: r.exhaustedUntil > t ? new Date(r.exhaustedUntil).toISOString() : null,
          token_expires_at: r.expiry === "never" ? "never" : (typeof r.expiry === "number" ? new Date(r.expiry).toISOString() : null),
          days_left: typeof r.expiry === "number" ? Math.floor((r.expiry - t) / 86400000) : null,
          warning: lowLimitWarning(r),
        })),
      };
    },
    _list: list,
  };
  return api;
}
