// Weekly admin-event files, piece 8a (gaOA01 re-review f3885baf..a5bbba84; bridge decision for the smaller version).
//   B3  switching the page off, on, and the timer running out are main's again: delete-only, no extra read of the
//       admin doc, no write, nothing kept in the key's place, no background work that deletes the admin key.
//       Receipts are not kept across switching off in this version.
//   S8  the event files' own requests never follow a redirect; a redirected or unanswered call of an older cron
//       job makes the run's allowance unknown, and then only the event files sit out.
// MAIN below is what the scenarios in parity() give when they are run against main's sources (9db92a5d: admin.js
// blob f692a9ee, auth-guard.js blob fc15a7b0); the same text was run there, in a scratch copy, to get it.
// Sentinels are inert test values, never real secrets.
import fs from "node:fs";
import { evCall } from "../src/auth-guard.js";
import { _resetOAuth } from "../src/oauth.js";
import { _resetRate } from "../src/profiles.js";
import { eventsTick, eventsFlush, cronCalls, CRON_EXTERNAL_MAX, CRON_KEEP_FREE, REPLAY_GAP_MS } from "../src/admin-events-routes.js";
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash } from "node:crypto";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { EVENTS_CFG_KEY, queueEvents, eventsIdle, _resetEventsMemory } from "../src/admin-events-routes.js";
import { AuthGuard } from "../src/auth-guard.js";
import { scrubEvent, outboxAdd, REDACTED } from "../src/admin-events.js";
import { resolveIdentity, inScope } from "../src/admin-events-io.js";
import { inScope as runnerInScope } from "../../runner/extra-tokens.mjs";
import { sealToken } from "../src/extra-tokens.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const PAT = "main-pat-value-that-must-never-leak", EXTRA = "extra-pat-value-0123456789", REPO = "owner1/config";
const ctx = { waitUntil() {} };
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
async function raw(env, path, { method = "POST", body, cookie } = {}) {
  const h = {};
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await r.clone().text();
  let d = null; try { d = JSON.parse(text); } catch {}
  return { s: r.status, d, text };
}
async function setup() {
  _resetMemory(); _resetEventsMemory();
  const STATE = kv();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: PAT, STATE, AUTH_GUARD: guard(STATE), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off" };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  await eventsIdle();
  return { env, cookie: (lg.headers.get("set-cookie") || "").split(";")[0] };
}
// The real AuthGuard class on an in-memory storage: the event queue lives in it (stored value "ev").
function guard(STATE) {
  const storage = new Map();
  let chain = Promise.resolve();
  const state = { storage: { get: async (k) => storage.get(k), put: async (k, v) => { storage.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => { storage.delete(k); }, list: async () => storage }, blockConcurrencyWhile: (fn) => (chain = chain.then(fn, fn)) };
  const obj = new AuthGuard(state, { STATE });
  return { storage, idFromName: () => "auth", get: () => ({ fetch: (u, init) => obj.fetch(new Request(u, init)) }) };
}
const QA = (env) => JSON.stringify(env.AUTH_GUARD.storage.get("ev") || { items: [] }); // everything the queue stores
const Q = (env) => JSON.stringify({ items: ((env.AUTH_GUARD.storage.get("ev") || {}).items || []).map((e) => ({ id: e.id, at: e.at, text: e.text, seq: e.seq })) }); // the waiting events
const blobSha = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex"); // the sha GitHub lists for these bytes
const outboxOf = (env) => JSON.parse(Q(env));
const save = (env, cookie, identity = "main") => raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: REPO, branch: "main", identity }, cookie });
const flush = (env, cookie) => raw(env, "/admin/api/events", { body: { action: "flush" }, cookie });
const timer = async (env, cookie, minutes) => { await raw(env, "/admin/api/timer", { body: { minutes }, cookie }); await eventsIdle(); };

// One repo, one branch, the contents API + App sign-in (installation 77 on the account "Owner1").
function github() {
  const g = { files: new Map(), calls: [], auth: [], bodies: [], n: 0 };
  const res = (code, obj) => new Response(obj === null ? null : JSON.stringify(obj), { status: code, headers: { "content-type": "application/json" } });
  g.fetch = async (u, init = {}) => {
    const url = new URL(String(u));
    const method = init.method || "GET";
    const hdr = new Headers(init.headers || {});
    if (url.hostname !== "api.github.com") return res(404, {});
    g.calls.push(`${method} ${url.pathname}`);
    g.auth.push(hdr.get("authorization") || "");
    const p = decodeURIComponent(url.pathname);
    if (p === `/repos/${REPO}/installation`) return res(200, { id: 77, account: { login: "Owner1" } });
    if (p === "/app/installations/77/access_tokens" && method === "POST") { g.bodies.push(JSON.parse(init.body)); return res(201, { token: `ghs_installationtoken${g.bodies.length}x0123456789abcdef`, expires_at: new Date(Date.now() + 3600000).toISOString() }); }
    if (p === `/repos/${REPO}/branches/main`) return res(200, { name: "main" });
    if (p === `/repos/${REPO}`) return res(200, { full_name: REPO, private:true });
    const pre = `/repos/${REPO}/contents/`;
    if (!p.startsWith(pre)) return res(404, { message: "Not Found" });
    const path = p.slice(pre.length);
    if (method === "PUT") {
      const b = JSON.parse(init.body);
      const old = g.files.get(path);
      if ((old && b.sha !== blobSha(old.text)) || (!old && b.sha)) return res(409, { message: "sha does not match" });
      g.files.set(path, { text: Buffer.from(b.content, "base64").toString("utf8"), sha: `sha${++g.n}` });
      return res(old ? 200 : 201, { content: { path } });
    }
    const f = g.files.get(path);
    if (f) return /raw/.test(hdr.get("accept") || "") ? new Response(f.text, { status: 200 }) : res(200, { type: "file", path, sha: blobSha(f.text) });
    const kids = new Map();
    for (const [fp, v] of g.files) if (fp.startsWith(path + "/")) {
      const rest = fp.slice(path.length + 1), name = rest.split("/")[0];
      kids.set(name, rest.includes("/") ? { type: "dir", name, path: `${path}/${name}` } : { type: "file", name, path: fp, sha: blobSha(v.text), size: v.text.length });
    }
    return kids.size ? res(200, [...kids.values()]) : res(404, { message: "Not Found" });
  };
  g.mints = () => g.calls.filter((c) => /access_tokens/.test(c)).length;
  return g;
}
const realFetch = globalThis.fetch;
test.beforeEach(() => { globalThis.fetch = async u => String(u)===`https://api.github.com/repos/${REPO}` ? Response.json({private:true}) : new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
// the token page as stored: [{ name, secret, app?, scope?, approved?, use?, added_at? }]
const page = async (list, version = 1) => JSON.stringify({ version, tokens: await Promise.all(list.map(async (t) => ({ name: t.name, ...(t.app ? { kind: "app", app_id: t.app } : {}), ...(await sealToken(RUNNER_KEY, t.secret)),
  ...(t.scope ? { scope: t.scope } : {}), ...(t.approved ? { approved: t.approved } : {}), ...(t.use ? { use: t.use } : {}), added_at: t.added_at || "2026-12-01T00:00:00Z" }))) });

// ---------------------------------------------------------------- B1


const queue = (env) => env.AUTH_GUARD.storage.get("ev") || { items: [] };
const puts = (g) => g.calls.filter((c) => c.startsWith("PUT "));

// ---- the scenarios (the same text is run against main's sources to get MAIN below) ----
async function parity(M) {
  const { worker } = M;
  function guard(STATE) {
    const storage = new Map();
    let chain = Promise.resolve();
    const state = { storage: { get: async (k) => storage.get(k), put: async (k, v) => { storage.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => { storage.delete(k); }, list: async () => storage }, blockConcurrencyWhile: (fn) => (chain = chain.then(fn, fn)) };
    const obj = new M.AuthGuard(state, { STATE });
    return { storage, idFromName: (n) => n, get: () => ({ fetch: (u, init) => obj.fetch(new Request(u, init)) }) };
  }
  const post = (env, path, body, headers = {}) => worker.fetch(new Request("https://x.workers.dev" + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), env, ctx);
  const control = (env, body) => post(env, "/admin/control", body, { "x-runner-key": RUNNER_KEY });
  const hash = () => M.sha256hex(SALT + PASSCODE);
  const answer = async (r) => ({ status: r.status, body: await r.clone().json().catch(() => null) });
  async function setup() {
    M.reset();
    const STATE = kv();
    const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat-inert", STATE, AUTH_GUARD: guard(STATE), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off" };
    await control(env, { action: "enable", pass_hash: await hash(), salt: SALT });
    const lg = await post(env, "/admin/login", { passcode: PASSCODE, password: MASTER }, { "x-admin": "1" });
    const cookie = (lg.headers.get("set-cookie") || "").split(";")[0];
    await post(env, "/admin/api/timer", { minutes: 30 }, { "x-admin": "1", cookie }); // an ordinary save: the page has a session, a timer and log lines
    await M.idle();
    return { env, cookie };
  }
  // every KV operation and every call to the lock object, in order. Calls to the event queue ("ev") are a branch-only,
  // background thing in another object instance: they are listed apart (`queue`), not in `ops`.
  function watch(env) {
    const ops = [], queue = [], S = env.STATE;
    for (const op of ["get", "put", "delete"]) { const f = S[op]; S[op] = async (k, ...a) => { ops.push(`kv ${op} ${k}`); return f.call(S, k, ...a); }; }
    const real = env.AUTH_GUARD.get;
    env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: (u, init) => { const b = JSON.parse(init.body); if (b.op === "ev") queue.push(b.args.op); else ops.push(`o ${b.op}${b.name ? " " + b.name : ""}`); return s.fetch(u, init); } }; };
    return { ops, queue };
  }
  // every way of reading the admin doc - the KV key and the lock object's copy of it - fails or does not come back
  function adminRead(env, how) {
    const st = { tried: 0, release: null };
    const hold = new Promise((r) => { st.release = r; });
    const act = async () => { st.tried += 1; if (how === "fail") throw new Error("read failed"); await hold; };
    const get = env.STATE.get;
    env.STATE.get = async (k, t) => { if (k === "admin") await act(); return get(k, t); };
    const real = env.AUTH_GUARD.get;
    env.AUTH_GUARD.get = (id) => { const o = real(id); return { fetch: async (u, init) => { const b = JSON.parse(init.body); if (b.op === "doc_get" && b.name === "admin") await act(); return o.fetch(u, init); } }; };
    return st;
  }
  const locked = (ops) => { const a = ops.indexOf("o lock state"), b = ops.indexOf("o unlock state", a); return a >= 0 && b > a ? ops.slice(a + 1, b).filter((x) => x.startsWith("kv ")) : null; };
  const keys = (env) => [...env.STATE.m.keys()].filter((k) => k.startsWith("admin")).sort();
  const within = (p, ms) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);
  const out = {};
  globalThis.fetch = async () => new Response(null, { status: 204 });

  // 1. DISABLE while reading the admin doc fails
  { const { env } = await setup();
    const w = watch(env);
    const rd = adminRead(env, "fail");
    const r = await answer(await control(env, { action: "disable" }).catch((e) => new Response(JSON.stringify({ threw: String(e && e.message) }), { status: 599 })));
    await M.idle();
    out.disable_read_fails = { ...r, admin_reads: rd.tried, under_lock: locked(w.ops), ops: w.ops, keys: keys(env) }; }

  // 2. DISABLE while KV refuses every write (daily write allowance used up) but still deletes
  { const { env } = await setup();
    const w = watch(env);
    env.STATE.put = async (k) => { w.ops.push(`kv put-refused ${k}`); throw new Error("KV PUT failed: 429 Too Many Requests"); };
    const r = await answer(await control(env, { action: "disable" }).catch((e) => new Response(JSON.stringify({ threw: String(e && e.message) }), { status: 599 })));
    await M.idle();
    out.disable_writes_refused = { ...r, under_lock: locked(w.ops), ops: w.ops, keys: keys(env) }; }

  // 3. the timer ran out, seen by a save, while KV refuses every write
  { const { env, cookie } = await setup();
    const doc = JSON.parse(env.STATE.m.get("admin")); doc.expires_at = new Date(Date.now() - 1000).toISOString();
    env.STATE.m.set("admin", JSON.stringify(doc));
    await env.AUTH_GUARD.get("auth").fetch("https://auth-guard/", { method: "POST", body: JSON.stringify({ op: "doc_put", name: "admin", text: JSON.stringify(doc) }) });
    const w = watch(env);
    env.STATE.put = async (k) => { w.ops.push(`kv put-refused ${k}`); throw new Error("KV PUT failed: 429 Too Many Requests"); };
    const r = await answer(await post(env, "/admin/api/timer", { minutes: 5 }, { "x-admin": "1", cookie }).catch((e) => new Response(JSON.stringify({ threw: String(e && e.message) }), { status: 599 })));
    await M.idle();
    out.expiry_writes_refused = { ...r, under_lock: locked(w.ops), keys: keys(env) }; }

  // 4. an OAuth code exchange while a read of the admin doc does not come back; DISABLE at the same time
  { M.resetOAuth();
    const { env } = await setup();
    const HOST = "https://github-mcp.example.workers.dev", CB = "https://claude.ai/api/mcp/auth_callback";
    env.OAUTH = "on"; env.TOOL_LISTING = "full"; env.WAKE_WAIT_MS = "0"; env.WAKE_POLL_MS = "1";
    env.STATE.m.set("tools", JSON.stringify({ tools: [{ name: "get_file_contents", inputSchema: {} }] }));
    const call = (path, init = {}) => worker.fetch(new Request(`${HOST}${path}`, init), env, ctx);
    const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
    const VERIFIER = "verifier-" + "x".repeat(50);
    const challenge = Buffer.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)))).toString("base64url");
    const reg = await (await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CB] }) })).json();
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", state: "st-123", resource: `${HOST}/mcp`, scope: "mcp" });
    const html = await (await call(`/oauth/authorize?${q}`)).text();
    const ap = await call("/oauth/authorize", form({ req: /name="req" value="([^"]+)"/.exec(html)[1], password: MASTER, decision: "approve" }));
    const code = new URL(ap.headers.get("location")).searchParams.get("code");
    await M.idle();
    const w = watch(env);
    const rd = adminRead(env, "hang");
    const d = control(env, { action: "disable" });
    const disableDone = await within(d, 1500);
    const x = call("/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: reg.client_id, code_verifier: VERIFIER }));
    const exchangeDone = await within(x, 1500);
    const stuck = rd.tried;
    rd.release();
    const dr = await answer(await d), xr = await x;
    const xb = await xr.clone().json().catch(() => ({}));
    await M.idle();
    out.oauth_while_admin_read_hangs = { disable_finished_meanwhile: disableDone, exchange_finished_meanwhile: exchangeDone, admin_reads_waiting: stuck, disable: dr,
      profile_retirements: w.ops.filter(o=>o==='o profile_retire').length,
      exchange: { status: xr.status, fields: Object.keys(xb).sort(), token: typeof xb.access_token },
      kv_writes: w.ops.filter((o) => /^kv (put|delete) /.test(o)).map((o) => o.replace(/(oauth_grant:|oauth_code:|oauth:|conn:)[A-Za-z0-9_-]+/g, "$1*")), lock_calls: w.ops.filter((o) => o.startsWith("o ")).length }; }

  // 5. ENABLE after DISABLE
  { const { env } = await setup();
    await control(env, { action: "disable" });
    await M.idle();
    const afterDisable = keys(env);
    const w = watch(env);
    const r = await answer(await control(env, { action: "enable", pass_hash: await hash(), salt: SALT }));
    await M.idle();
    const doc = JSON.parse(env.STATE.m.get("admin"));
    out.enable_after_disable = { ...r, keys_after_disable: afterDisable, under_lock: locked(w.ops), ops: w.ops.slice(), keys: keys(env),
      doc_fields: Object.keys(doc).filter((k) => k !== "pending" && k !== "pending_dropped").sort(), enabled: doc.enabled, expires_at: doc.expires_at, mode: doc.mode, sessions: doc.sessions,
      log: doc.log.map((e) => e.what) };
    // and the page works again: sign in
    const lg = await post(env, "/admin/login", { passcode: PASSCODE, password: MASTER }, { "x-admin": "1" });
    out.enable_after_disable.login = lg.status; }
  // 6. - 11. the timer ran out and the cron / an ordinary GET of the page / the GET of the event files' route
  // notices it, while the KV delete of the admin doc - or the put of the clean-up mark after it - does not come
  // back; an authorized OAuth code exchange at the same time
  for (const how of ["cron", "get", "get_events"]) for (const pause of ["delete", "mark"]) {
    M.resetOAuth();
    const { env, cookie } = await setup();
    const HOST = "https://github-mcp.example.workers.dev", CB = "https://claude.ai/api/mcp/auth_callback";
    env.OAUTH = "on"; env.TOOL_LISTING = "full"; env.WAKE_WAIT_MS = "0"; env.WAKE_POLL_MS = "1";
    env.STATE.m.set("tools", JSON.stringify({ tools: [{ name: "get_file_contents", inputSchema: {} }] }));
    const call = (path, init = {}) => worker.fetch(new Request(`${HOST}${path}`, init), env, ctx);
    const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
    const VERIFIER = "verifier-" + "x".repeat(50);
    const challenge = Buffer.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)))).toString("base64url");
    const reg = await (await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CB] }) })).json();
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", state: "st-123", resource: `${HOST}/mcp`, scope: "mcp" });
    const html = await (await call(`/oauth/authorize?${q}`)).text();
    const ap = await call("/oauth/authorize", form({ req: /name="req" value="([^"]+)"/.exec(html)[1], password: MASTER, decision: "approve" }));
    const code = new URL(ap.headers.get("location")).searchParams.get("code");
    await M.idle();
    // the page's timer ran out long ago: KV has the doc, the lock object keeps no copy of it any more (cron) or
    // still has this same doc (get)
    const doc = JSON.parse(env.STATE.m.get("admin")); doc.expires_at = new Date(Date.now() - 1000).toISOString();
    env.STATE.m.set("admin", JSON.stringify(doc));
    if (how === "cron") env.AUTH_GUARD.storage.delete("doc:admin");
    else await env.AUTH_GUARD.get("auth").fetch("https://auth-guard/", { method: "POST", body: JSON.stringify({ op: "doc_put", name: "admin", text: JSON.stringify(doc) }) });
    const w = watch(env);
    let release, waiting = 0;
    const hold = new Promise((r) => { release = r; });
    const del = env.STATE.delete;
    const put = env.STATE.put;
    if (pause === "delete") env.STATE.delete = async (k) => { if (k === "admin") { waiting += 1; await hold; } return del(k); };
    else env.STATE.put = async (k, ...a) => { if (k === "admin_cleanup") { waiting += 1; await hold; } return put(k, ...a); };
    const bg = [];
    const t = how === "cron"
      ? Promise.resolve(worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, env, { waitUntil: (p) => { bg.push(Promise.resolve(p).catch(() => {})); } })).then(() => Promise.all(bg)).then(() => ({ status: 0 }))
      : worker.fetch(new Request("https://x.workers.dev/admin" + (how === "get" ? "" : "/api/events"), { headers: { cookie } }), env, ctx).catch(() => ({ status: 599 }));
    const reached = await within((async () => { while (!waiting) await new Promise((r) => setTimeout(r, 5)); })(), 1500);
    const goneAtPause = !env.STATE.m.has("admin");
    const x = call("/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: reg.client_id, code_verifier: VERIFIER }));
    const exchangeDone = await within(x, 1500);
    const expiryDone = await within(t, 50);
    release();
    const tr = await t, xr = await x;
    const xb = await xr.clone().json().catch(() => ({}));
    await M.idle();
    out["oauth_while_expiry_" + pause + "_hangs_" + how] = { pause_reached: reached, paused_calls: waiting, admin_gone_at_pause: goneAtPause, exchange_finished_meanwhile: exchangeDone, expiry_finished_meanwhile: expiryDone,
      trigger: tr.status, exchange: { status: xr.status, fields: Object.keys(xb).sort(), token: typeof xb.access_token },
      kv_writes: w.ops.filter((o) => /^kv (put|delete) /.test(o)).map((o) => o.replace(/(oauth_grant:|oauth_code:|oauth:|conn:)[A-Za-z0-9_-]+/g, "$1*")).sort(),
      keys: keys(env) };
  }
  return out;
}

const MAIN = {
 "disable_read_fails": {
  "status": 200,
  "body": {
   "ok": true,
   "enabled": false
  },
  "admin_reads": 0,
  "under_lock": [
   "kv delete admin",
   "kv delete admin_fail",
   "kv delete admin_cleanup"
  ],
  "ops": [
   "o lock state",
   "kv delete admin",
   "o doc_put admin",
   "kv delete admin_fail",
   "kv delete admin_cleanup",
   "o unlock state"
  ],
  "keys": []
 },
 "disable_writes_refused": {
  "status": 200,
  "body": {
   "ok": true,
   "enabled": false
  },
  "under_lock": [
   "kv delete admin",
   "kv delete admin_fail",
   "kv delete admin_cleanup"
  ],
  "ops": [
   "o lock state",
   "kv delete admin",
   "o doc_put admin",
   "kv delete admin_fail",
   "kv delete admin_cleanup",
   "o unlock state"
  ],
  "keys": []
 },
 "expiry_writes_refused": {
  "status": 500,
  "body": {
   "error": "internal error"
  },
  "under_lock": [
   "kv delete admin",
   "kv put-refused admin_cleanup"
  ],
  "keys": []
 },
 "oauth_while_admin_read_hangs": {
  "disable_finished_meanwhile": true,
  "exchange_finished_meanwhile": true,
  "admin_reads_waiting": 0,
  "disable": {
   "status": 200,
   "body": {
    "ok": true,
    "enabled": false
   }
  },
  "exchange": {
   "status": 200,
   "fields": [
    "access_token",
    "expires_in",
    "refresh_token",
    "scope",
    "token_type"
   ],
   "token": "string"
  },
  "kv_writes": [
   "kv delete admin",
   "kv delete admin_fail",
   "kv delete admin_cleanup",
   "kv put profiles",
   "kv put oauth_grant:*"
  ],
  "lock_calls": 8
 },
 "enable_after_disable": {
  "status": 200,
  "body": {
   "ok": true,
   "enabled": true,
   "mode": "both",
   "master_password_set": true
  },
  "keys_after_disable": [],
  "under_lock": [
   "kv delete admin_cleanup",
   "kv put admin",
   "kv delete admin_fail"
  ],
  "ops": [
   "o lock state",
   "o doc_get admin",
   "kv delete admin_cleanup",
   "kv put admin",
   "o doc_put admin",
   "kv delete admin_fail",
   "o unlock state"
  ],
  "keys": [
   "admin"
  ],
  "doc_fields": [
   "enabled",
   "enabled_at",
   "expires_at",
   "log",
   "mode",
   "pass_hash",
   "salt",
   "sessions"
  ],
  "enabled": true,
  "expires_at": null,
  "mode": null,
  "sessions": [],
  "log": [
   "enabled by workflow (new passcode; earlier sessions ended; login mode: both)"
  ],
  "login": 200
 },
 "oauth_while_expiry_delete_hangs_cron": {
  "pause_reached": true,
  "paused_calls": 1,
  "admin_gone_at_pause": false,
  "exchange_finished_meanwhile": true,
  "expiry_finished_meanwhile": false,
  "trigger": 0,
  "exchange": {
   "status": 200,
   "fields": [
    "access_token",
    "expires_in",
    "refresh_token",
    "scope",
    "token_type"
   ],
   "token": "string"
  },
  "kv_writes": [
   "kv delete admin",
   "kv delete admin_cleanup",
   "kv put admin_cleanup",
   "kv put housekeeping_backstop",
   "kv put oauth_grant:*",
   "kv put oauth_sweep_at",
   "kv put profiles",
   "kv put rerun_dropped",
   "kv put schedule_backstop:platform-e2e.yml",
   "kv put schedule_backstop:token-expiry.yml"
  ],
  "keys": []
 },
 "oauth_while_expiry_mark_hangs_cron": {
  "pause_reached": true,
  "paused_calls": 1,
  "admin_gone_at_pause": true,
  "exchange_finished_meanwhile": true,
  "expiry_finished_meanwhile": false,
  "trigger": 0,
  "exchange": {
   "status": 200,
   "fields": [
    "access_token",
    "expires_in",
    "refresh_token",
    "scope",
    "token_type"
   ],
   "token": "string"
  },
  "kv_writes": [
   "kv delete admin",
   "kv delete admin_cleanup",
   "kv put admin_cleanup",
   "kv put housekeeping_backstop",
   "kv put oauth_grant:*",
   "kv put oauth_sweep_at",
   "kv put profiles",
   "kv put rerun_dropped",
   "kv put schedule_backstop:platform-e2e.yml",
   "kv put schedule_backstop:token-expiry.yml"
  ],
  "keys": []
 },
 "oauth_while_expiry_delete_hangs_get": {
  "pause_reached": true,
  "paused_calls": 1,
  "admin_gone_at_pause": false,
  "exchange_finished_meanwhile": true,
  "expiry_finished_meanwhile": false,
  "trigger": 404,
  "exchange": {
   "status": 200,
   "fields": [
    "access_token",
    "expires_in",
    "refresh_token",
    "scope",
    "token_type"
   ],
   "token": "string"
  },
  "kv_writes": [
   "kv delete admin",
   "kv delete admin_cleanup",
   "kv put admin_cleanup",
   "kv put oauth_grant:*",
   "kv put profiles"
  ],
  "keys": []
 },
 "oauth_while_expiry_mark_hangs_get": {
  "pause_reached": true,
  "paused_calls": 1,
  "admin_gone_at_pause": true,
  "exchange_finished_meanwhile": true,
  "expiry_finished_meanwhile": false,
  "trigger": 404,
  "exchange": {
   "status": 200,
   "fields": [
    "access_token",
    "expires_in",
    "refresh_token",
    "scope",
    "token_type"
   ],
   "token": "string"
  },
  "kv_writes": [
   "kv delete admin",
   "kv delete admin_cleanup",
   "kv put admin_cleanup",
   "kv put oauth_grant:*",
   "kv put profiles"
  ],
  "keys": []
 },
 "oauth_while_expiry_delete_hangs_get_events": {
  "pause_reached": true,
  "paused_calls": 1,
  "admin_gone_at_pause": false,
  "exchange_finished_meanwhile": true,
  "expiry_finished_meanwhile": false,
  "trigger": 404,
  "exchange": {
   "status": 200,
   "fields": [
    "access_token",
    "expires_in",
    "refresh_token",
    "scope",
    "token_type"
   ],
   "token": "string"
  },
  "kv_writes": [
   "kv delete admin",
   "kv delete admin_cleanup",
   "kv put admin_cleanup",
   "kv put oauth_grant:*",
   "kv put profiles"
  ],
  "keys": []
 },
 "oauth_while_expiry_mark_hangs_get_events": {
  "pause_reached": true,
  "paused_calls": 1,
  "admin_gone_at_pause": true,
  "exchange_finished_meanwhile": true,
  "expiry_finished_meanwhile": false,
  "trigger": 404,
  "exchange": {
   "status": 200,
   "fields": [
    "access_token",
    "expires_in",
    "refresh_token",
    "scope",
    "token_type"
   ],
   "token": "string"
  },
  "kv_writes": [
   "kv delete admin",
   "kv delete admin_cleanup",
   "kv put admin_cleanup",
   "kv put oauth_grant:*",
   "kv put profiles"
  ],
  "keys": []
 }
};

// ---------------------------------------------------------------- B3: the lifecycle is main's

for (const [instant, due] of [
  ["2026-12-20T03:29:00Z", false],
  ["2026-12-20T03:30:00Z", true],
]) test(`B3: DISABLE with a failing read, DISABLE with writes refused, the timer running out with writes refused, an OAuth exchange during a hanging admin read and ENABLE after DISABLE all do what main does (${instant})`, async () => {
  // scheduled() calls housekeepingTick with its default new Date(), not scheduledTime.
  // Pin both Date entry points but leave the real timers driving the lock races alone.
  const RealDate = globalThis.Date, realFetch = globalThis.fetch;
  const now = RealDate.parse(instant);
  let got;
  try {
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    got = await parity({ worker, sha256hex, AuthGuard, reset: () => { _resetMemory(); _resetEventsMemory(); }, resetOAuth: () => { _resetOAuth(); _resetRate(); }, idle: () => eventsIdle() });
  } finally {
    globalThis.Date = RealDate;
    globalThis.fetch = realFetch;
  }
  // Keep the original due snapshot intact. Before 03:30 only the expected
  // housekeeping write differs; never filter it out of the observed operations.
  const expected = structuredClone(MAIN);
  // #588: the exchange saves a profile. Pin exactly one new pre-put
  // retirement in addition to the original eight object calls.
  expected.oauth_while_admin_read_hangs.profile_retirements=1;
  expected.oauth_while_admin_read_hangs.lock_calls++;
  for (const pause of ["delete", "mark"]) {
    const key = `oauth_while_expiry_${pause}_hangs_cron`;
    const writes = expected[key].kv_writes;
    const index = writes.indexOf("kv put housekeeping_backstop");
    assert.notEqual(index, -1, key);
    if (!due) writes.splice(index, 1);
    assert.equal(got[key].kv_writes.filter(op => op === "kv put housekeeping_backstop").length, due ? 1 : 0, key);
  }
  // As before, unrelated per-workflow schedule keys are outside the parity contract.
  const noClock = (v) => Array.isArray(v) ? v.filter((o) => !(typeof o === "string" && o.startsWith("kv put schedule_backstop:"))).map(noClock)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([a, b]) => [a, noClock(b)])) : v;
  for (const k of Object.keys(MAIN)) assert.deepEqual(noClock(got[k]), noClock(expected[k]), k);
  assert.deepEqual(Object.keys(got), Object.keys(MAIN));
  // the points the review named, spelled out
  assert.equal(got.disable_read_fails.status, 200); assert.equal(got.disable_read_fails.admin_reads, 0, "DISABLE does not read the admin doc at all");
  assert.equal(got.disable_writes_refused.status, 200, "the page can be switched off when KV takes no more writes");
  assert.deepEqual(got.disable_writes_refused.keys, []);
  assert.equal(got.disable_writes_refused.ops.some((o) => o.startsWith("kv put")), false, "it does not even try a write");
  assert.equal(got.oauth_while_admin_read_hangs.exchange_finished_meanwhile, true, "a sign-in does not wait behind DISABLE");
  assert.equal(got.oauth_while_admin_read_hangs.admin_reads_waiting, 0);
  assert.deepEqual(got.enable_after_disable.keys_after_disable, [], "nothing is left in KV after DISABLE");
  // piece 8d: the timer ran out; the cron, an ordinary GET of the page or the GET of the event files' route notices
  // it; the KV delete of the page - or the put of the clean-up mark - hangs
  for (const how of ["cron", "get", "get_events"]) for (const pause of ["delete", "mark"]) { const x = got["oauth_while_expiry_" + pause + "_hangs_" + how], l = how + " / " + pause;
    assert.equal(x.pause_reached, true, l); assert.equal(x.paused_calls, 1, l);
    assert.equal(x.admin_gone_at_pause, pause === "mark", l + ": delete first, then the mark - main's order");
    assert.equal(x.exchange_finished_meanwhile, true, l + ": the OAuth code exchange does not wait for the page's expiry (as on main)");
    assert.equal(x.expiry_finished_meanwhile, false, l);
    assert.equal(x.exchange.status, 200, l); assert.deepEqual(x.keys, [], l); }
});

// ---------------------------------------------------------------- S8: redirects

test("S8: the cron's counting fetch hands back the very same answer or error; one redirected answer or one call without an answer makes what is left UNKNOWN", async () => {
  const plain = new Response("{}"), moved = new Response("{}");
  Object.defineProperty(moved, "redirected", { value: true });
  const boom = new Error("network down");
  const stub = async (u) => { if (String(u).includes("/gone")) throw boom; return String(u).includes("/moved") ? moved : plain; };
  globalThis.fetch = stub;
  const a = cronCalls();
  assert.equal(await a.fetch("https://api.github.com/a"), plain, "the same object");
  assert.equal(a.known(), true); assert.equal(a.left(), CRON_EXTERNAL_MAX - CRON_KEEP_FREE - 1);
  assert.equal(await a.fetch("https://api.github.com/moved"), moved);
  assert.equal(a.known(), false); assert.equal(a.left(), null, "a redirect was followed somewhere: the platform counted more than one call");
  assert.equal(a.used(), 2);
  await a.fetch("https://api.github.com/a");
  assert.equal(a.left(), null, "and it stays unknown for the rest of the run");
  const b = cronCalls();
  await assert.rejects(() => b.fetch("https://api.github.com/gone"), (e) => e === boom, "the same error reaches the caller");
  assert.equal(b.left(), null, "no answer: it may have been redirected any number of times");
  const c = cronCalls();
  globalThis.fetch = () => { throw boom; };
  assert.throws(() => c.fetch("https://api.github.com/x"), (e) => e === boom, "a fetch that throws at once still throws at once");
  assert.equal(c.left(), null);
  globalThis.fetch = stub;
  const d = cronCalls();
  await d.fetch("https://api.github.com/a");
  assert.equal(d.left(), CRON_EXTERNAL_MAX - CRON_KEEP_FREE - 1, "another run's counter is not touched");
  assert.equal(globalThis.fetch, stub);
});

test("S8: scheduled() - an older job whose call was redirected, or got no answer, makes only the event files sit out that run; the job itself goes on as always", async () => {
  const { env, cookie } = await setup();
  const g = github();
  let mode = "ok", dispatches = 0;
  const net = async (u, init = {}) => {
    if (/\/actions\/workflows\/admin-disable\.yml\/dispatches$/.test(String(u))) {
      dispatches += 1;
      if (mode === "throw") throw new Error("connection reset");
      const r = new Response(null, { status: 204 });
      if (mode === "redirect") Object.defineProperty(r, "redirected", { value: true });
      return r;
    }
    return g.fetch(u, init);
  };
  globalThis.fetch = net;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const waiting = queue(env).items.length;
  assert.ok(waiting > 0);
  const filesCalls = () => g.calls.filter((c) => c.includes("/repos/" + REPO + "/")).length;
  const sched = async () => { const jobs = []; await worker.scheduled({}, env, { waitUntil: (p) => jobs.push(p) }); const done = await Promise.allSettled(jobs); assert.ok(done.every((d) => d.status === "fulfilled")); assert.equal(globalThis.fetch, net); };
  const mark = () => env.STATE.m.set("admin_cleanup", JSON.stringify({ at: "2026-12-16T00:00:00Z", tries: 0 }));
  // (1) the clean-up job's call was redirected on the way (it got its 204 in the end)
  mode = "redirect"; mark();
  await sched();
  assert.equal(dispatches, 1);
  assert.equal(env.STATE.m.has("admin_cleanup"), false, "the older job did its work exactly as always");
  assert.equal(filesCalls(), 0, "the event files made no call");
  assert.equal(queue(env).items.length, waiting); assert.equal(queue(env).claim, null, "nothing claimed, the 10 minutes not used");
  // (2) the clean-up job's call got no answer
  mode = "throw"; mark();
  await sched();
  assert.equal(dispatches, 2);
  assert.equal(JSON.parse(env.STATE.m.get("admin_cleanup")).tries, 1, "the older job noted its failed try, as always");
  assert.equal(filesCalls(), 0);
  assert.equal(queue(env).items.length, waiting);
  // (3) a normal run: the events are written
  mode = "ok";
  await sched();
  assert.equal(dispatches, 3);
  assert.equal(queue(env).items.length, 0);
  assert.ok(puts(g).length >= 1);
});

test("S8: the event files' own requests never follow a redirect - a 3xx is one failed call, nothing is sent to the new address, the events stay queued and the next write works", async () => {
  const { env, cookie } = await setup();
  const g = github();
  const seen = [];
  let redirect = false, elsewhere = 0;
  globalThis.fetch = async (u, init = {}) => {
    const url = new URL(String(u));
    if (url.hostname !== "api.github.com") { elsewhere += 1; return new Response("{}", { status: 200 }); }
    seen.push({ path: url.pathname, method: init.method || "GET", redirect: init.redirect });
    if (redirect && (init.method || "GET") === "GET" && url.pathname.includes("/contents/")) return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/moved" } });
    return g.fetch(u, init);
  };
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const waiting = queue(env).items.length;
  assert.deepEqual(seen.splice(0),[{path:`/repos/${REPO}`,method:'GET',redirect:'manual'}]);
  redirect = true;
  const r = await eventsFlush(env, { by: "page" });
  assert.equal(r.ok, false);
  assert.match(r.errors[0].error, /GitHub answered 302/);
  assert.equal(r.calls, seen.length, "every request is one counted call: " + r.calls);
  assert.equal(elsewhere, 0, "nothing was sent to the address in the Location header");
  assert.equal(puts(g).length, 0);
  assert.equal(queue(env).items.length, waiting, "the events stay queued"); assert.equal(queue(env).claim, null);
  assert.ok(seen.length >= 1);
  for (const s of seen) assert.equal(s.redirect, "manual", s.method + " " + s.path);
  // the page's reads too (week list, one week)
  seen.length = 0;
  const get = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(get.s, 200); assert.match(get.d.weeks_error, /GitHub answered 302/);
  assert.ok(seen.length >= 1); for (const s of seen) assert.equal(s.redirect, "manual");
  assert.equal(elsewhere, 0);
  // next try, no redirect: written
  redirect = false; seen.length = 0;
  const f = await flush(env, cookie);
  assert.equal(f.s, 200, f.text);
  assert.equal(queue(env).items.length, 0);
  for (const s of seen) assert.equal(s.redirect, "manual", s.method + " " + s.path);
  assert.ok(seen.some((s) => s.method === "PUT"));
  // the older cron jobs' requests are left as they were: they say nothing about redirects
  for (const f of ["housekeeping-backstop.js", "schedule-backstop.js", "schedule-watch.js", "rerun-dropped.js"]) assert.equal(/redirect\s*:/.test(fs.readFileSync(new URL("../src/" + f, import.meta.url), "utf8")), false, f);
});

test("comments and docs say what the cron costs while off: one KV read every 15 minutes (96 a day), no KV write", () => {
  const src = fs.readFileSync(new URL("../src/admin-events-routes.js", import.meta.url), "utf8");
  assert.equal(/off \/ waiting \/ empty: 0 reads|cost no\n\/\/ KV read and no write/.test(src), false, "the old '0 reads' claims are gone");
  assert.match(src, /ONE KV read every 15 minutes/);
  assert.match(src, /96 reads a day/);
  assert.equal(REPLAY_GAP_MS, 900000);
});
