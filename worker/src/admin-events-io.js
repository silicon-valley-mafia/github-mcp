// Weekly admin-event history: the I/O side (GitHub contents API). The rules live in
// admin-events.js (pure); this file only reads and writes. Everything it needs is passed in:
//   deps    = { fetch, now }        now() -> milliseconds. Optional: timeoutMs, apiBase.
//   cfg     = { repo: "owner/name", branch: "main" }   (validateEventsSettings().value)
//   tok     = the token text, or { token } as resolveIdentity returns it
// No function here throws: a problem comes back as { error, status }. A token never appears in
// an error text.
import { planFlush, mergeFile, ack, weekList, scrubEvent, EVENTS_DIR } from "./admin-events.js";

// The token page's "only for" list: owner, owner/repo or a * pattern (the same rule as runner/extra-tokens.mjs inScope).
const globRe = (g) => new RegExp("^" + g.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
export function inScope(scope, repo) {
  if (!scope || !scope.length) return true;
  return scope.some((g) => typeof g === "string" && globRe(g.includes("/") ? g : `${g}/*`).test(repo));
}

export const GH_API = "https://api.github.com";
export const GH_API_VERSION = "2022-11-28";
export const GH_USER_AGENT = "custom-github-mcp";
export const GH_TIMEOUT_MS = 15000;
export const APP_TOKEN_SKEW_MS = 5 * 60 * 1000; // a cached App token is not used in its last 5 minutes
export const APP_CACHE_MAX = 40; // cached App tokens kept at most
export const FLUSH_RETRIES = 3; // after a sha conflict: read again and try again, this many times
const ACCEPT_JSON = "application/vnd.github+json";
const ACCEPT_RAW = "application/vnd.github.raw+json";

// ---------------------------------------------------------------- helpers

const tokenOf = (tok) => (typeof tok === "string" ? tok : tok && typeof tok.token === "string" ? tok.token : "");
const encPath = (path) => String(path).split("/").map(encodeURIComponent).join("/");
const contentsUrl = (cfg, path) => `/repos/${cfg.repo}/contents/${encPath(path)}?ref=${encodeURIComponent(cfg.branch)}`;

// An error text that is safe to show and to log: no token, no key, short.
function safeText(text, secrets) {
  let s = String(text === undefined || text === null ? "" : text);
  for (const secret of secrets || []) if (typeof secret === "string" && secret.length >= 4) s = s.split(secret).join("[token]");
  return scrubEvent(s).replace(/\s+/g, " ").trim().slice(0, 200);
}

// One GitHub call. -> { status, ok, headers, json | text | bytes } ; status 0 = no answer (network, timeout).
// want: "json" (default), "bytes" or "none".
async function gh(deps, token, method, path, { accept = ACCEPT_JSON, body, want = "json", maxBytes = 0 } = {}) {
  if (!deps || typeof deps.fetch !== "function") return { status: 0, ok: false, message: "no fetch was passed in" };
  const headers = { authorization: `Bearer ${token}`, accept, "x-github-api-version": GH_API_VERSION, "user-agent": GH_USER_AGENT };
  if (body !== undefined) headers["content-type"] = "application/json";
  const ms = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : GH_TIMEOUT_MS;
  // Own timer (not AbortSignal.timeout): Node runs that one unref'd, so with nothing else pending the
  // event loop could finish while a call hangs. This timer is always cleared; it covers the body read too.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    let res;
    try {
      // redirect "manual": a redirect is never followed (each hop would be one more call on the platform's
      // count). A 3xx answer comes back as it is and is a failed call like any other status outside 200-299.
      res = await deps.fetch(`${deps.apiBase || GH_API}${path}`, { method, headers, redirect: "manual", signal: ctrl.signal, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    } catch (e) {
      if(e?.budget===true)return {status:0,ok:false,message:"call budget used up"};
      const name = e && e.name;
      return { status: 0, ok: false, message: ctrl.signal.aborted || name === "TimeoutError" || name === "AbortError" ? `no answer from GitHub within ${Math.round(ms / 1000)} s` : "GitHub could not be reached" };
    }
    const out = { status: res.status, ok: res.status >= 200 && res.status < 300, headers: res.headers };
    try {
      if (out.ok && want === "bytes" && maxBytes > 0) {
        // S9: never take in more than maxBytes. The size GitHub announces is looked at first; then the body is read
        // piece by piece and dropped as soon as it is over the limit (out.too_big = bytes seen so far).
        const len = res.headers && typeof res.headers.get === "function" ? Number(res.headers.get("content-length")) : NaN;
        if (Number.isFinite(len) && len > maxBytes) { try { await res.body?.cancel(); } catch {} out.too_big = len; }
        else if (res.body && typeof res.body.getReader === "function") {
          const reader = res.body.getReader();
          const parts = [];
          let n = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            n += value.length;
            if (n > maxBytes) { try { await reader.cancel(); } catch {} out.too_big = n; break; }
            parts.push(value);
          }
          if (!out.too_big) { const all = new Uint8Array(n); let at = 0; for (const p of parts) { all.set(p, at); at += p.length; } out.bytes = all; }
        } else out.bytes = new Uint8Array(await res.arrayBuffer());
      }
      else if (out.ok && want === "bytes") out.bytes = new Uint8Array(await res.arrayBuffer());
      else if (out.ok && want === "none") { /* body not needed */ } else {
        const text = await res.text();
        try { out.json = text ? JSON.parse(text) : null; } catch { out.json = null; }
        if (!out.ok) out.message = out.json && typeof out.json.message === "string" ? out.json.message : "";
      }
    } catch { out.status = 0; out.ok = false; out.message = "the answer from GitHub broke off"; }
    return out;
  } finally {
    clearTimeout(timer);
  }
}

function rateLimited(r) {
  const h = r.headers && typeof r.headers.get === "function" ? r.headers : null;
  if (r.status === 429) return true;
  return r.status === 403 && !!h && (h.get("retry-after") !== null || h.get("x-ratelimit-remaining") === "0");
}

// A failed call -> { error, status }. `what` says what was being done ("read events/2026/W51.jsonl").
function problem(r, what, cfg, token) {
  const said = r.message ? ` (GitHub: ${safeText(r.message, [token])})` : "";
  let error;
  if (r.status === 0) error = `${what}: ${r.message || "GitHub could not be reached"}`;
  else if (rateLimited(r)) error = `${what}: GitHub rate limit reached; try again later${said}`;
  else if (r.status === 401) error = `${what}: GitHub refused the token (401) - the identity chosen for the event files is wrong or its token has expired`;
  else if (r.status === 403) error = `${what}: GitHub refused (403) - the identity may not write contents of ${cfg.repo}${said}`;
  else if (r.status === 404) error = `${what}: not found (404) - the repo ${cfg.repo} does not exist or the identity cannot see it`;
  else error = `${what}: GitHub answered ${r.status}${said}`;
  return { error: safeText(error, [token]), status: r.status, ...(rateLimited(r) ? { rate_limited: true } : {}) };
}

// After a 404: is it the file, the branch or the repo? -> null when the branch is there, else { error, status: 404 }.
async function branchProblem(cfg, token, deps, memo) {
  if (memo && memo.branchOk) return null;
  const b = await gh(deps, token, "GET", `/repos/${cfg.repo}/branches/${encPath(cfg.branch)}`, { want: "none" });
  if (b.ok) { if (memo) memo.branchOk = true; return null; }
  if (b.status !== 404) return problem(b, `check branch ${cfg.branch}`, cfg, token);
  const r = await gh(deps, token, "GET", `/repos/${cfg.repo}`, { want: "none" });
  if (r.ok) return { error: `branch ${cfg.branch} does not exist in ${cfg.repo}; create it or choose another branch (event files are never written to a new branch by themselves)`, status: 404, missing_branch: true };
  return problem(r, `open ${cfg.repo}`, cfg, token);
}

function checkArgs(cfg, tok) {
  if (!cfg || typeof cfg.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(cfg.repo) || typeof cfg.branch !== "string" || !cfg.branch) return { error: "event files: repo (owner/name) and branch are not set", status: 0 };
  if (!tokenOf(tok)) return { error: "event files: no token for the chosen identity", status: 0 };
  return null;
}

// Git's name for these bytes (the "sha" the contents API lists for a file): sha1("blob <length>\0" + bytes).
export async function gitBlobSha(bytes) {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head, 0); all.set(bytes, head.length);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-1", all))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// List one directory. -> { entries: [...] } | { missing: true } | { error, status }
async function listDir(cfg, token, dir, deps, memo) {
  const r = await gh(deps, token, "GET", contentsUrl(cfg, dir));
  if (r.status === 404) return (await branchProblem(cfg, token, deps, memo)) || { missing: true };
  if (!r.ok) return problem(r, `list ${dir}`, cfg, token);
  if (!Array.isArray(r.json)) return { error: `list ${dir}: it is a file, not a folder`, status: r.status };
  return { entries: r.json };
}

// ---------------------------------------------------------------- resolveIdentity

// Which token writes the event files.
//   identity "main" (or empty) -> env.MCP_GH_PAT
//   a name from the token page -> helpers.loadToken(name) gives { token } (a PAT) or
//     { kind: "app", app_id, key } (an App: a token for just this repo, contents: write, is made with
//     helpers.appJwt(appId, pem, nowSec) and kept in helpers.cache (a Map) until 5 minutes before it ends)
// -> { token, who } (+ expires_at, cached for an App) | { error }
export async function resolveIdentity(env, identity, repo, deps, helpers) {
  const name = typeof identity === "string" && identity.trim() ? identity.trim() : "main";
  if (name === "main") {
    const token = env && typeof env.MCP_GH_PAT === "string" ? env.MCP_GH_PAT.trim() : "";
    return token ? { token, who: "main" } : { error: "event files: the main token (MCP_GH_PAT) is not set" };
  }
  const h = helpers || {};
  if (typeof h.loadToken !== "function") return { error: `event files: no token named "${safeText(name)}"`, gone: true };
  const cache0 = h.cache instanceof Map ? h.cache : null;
  // every cached token of this identity (any repository, any permission) goes when the identity may not be used
  // any more, or when the token page moved on
  const purge = (keepRev) => { if (cache0) for (const k of [...cache0.keys()]) { const p = k.split("|"); if (p[0] === name && (keepRev === undefined || p.length !== 5 || p[4] !== keepRev)) cache0.delete(k); } };
  let rec;
  try { rec = await h.loadToken(name); } catch { purge(); return { error: `event files: the token "${safeText(name)}" could not be read`, unreadable: true }; }
  if (!rec || typeof rec !== "object") { purge(); return { error: `event files: no token named "${safeText(name)}" (it may have been removed from the token page)`, gone: true }; }
  if (rec.rev !== undefined) purge(String(rec.rev));
  // The token page's own limits hold here too, checked at every use (also when a cached App token is at hand):
  // a token "only for" some repositories is not used outside them, and an App only through an installation the
  // owner approved (id AND account). rec.scope / rec.approved come from helpers.loadToken; without them there is
  // nothing to check (a caller that has no token page).
  if (Array.isArray(rec.scope) && rec.scope.length && !(typeof repo === "string" && inScope(rec.scope, repo.toLowerCase()))) {
    purge();
    return { error: `event files: the token "${safeText(name)}" is limited to other repositories on the token page (its "only for" list)`, status: 403, policy: true };
  }
  if (rec.kind !== "app") {
    const token = typeof rec.token === "string" ? rec.token.trim() : "";
    return token ? { token, who: name, ...(rec.rev !== undefined ? { rev: String(rec.rev) } : {}) } : { error: `event files: the token "${safeText(name)}" is empty` };
  }
  const approved = Array.isArray(rec.approved) ? rec.approved.filter((a) => a && /^\d{1,20}$/.test(String(a.id)) && a.account).map((a) => `${a.id}:${String(a.account).toLowerCase()}`) : null;
  if (approved && !approved.length) purge();
  if (approved && !approved.length) return { error: `event files: the App "${safeText(name)}" has no approved installation (admin page -> GitHub Apps -> Approve)`, status: 403, policy: true };
  const perm = h.permission === "read" ? "read" : "write";
  if (typeof repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(repo)) return { error: "event files: repo (owner/name) is not set" };
  if (!deps || typeof deps.now !== "function") return { error: "event files: no clock was passed in" };
  const now = deps.now();
  const cache = h.cache instanceof Map ? h.cache : null;
  // The key names the App itself, the permission and the token page's revision: a token made for another App of
  // the same name, for writing, or before the token page changed is never handed out again.
  const cacheKey = approved || perm === "read" || rec.rev !== undefined ? `${name}|${repo.toLowerCase()}|${String(rec.app_id)}|${perm}|${rec.rev === undefined ? "" : String(rec.rev)}` : `${name}|${repo.toLowerCase()}`;
  const hit = cache ? cache.get(cacheKey) : null;
  if (hit && typeof hit.token === "string" && Number.isFinite(hit.exp) && now < hit.exp - APP_TOKEN_SKEW_MS && (!approved || approved.includes(hit.inst))) return { token: hit.token, who: name, expires_at: hit.expires_at, cached: true, ...(rec.rev !== undefined ? { rev: String(rec.rev) } : {}) };
  if (cache && cacheKey.split("|").length === 5) for (const k of [...cache.keys()]) { const p5 = k.split("|"); if (k !== cacheKey && p5.length === 5 && p5[0] === name && p5[2] !== String(rec.app_id)) cache.delete(k); } // the same name, another App: gone
  while (cache && cache.size >= APP_CACHE_MAX) cache.delete(cache.keys().next().value); // bounded (room for the one about to be added): the oldest entries go first
  if (typeof h.appJwt !== "function") return { error: `event files: the App "${safeText(name)}" cannot sign in here` };
  let jwt;
  try { jwt = await h.appJwt(rec.app_id, rec.key, Math.floor(now / 1000)); } catch { jwt = ""; }
  if (typeof jwt !== "string" || !jwt) return { error: `event files: the private key of the App "${safeText(name)}" cannot be used` };
  const secrets = [jwt, rec.key];
  const cfg = { repo, branch: "" };
  const inst = await gh(deps, jwt, "GET", `/repos/${repo}/installation`);
  if (inst.status === 404) return { error: `event files: the App "${safeText(name)}" is not installed on ${repo}`, status: 404 };
  if (!inst.ok || !inst.json || (typeof inst.json.id !== "number" && typeof inst.json.id !== "string")) {
    const p = problem(inst.ok ? { ...inst, status: 502, message: "no installation id in the answer" } : inst, `find the installation of the App "${name}"`, cfg, jwt);
    return { ...p, error: safeText(p.error, secrets) };
  }
  const instKey = `${inst.json.id}:${String((inst.json.account && inst.json.account.login) || "").toLowerCase()}`;
  if (approved && !approved.includes(instKey)) purge();
  if (approved && !approved.includes(instKey)) return { error: `event files: the installation of the App "${safeText(name)}" on ${repo.split("/")[0]} is not approved on the admin page (GitHub Apps -> Approve)`, status: 403, policy: true };
  const made = await gh(deps, jwt, "POST", `/app/installations/${encodeURIComponent(String(inst.json.id))}/access_tokens`, { body: { repositories: [repo.split("/")[1]], permissions: { contents: perm } } });
  if (!made.ok || !made.json || typeof made.json.token !== "string" || !made.json.token) {
    const p = problem(made.ok ? { ...made, status: 502, message: "no token in the answer" } : made, `get a token for the App "${name}"`, cfg, jwt);
    if (made.status === 422) p.error = `get a token for the App "${name}": GitHub refused (422) - the App needs the permission "Contents: ${perm === "read" ? "read" : "read and write"}" on ${repo}`;
    return { ...p, error: safeText(p.error, secrets) };
  }
  // The token page may have changed while GitHub was asked (an approval taken back, the App replaced): the new
  // token is handed out only when the page still says the same. h.revision(name) -> the revision now, or null
  // when that cannot be told for sure (then: no token).
  if (typeof h.revision === "function") {
    let nowRev = null;
    try { nowRev = await h.revision(name); } catch { nowRev = null; }
    if (nowRev === null || String(nowRev) !== String(rec.rev)) { purge(); return { error: "event files: the token page changed (or could not be checked) while the App was signing in; nothing was done - try again", status: 409, policy: true, changed: true }; }
  }
  const exp = Date.parse(made.json.expires_at);
  if (cache && Number.isFinite(exp)) cache.set(cacheKey, { token: made.json.token, exp, expires_at: made.json.expires_at, inst: instKey });
  return { token: made.json.token, who: name, expires_at: made.json.expires_at || null, cached: false, ...(rec.rev !== undefined ? { rev: String(rec.rev) } : {}) };
}

// ---------------------------------------------------------------- listWeeks

// The week files in the repo, newest first.
// -> { weeks: [{ key, path, sha, size }] } | { error, status }. No events folder yet -> { weeks: [] }.
// One call for events/ and one per year folder.
// opts.maxYears: read at most this many year folders, newest first; opts.beforeYear: only years before this one.
// When older year folders are left, the answer also has more_before: "<year>" (pass it as beforeYear).
export async function listWeeks(cfg, tok, deps, opts = {}) {
  const bad = checkArgs(cfg, tok);
  if (bad) return bad;
  const token = tokenOf(tok);
  const memo = {};
  const top = await listDir(cfg, token, EVENTS_DIR, deps, memo);
  if (top.error) return top;
  if (top.missing) return { weeks: [] };
  const info = new Map();
  let years = top.entries.filter((e) => e && e.type === "dir" && /^\d{4}$/.test(String(e.name))).map((e) => String(e.name)).sort();
  let more = null;
  const o = opts && typeof opts === "object" ? opts : {};
  if (typeof o.beforeYear === "string" && /^\d{4}$/.test(o.beforeYear)) years = years.filter((y) => y < o.beforeYear);
  if (Number.isInteger(o.maxYears) && o.maxYears > 0 && years.length > o.maxYears) { years = years.slice(-o.maxYears); more = years[0]; }
  for (const year of years) {
    const dir = await listDir(cfg, token, `${EVENTS_DIR}/${year}`, deps, memo);
    if (dir.error) return dir;
    if (dir.missing) continue;
    for (const e of dir.entries) if (e && e.type === "file" && typeof e.path === "string") info.set(e.path, { sha: typeof e.sha === "string" ? e.sha : null, size: Number.isFinite(e.size) ? e.size : null });
  }
  return { weeks: weekList([...info.keys()]).map((w) => ({ ...w, ...info.get(w.path) })), ...(more ? { more_before: more } : {}) };
}

// ---------------------------------------------------------------- readWeek

// One week file. -> { text, sha, size } | { missing: true } | { error, status }
// The sha is asked first (the listing of the year folder; or pass opts.sha from listWeeks), the
// text second, with the raw media type (works up to 100 MB). If the file changes in between, the
// sha is the older one and a write with it is refused by GitHub - never the other way round.
// The bytes must be valid UTF-8; if not, that is an error and the file is left as it is.
export async function readWeek(cfg, tok, path, deps, opts = {}) {
  const bad = checkArgs(cfg, tok);
  if (bad) return bad;
  const token = tokenOf(tok);
  const memo = (opts && opts.memo) || {};
  if (typeof path !== "string" || !weekList([path]).length) return { error: "read: not a week file path", status: 0 };
  let sha = opts && typeof opts.sha === "string" && opts.sha ? opts.sha : null;
  const maxBytes = Number.isFinite(deps && deps.maxBytes) && deps.maxBytes > 0 ? deps.maxBytes : 0;
  const tooBig = (size) => ({ error: `read ${path}: the file has ${size} bytes, more than this server reads in one go (${maxBytes}); it is left as it is and nothing was written`, status: 0, too_big: true, size });
  if (!sha) {
    const dir = await listDir(cfg, token, path.slice(0, path.lastIndexOf("/")), deps, memo);
    if (dir.error) return dir;
    if (dir.missing) return { missing: true };
    const entry = dir.entries.find((e) => e && e.type === "file" && e.path === path);
    if (!entry || typeof entry.sha !== "string") return { missing: true };
    // the listing says how big the file is: a file over the limit is not fetched at all
    if (maxBytes && Number.isFinite(entry.size) && entry.size > maxBytes) return tooBig(entry.size);
    sha = entry.sha;
  }
  const r = await gh(deps, token, "GET", contentsUrl(cfg, path), { accept: ACCEPT_RAW, want: "bytes", maxBytes });
  if (r.status === 404) return (await branchProblem(cfg, token, deps, memo)) || { missing: true };
  if (!r.ok) return problem(r, `read ${path}`, cfg, token);
  if (r.too_big) return tooBig(r.too_big);
  if (maxBytes && r.bytes.length > maxBytes) return tooBig(r.bytes.length);
  // deps.bindSha: the bytes must BE the listed version (git's sha of them equals the listed sha). The raw read
  // follows the branch, so after a push or a rollback in between it can show another version than the listing.
  if (deps && deps.bindSha && (await gitBlobSha(r.bytes)) !== sha) return { changed: true };
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(r.bytes); } catch { return { error: `read ${path}: the file is not valid UTF-8; it is left as it is and nothing was written`, status: 0, invalid: true }; }
  return { text, sha, size: r.bytes.length };
}

// ---------------------------------------------------------------- flushOutbox

// Write the outbox to its week files, one commit per week ("admin events 2026-W51").
// -> { outbox, wrote: [paths], errors: [{ path, status, error }], stopped }
// Per week: read the file, add only the lines it does not hold yet, PUT with the file's sha; then,
// and only then, ack that week in the outbox. All lines already there -> ack, no write.
// 409 / 422 (someone else wrote in between): read again and try again, up to 3 times.
// Anything else (401 / 403 / 404, a missing branch, a rate limit, a server error, no answer, a
// file that is not UTF-8): stop there and keep the rest of the outbox (stopped: true).
// Calling it again later is always safe.
export async function flushOutbox(cfg, tok, outbox, deps) {
  const out = { outbox: ack(outbox, []), wrote: [], errors: [], stopped: false };
  const bad = checkArgs(cfg, tok);
  if (bad) { out.errors.push({ path: null, ...bad }); out.stopped = true; return out; }
  const token = tokenOf(tok);
  const memo = {};
  const fail = (path, p, stop) => { out.errors.push({ path, status: p.status, error: p.error, ...(p.too_big ? { too_big: true } : {}) }); if (stop) out.stopped = true; };
  const maxBytes = Number.isFinite(deps && deps.maxBytes) && deps.maxBytes > 0 ? deps.maxBytes : 0;
  for (const week of planFlush(out.outbox, {})) {
    const { path } = week;
    const key = weekList([path])[0].key;
    const mine = new Set(week.ackSeqs);
    const part = { ...out.outbox, items: out.outbox.items.filter((e) => mine.has(e.seq)) };
    let done = false;
    for (let attempt = 0; attempt <= FLUSH_RETRIES && !done && !out.stopped; attempt += 1) {
      const old = await readWeek(cfg, token, path, deps, { memo });
      if (old.changed) { // the file changed between listing and reading: a real race, read again
        if (attempt === FLUSH_RETRIES) fail(path, { status: 409, error: `write ${path}: the file kept changing (${FLUSH_RETRIES + 1} tries); the events stay queued` }, false);
        continue;
      }
      if (old.error) { fail(path, old, true); break; }
      const step = planFlush(part, { [path]: old.missing ? "" : old.text })[0];
      if (!step) { done = true; break; }
      if (step.append.length) {
        // S9: the file as it WOULD be is measured (UTF-8 bytes) before anything is sent. Over the limit: no write -
        // this server could not read its own file afterwards. The events of this week stay queued; the file stays
        // as it is; other weeks are not held up (stop = false).
        const merged = mergeFile(old.missing ? "" : old.text, step.append);
        if (maxBytes) {
          const size = new TextEncoder().encode(merged).length;
          if (size > maxBytes) { fail(path, { status: 0, too_big: true, error: `write ${path}: with the new events the file would have ${size} bytes, more than this server reads in one go (${maxBytes}); nothing was written, the file is left as it is and the events of that week stay queued` }, false); break; }
        }
        // deps.guard: asked right before EVERY write. It answers null (go on) or { error, status } (stop: the
        // events stay queued). The routes use it to check that the token page still allows this identity.
        if (deps && typeof deps.guard === "function") {
          let stop = null;
          try { stop = await deps.guard(); } catch { stop = { error: `write ${path}: the check before writing failed; nothing was written`, status: 0 }; }
          if (stop) { fail(path, { status: stop.status || 0, error: safeText(stop.error, [token]) }, true); break; }
        }
        const body = { message: `admin events ${key}`, content: utf8ToBase64(merged), branch: cfg.branch, ...(old.missing ? {} : { sha: old.sha }) };
        const put = await gh(deps, token, "PUT", `/repos/${cfg.repo}/contents/${encPath(path)}`, { body });
        // 409 = the sha is no longer the newest; 422 about the sha = the file was created in between. Those two are
        // races and are tried again. With deps.strict any other 422 (a validation refusal) is NOT: it stops here.
        const shaRace = put.status === 422 && (!(deps && deps.strict) || /\bsha\b/i.test(String(put.message || "")));
        if (put.status === 409 || shaRace) {
          if (attempt === FLUSH_RETRIES) fail(path, { status: put.status, error: `write ${path}: the file kept changing (${FLUSH_RETRIES + 1} tries); the events stay queued` }, false);
          continue;
        }
        if (!put.ok) {
          let p = problem(put, `write ${path}`, cfg, token);
          if (put.status === 404) p = (await branchProblem(cfg, token, deps, {})) || { status: 404, error: `write ${path}: GitHub answered 404 - the identity can read ${cfg.repo} but may not write to it` };
          fail(path, p, true);
          break;
        }
        out.wrote.push(path);
      }
      out.outbox = ack(out.outbox, step.ackSeqs);
      done = true;
    }
    if (out.stopped) break;
  }
  return out;
}
