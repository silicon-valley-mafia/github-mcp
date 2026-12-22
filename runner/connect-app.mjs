import { statsError } from './redact.mjs';
// TODO #187: the "connect" GitHub App - a PUBLIC App that other accounts install on their repositories so the MCP can
// work there (Deepesh 2026-12-11: new App, separate from the reserve App; approval list ON). The private key stays in
// environment custom-github-mcp (GH_CONNECT_APP_ID / GH_CONNECT_APP_PRIVATE_KEY); installing never hands it out.
// - every few minutes: list the App's installations (App JWT), report them to the Worker (admin page: pending /
//   approved), pull the approval list back (GET WORKER_URL/runner/connect).
// - an installation is used ONLY when Deepesh approved that installation id for that account. Anything else (a stranger
//   installed the public App, an approved account re-installed = new id) stays pending and is never used.
// - per approved installation: one installation token (minted on demand, cached until 10 min before expiry) and its
//   repository list (GET /installation/repositories, 10 min). A call on owner/repo uses it when the installation
//   reaches that repo (+ contents:write for writes) and the call's connection may use extra identities.
// - name in audit lines / token_access: "app:<account>".
// Plugged in through withConnect(extras, connect): the same resolve / noteReply / owners / secrets hooks the extra
// tokens (#131) use, so custom tools, official tools, github_api, git sessions and gh_run all route the same way.
import { appJwt, maskInActions } from "./token-pool.mjs";
import {countedFetch,rateRow,rateHandle,sampleRate} from './rate.mjs';
import { allowedExtraTokens, noteExtraTokenUsed } from "./call-context.mjs";

const API = "https://api.github.com";
const LIST_TTL_MS = 5 * 60 * 1000;
const REPOS_TTL_MS = 10 * 60 * 1000;
export const connectName = (login) => `app:${String(login || "").toLowerCase()}`;

export function makeConnectApp({ appId = "", appKey = "", workerUrl = "", runnerKey = "", ownOwners = () => [],
  fetchImpl = fetch, now = () => Date.now(), log = () => {}, mask = maskInActions, jwt = appJwt, local = false } = {}) {
  const enabled = !!(appId && appKey);
  const insts = new Map(); // installation id -> record
  let approved = new Map(); // installation id -> account login (lower case), from the Worker
  let listedAt = 0, lastReport = null;
  const stats = { listed: 0, list_errors: 0, last_list_error: null, minted: 0, mint_errors: 0, used: {}, approvals_pulled: 0, approval_errors: 0 };
  const base = String(workerUrl || "").replace(/\/+$/, "");
  const jh = () => ({ authorization: "Bearer " + jwt(appId, appKey, Math.floor(now() / 1000)), accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" });
  const th = (tok) => ({ authorization: "Bearer " + tok, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp" });

  async function list() {
    if (!enabled) return;
    try {
      const all = [];
      for (let page = 1; page <= 10; page++) {
        const r = await fetchImpl(`${API}/app/installations?per_page=100&page=${page}`, { headers: jh() });
        if (r.status !== 200) throw new Error(`listing installations: HTTP ${r.status}`);
        const arr = await r.json();
        if (!Array.isArray(arr)) break;
        all.push(...arr);
        if (arr.length < 100) break;
      }
      const seen = new Set();
      for (const i of all) {
        const id = String(i.id);
        seen.add(id);
        const login = String((i.account && i.account.login) || "").toLowerCase();
        const old = insts.get(id);
        const rec = old || { id, token: null, expiresAt: 0, repos: new Map(), reposAt: 0, remaining: null, limit: null, exhaustedUntil: 0, reason: null };
        Object.assign(rec, { login, appName:i.app_slug, type: (i.account && i.account.type) || null, selection: i.repository_selection || null,
          permissions: i.permissions || {}, suspended: !!i.suspended_at, created_at: i.created_at || null });
        insts.set(id, rec);
      }
      for (const id of [...insts.keys()]) if (!seen.has(id)) insts.delete(id); // uninstalled: gone at once
      listedAt = now();
      stats.listed++;
      stats.last_list_error = null;
    } catch (e) { stats.list_errors++; stats.last_list_error = statsError(e); }
  }

  async function pullApprovals() {
    if (!base || !runnerKey) return;
    try {
      const r = await fetchImpl(`${base}/runner/connect`, { headers: { "x-runner-key": runnerKey } });
      if (r.status === 404) return; // older Worker: nothing approved
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      const m = new Map();
      for (const a of Array.isArray(d && d.approved) ? d.approved : []) if (a && /^\d{1,20}$/.test(String(a.id)) && a.account) m.set(String(a.id), String(a.account).toLowerCase());
      approved = m;
      stats.approvals_pulled++;
    } catch { stats.approval_errors++; }
  }

  // What the admin page shows (no tokens): every installation, approved or not.
  function report() {
    return [...insts.values()].map((x) => ({ id: x.id, account: x.login, type: x.type, repository_selection: x.selection,
      repos: x.reposAt ? x.repos.size : null, permissions: x.permissions, suspended: x.suspended, created_at: x.created_at,
      approved: isApproved(x), reason: x.reason }));
  }
  async function pushReport() {
    if (!base || !runnerKey || !enabled) return;
    const body = JSON.stringify({ app_id:String(appId), installations: report() });
    if (body === lastReport) return;
    try {
      const r = await fetchImpl(`${base}/runner/connect/status`, { method: "POST", headers: { "x-runner-key": runnerKey, "content-type": "application/json" }, body });
      if (r.status === 200 || r.status === 404) lastReport = body;
    } catch {}
  }

  const isApproved = (x) => approved.get(x.id) === x.login && !x.suspended;
  const own = () => new Set(ownOwners().map((o) => String(o).toLowerCase()));

  async function mint(x) {
    if (x.token && x.expiresAt - now() > 600000) return x.token;
    const r = await fetchImpl(`${API}/app/installations/${x.id}/access_tokens`, { method: "POST", headers: jh() });
    if (r.status === 404) { insts.delete(x.id); throw new Error("the installation was removed"); }
    if (r.status !== 201) { stats.mint_errors++; throw new Error(`minting a token for ${x.login}: HTTP ${r.status}`); }
    const d = await r.json();
    x.token = d.token; x.expiresAt = Date.parse(d.expires_at) || now() + 3600000;
    if (mask) { try { mask(x.token); } catch {} }
    stats.minted++;
    return x.token;
  }
  async function repos(x) {
    if (x.reposAt && now() - x.reposAt < REPOS_TTL_MS) return x.repos;
    const tok = await mint(x);
    const m = new Map();
    for (let page = 1; page <= 20; page++) {
      const r = await countedFetch(x,now,fetchImpl,`${API}/installation/repositories?per_page=100&page=${page}`, { headers: th(tok) });
      if (r.status !== 200) throw new Error(`listing ${x.login}'s repositories: HTTP ${r.status}`);
      const d = await r.json();
      const arr = Array.isArray(d && d.repositories) ? d.repositories : [];
      for (const it of arr) if (it && it.full_name) m.set(String(it.full_name).toLowerCase(), true);
      if (arr.length < 100) break;
    }
    x.repos = m; x.reposAt = now(); x.reason = null;
    return m;
  }

  const mayUse = (name) => { const a = allowedExtraTokens(); if (a === null) return local; return a === "*" || (Array.isArray(a) && (a.includes(name) || a.includes("app:*"))); };

  // { name, token } for a call on owner/repo, or null (not ours: main token / other extras decide).
  async function resolve({ owner, repo, write = false } = {}) {
    if (!enabled || !owner || !repo) return null;
    const o = String(owner).toLowerCase();
    if (own().has(o)) return null; // Deepesh's own repositories keep his own token / reserve App
    if (!listedAt || now() - listedAt > LIST_TTL_MS) { await list(); await pullApprovals(); }
    const x = [...insts.values()].find((i) => i.login === o);
    if (!x || !isApproved(x) || x.exhaustedUntil > now()) return null;
    const name = connectName(o);
    if (!mayUse(name)) return null;
    if (write && x.permissions.contents !== "write") return null;
    try {
      const rp = await repos(x);
      if (!rp.has(`${o}/${String(repo).toLowerCase()}`)) return null;
      const token = await mint(x);
      stats.used[name] = (stats.used[name] || 0) + 1;
      noteExtraTokenUsed(name);
      return { name, token };
    } catch (e) { x.reason = String((e && e.message) || e).slice(0, 160); return null; }
  }

  // Keeps a token + repository list ready for every approved installation, so a repository rule naming app:<account>
  // (token-pool ruleToken is synchronous) can be answered from memory. Runs at start and on every refresh (60 s).
  async function warm() {
    for (const x of insts.values()) {
      if (!isApproved(x) || x.exhaustedUntil > now()) continue;
      try { await repos(x); await mint(x); } catch (e) { x.reason = String((e && e.message) || e).slice(0, 160); }
    }
  }

  // #156-style repository rule "owner/repo = app:<account> [only]": { name, token } or { problem }.
  function useNamed({ name, owner, repo, write = false } = {}) {
    if (!enabled) return { problem: "the connect GitHub App is not set up on this server (GH_CONNECT_APP_ID / GH_CONNECT_APP_PRIVATE_KEY)" };
    const login = String(name || "").toLowerCase().slice(4);
    const o = String(owner || "").toLowerCase();
    if (own().has(o)) return { problem: `"${name}" is never used for the server owner's own repositories` };
    if (o !== login) return { problem: `"${name}" only reaches repositories of ${login}` };
    const x = [...insts.values()].find((i) => i.login === login);
    if (!x) return { problem: `${login} has not installed the connect App (or it was not seen yet)` };
    if (!isApproved(x)) return { problem: `the installation of ${login} is not approved on the admin page` };
    if (!mayUse(name)) return { problem: `this connection may not use "${name}"` };
    if (x.exhaustedUntil > now()) return { rateLimited: true, problem: `"${name}" has no calls left this hour` };
    if (write && x.permissions.contents !== "write") return { problem: `${login} gave the App no write access to code` };
    if (!x.reposAt) return { problem: `"${name}": repository list not loaded yet (${x.reason || "try again in a minute"})` };
    if (!x.repos.has(`${o}/${String(repo || "").toLowerCase()}`)) return { problem: `${login} did not give the App access to ${owner}/${repo}` };
    if (!x.token || x.expiresAt - now() < 60000) return { problem: `"${name}": token not ready yet (try again in a minute)` };
    stats.used[name] = (stats.used[name] || 0) + 1;
    noteExtraTokenUsed(name);
    return { name: connectName(login), token: x.token };
  }

  function byName(name) { return [...insts.values()].find((x) => connectName(x.login) === name) || null; }
  function noteReply(name, status, headers) {
    const x = byName(name);
    if (!x) return false;
    sampleRate(x,headers,now());
    if (headers && typeof headers.get === "function") {
      const rem = headers.get("x-ratelimit-remaining"), lim = headers.get("x-ratelimit-limit");
      if (rem !== null && rem !== undefined) { x.remaining = Number(rem); if (lim) x.limit = Number(lim); }
      if ((status === 403 || status === 429) && (headers.get("x-ratelimit-remaining") === "0" || headers.get("retry-after"))) {
        const ra = Number(headers.get("retry-after"));
        const rst = Number(headers.get("x-ratelimit-reset")) * 1000;
        x.exhaustedUntil = Number.isFinite(ra) && ra > 0 ? now() + ra * 1000 : (rst > now() ? rst : now() + 60000);
      }
    }
    if (status === 401) { x.token = null; x.expiresAt = 0; } // re-mint next time
    return true;
  }

  return {
    enabled,
    async init() { if (!enabled) return; await list(); await pullApprovals(); await warm(); await pushReport(); },
    async refresh() { if (!enabled) return; if (now() - listedAt >= LIST_TTL_MS) await list(); await pullApprovals(); await warm(); await pushReport(); },
    resolve,
    useNamed,
    noteReply,
    nameOf(tok) { const x = [...insts.values()].find((i) => i.token && i.token === tok); return x ? connectName(x.login) : null; },
    secrets() { return [...insts.values()].map((x) => x.token).filter((t) => typeof t === "string" && t.length >= 4); },
    owners() { return [...insts.values()].filter(isApproved).map((x) => x.login); },
    report,
    rateVisible(row,repoOk,ownerOk){
      const x=insts.get(row.installation_id);
      if(!enabled || !x || !isApproved(x) || !mayUse(row.name) || own().has(x.login) ||
         !ownerOk(x.login) || x.login!==row.account)return false;
      for(const key of x.repos.keys())if(repoOk(key,row.name))return true;
      return false;
    },
    rateTarget(tok){return tok && rateHandle([...insts.values()].find(x=>x.token===tok));},
    rateRows(){
      const meta={kind:'connect_app_installation',app_id:appId,app_name:'Connect App'};
      if(!insts.size)return appId?[rateRow(null,{...meta,name:'connect',state:enabled?'no installations reported':'disabled'},now())]:[];
      return [...insts.values()].map(x=>rateRow(x,{...meta,name:connectName(x.login),app_name:x.appName||meta.app_name,
        account:x.login,installation_id:x.id,permissions:x.permissions,state:x.suspended?'suspended':isApproved(x)?'approved':'pending'},now()));
    },
    stats() {
      return { enabled, app_id: enabled ? String(appId) : null, ...stats, used: { ...stats.used },
        installations: report().map((r) => ({ ...r, name: connectName(r.account) })) };
    },
    _insts: insts,
  };
}

// The extra-tokens object with the connect App in front of it for other owners' repositories.
// Not set up (no GH_CONNECT_APP_*): only server_info's stats gain connect_app { enabled: false }.
export function withConnect(extras, connect) {
  if (!connect || !extras) return extras;
  return new Proxy(extras, {
    get(t, k) {
      const isApp = (a) => String((a && a.name) || "").toLowerCase().startsWith("app:");
      if(k==='rateRows')return ()=>[...(t.rateRows?.()||[]),...(connect.rateRows?.()||[])];
      if(k==='rateVisible')return (row,...args)=>row.kind==='connect_app_installation'
        ? connect.rateVisible?.(row,...args) : t.rateVisible?.(row,...args);
      if(k==='rateTarget')return tok=>connect.rateTarget?.(tok)||t.rateTarget?.(tok);
      if (k === "useNamed") return (a) => (isApp(a) ? connect.useNamed(a) : t.useNamed(a));
      if (!connect.enabled) {
        if (k === "stats") return () => ({ ...t.stats(), connect_app: connect.stats() });
        const v0 = t[k];
        return typeof v0 === "function" ? v0.bind(t) : v0;
      }
      if (k === "init") return async (o) => { const r = await t.init(o); try { await connect.init(); } catch {} return r; };
      if (k === "refresh") return async () => { await t.refresh(); try { await connect.refresh(); } catch {} };
      if (k === "resolve") return async (what) => (await connect.resolve(what)) || t.resolve(what);
      if (k === "noteReply") return (n, s, h) => { if (!connect.noteReply(n, s, h)) t.noteReply(n, s, h); };
      if (k === "nameOf") return (tok) => connect.nameOf(tok) || t.nameOf(tok);
      if (k === "secrets") return () => [...t.secrets(), ...connect.secrets()];
      if (k === "owners") return () => [...new Set([...t.owners(), ...connect.owners()])];
      if (k === "stats") return () => ({ ...t.stats(), connect_app: connect.stats() });
      const v = t[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}
