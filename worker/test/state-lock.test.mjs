// G9-G12 step 2 (owner yes 2026-12-14): profiles/admin load-change-save runs under one lock in the AuthGuard object,
// and locked reads use the object's fresh copy, so neither interleaving nor stale KV can lose a save.
import test from "node:test";
import { connectionRequest } from "./connection-request.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AuthGuard, Locks, wrapState, withStateLock, DOC_FRESH_MS } from "../src/auth-guard.js";

function setup({ staleKV = false, delay = 3 } = {}) {
  const kv = new Map();
  const first = new Map(); // what a far-away location still sees: the first value ever written
  const sleep = () => new Promise((r) => setTimeout(r, delay));
  const STATE = {
    get: async (k, t) => { await sleep(); const v = staleKV && first.has(k) ? first.get(k) : kv.get(k); return v === undefined ? null : (t === "json" || (t && t.type === "json")) ? JSON.parse(v) : v; },
    put: async (k, v) => { await sleep(); if (!first.has(k)) first.set(k, v); kv.set(k, v); },
    delete: async (k) => { await sleep(); kv.delete(k); },
    list: async () => ({ keys: [], list_complete: true }),
  };
  const storage = new Map();
  let chain = Promise.resolve();
  const state = {
    storage: { get: async (k) => storage.get(k), put: async (k, v) => { storage.set(k, v); }, delete: async (k) => { storage.delete(k); }, list: async () => storage },
    blockConcurrencyWhile: (fn) => (chain = chain.then(fn)),
  };
  const raw = { STATE };
  const dobj = new AuthGuard(state, raw);
  const AUTH_GUARD = { idFromName: () => "auth", get: () => ({ fetch: (u, init) => dobj.fetch(new Request(u, init)) }) };
  return { kv, storage, env: wrapState({ STATE, AUTH_GUARD, SOME_SECRET: "s" }) };
}
// one admin-page style save: load, change one row, save
const addConn = (id) => async (env) => {
  const d = (await env.STATE.get("profiles", "json")) || { connections: {} };
  d.connections[id] = { tier: "full" };
  await env.STATE.put("profiles", JSON.stringify(d));
};

test("Locks: one holder at a time, waiters in order, a holder that never releases loses the lock after ttl, a wait can time out", async () => {
  const L = new Locks();
  const a = await L.acquire("s", 1000, 1000);
  const order = [];
  const pb = L.acquire("s", 1000, 1000).then((r) => { order.push("b"); return r; });
  const pc = L.acquire("s", 1000, 1000).then((r) => { order.push("c"); return r; });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order, [], "nobody gets a held lock");
  assert.equal(L.release("s", "wrong"), false, "only the holder releases");
  L.release("s", a.token);
  const b = await pb;
  assert.ok(b.token && b.token !== a.token);
  L.release("s", b.token);
  const c = await pc;
  assert.deepEqual(order, ["b", "c"]);
  const pd = L.acquire("s", 1000, 1000);
  const d = await Promise.race([pd, new Promise((r) => setTimeout(() => r("waiting"), 20))]);
  assert.equal(d, "waiting");
  // c never releases: ttl hands the lock on
  const L2 = new Locks();
  await L2.acquire("x", 30, 1000);
  const e = await L2.acquire("x", 30, 1000);
  assert.ok(e.token, "expired holder replaced");
  const f = await L2.acquire("x", 1000, 20);
  assert.equal(f.timeout, true, "a wait that is too long gives up");
  L.release("s", c.token); L.release("s", (await pd).token);
  L2.release("x", e.token);
});

test("two saves at once: both rows kept (without the lock the second save overwrote the first)", async () => {
  const s = setup();
  await Promise.all([withStateLock(s.env, addConn("aaaa")), withStateLock(s.env, addConn("bbbb"))]);
  const d = JSON.parse(s.kv.get("profiles"));
  assert.deepEqual(Object.keys(d.connections).sort(), ["aaaa", "bbbb"]);
  const u = setup();
  await Promise.all([addConn("aaaa")(u.env), addConn("bbbb")(u.env)]);
  assert.equal(Object.keys(JSON.parse(u.kv.get("profiles")).connections).length, 1, "control: unlocked saves lose one");
});

test("stale KV (another location) can't undo a save: locked reads use the object's copy; writes outside the lock update it too", async () => {
  const s = setup({ staleKV: true });
  await withStateLock(s.env, addConn("aaaa"));
  await withStateLock(s.env, addConn("bbbb"));
  await withStateLock(s.env, addConn("cccc"));
  assert.deepEqual(Object.keys(JSON.parse(s.kv.get("profiles")).connections).sort(), ["aaaa", "bbbb", "cccc"]);
  // a write outside any lock (e.g. a GET that expires the admin page) reaches the copy as well
  await s.env.STATE.put("admin", JSON.stringify({ enabled: true, n: 1 }));
  await s.env.STATE.put("admin", JSON.stringify({ enabled: true, n: 2 }));
  assert.equal(await withStateLock(s.env, async (e) => (await e.STATE.get("admin", "json")).n), 2);
  await s.env.STATE.delete("admin");
  assert.equal(await withStateLock(s.env, (e) => e.STATE.get("admin", "json")), null, "a delete is seen as gone");
  // unlocked reads stay on KV (no extra object call per MCP request)
  assert.equal((await s.env.STATE.get("admin", "json")).n, 1);
  // other keys and bindings are untouched
  assert.equal(s.env.SOME_SECRET, "s");
  await s.env.STATE.put("other", "x");
  assert.equal(s.storage.has("doc:other"), false);
});

test("the object's copy is used only while KV may still be stale; nested locks don't deadlock; no binding = old behaviour", async () => {
  const s = setup();
  await s.env.STATE.put("profiles", JSON.stringify({ connections: { a: {} } }));
  const d = s.storage.get("doc:profiles");
  d.at -= DOC_FRESH_MS + 1;
  s.kv.set("profiles", JSON.stringify({ connections: { fromKV: {} } }));
  assert.ok(await withStateLock(s.env, async (e) => (await e.STATE.get("profiles", "json")).connections.fromKV), "old copy ignored");
  const r = await withStateLock(s.env, (e) => withStateLock(e, async () => "inner ran"));
  assert.equal(r, "inner ran");
  const plain = { STATE: { get: async () => null } };
  assert.equal(wrapState(plain), plain);
  assert.equal(await withStateLock(plain, async (e) => e === plain), true);
});

test("Phase 0b (gaOA01 R2): an admin repo save stalled on GitHub does not hold the lock an agent sign-in needs", async () => {
  const { default: worker, _resetMemory } = await import("../src/index.js");
  const { sha256hex } = await import("../src/admin.js");
  const s = setup({ delay: 0 });
  _resetMemory();
  const RK = "runner-key-xxxxxxxxxxxxxxxx", PC = "one-time-passcode-123456", SALT = "00112233445566778899aabbccddeeff", PW = "master-password-long-enough";
  const env = Object.assign(Object.create(s.env), { MCP_KEY: "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY: RK, GH_REPO: "o/r", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: PW, AUDIT: "off", PROFILE_SNAPSHOTS: "off" });
  const ctx = { waitUntil() {} };
  const post = (p, body, h = {}) => worker.fetch(new Request("https://x.workers.dev" + p, { method: "POST", headers: { "content-type": "application/json", "x-admin": "1", ...h }, body: JSON.stringify(body) }), env, ctx);
  await post("/admin/control", { action: "enable", pass_hash: await sha256hex(SALT + PC), salt: SALT }, { "x-runner-key": RK });
  const lg = await post("/admin/login", { passcode: PC, password: PW });
  const cookie = (lg.headers.get("set-cookie") || "").split(";")[0];
  let release; const stalled = new Promise((r) => { release = r; });
  let ghCalls = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (u, init = {}) => {
    ghCalls++;
    if (/\/actions\/variables/.test(String(u)) && (init.method || "GET") !== "GET") await stalled; // GitHub is slow
    return new Response(JSON.stringify({ variables: [], total_count: 0 }), { status: /variables\/[A-Z_]+$/.test(String(u)) && (init.method || "GET") === "GET" ? 404 : 200, headers: { "content-type": "application/json" } });
  };
  try {
    const save = post("/admin/api/repos", { name: "AUDIT_LOG_REPO", value: "" }, { cookie });
    await new Promise((r) => setTimeout(r, 30));
    const t0 = Date.now();
    await withStateLock(env, addConn("oauth-signin")); // what a new agent's sign-in does
    const waited = Date.now() - t0;
    release();
    const r = await save;
    assert.ok(waited < 1000, `sign-in waited ${waited} ms for an admin save`);
    assert.ok(r.status === 200 || r.status === 502, "the save itself still finishes: " + r.status);
    assert.ok(JSON.parse(s.kv.get("profiles")).connections["oauth-signin"], "the sign-in's row is saved");
    assert.match(s.kv.get("admin"), /repos: AUDIT_LOG_REPO=default/, "the save's event is still logged (under the lock)");
    assert.ok(ghCalls > 0);
  } finally { globalThis.fetch = real; release(); }
});

test("Phase 0b (gaAA01 S1/S5): which requests may skip the state lock - a closed table", async () => {
  const { adminLockFree } = await import("../src/admin.js");
  const rq = (path, body, h = {}) => { const t = typeof body === "string" ? body : JSON.stringify(body);
    return new Request("https://x" + path, { method: "POST", headers: { "content-type": "application/json", "x-admin": "1", "content-length": String(t.length), ...h }, body: t }); };
  const yes = [["/admin/api/listed", { value: "" }], ["/admin/api/runner-settings", { values: {} }], ["/admin/api/repos", { name: "x", value: "" }], ["/admin/api/wake", {}], ["/admin/api/events", { action: "flush" }],
    ...["run", "graphql", "accounts", "find", "schema", "count"].map((a) => ["/admin/api/fullapp", { action: a }])];
  for (const [p, b] of yes) assert.equal(await adminLockFree(rq(p, b), p), true, p + " " + JSON.stringify(b));
  const no = [["/admin/api/fullapp", { action: "set", on: true }], ["/admin/api/fullapp", { action: "policy" }], ["/admin/api/fullapp", { action: ["run"] }],
    ["/admin/api/fullapp", "not json"], ["/admin/api/fullapp", {}], ["/admin/api/connection", { id: "x" }], ["/admin/api/stop", {}], ["/admin/login", {}], ["/admin/control", {}], ["/admin/api/timer", { minutes: 1 }]];
  for (const [p, b] of no) assert.equal(await adminLockFree(rq(p, b), p), false, p + " " + JSON.stringify(b));
  assert.equal(await adminLockFree(rq("/admin/api/listed", { value: "" }, { "x-admin": "" }), "/admin/api/listed"), false, "no page header -> locked path (which refuses it)");
  assert.equal(await adminLockFree(rq("/admin/api/fullapp", { action: "run" }, { "content-length": "5000000" }), "/admin/api/fullapp"), false, "big body is never peeked");
  const g = new Request("https://x/admin/api/listed", { method: "GET" });
  assert.equal(await adminLockFree(g, "/admin/api/listed"), false);
});

test("Phase 0b (gaAA01 S4): a locked save queues its snapshot start until AFTER the lock is released", async () => {
  const { default: worker, _resetMemory } = await import("../src/index.js");
  const { sha256hex } = await import("../src/admin.js");
  const s = setup({ delay: 0 });
  _resetMemory();
  const RK = "runner-key-xxxxxxxxxxxxxxxx", PC = "one-time-passcode-123456", SALT = "00112233445566778899aabbccddeeff", PW = "master-password-long-enough";
  const env = Object.assign(Object.create(s.env), { MCP_KEY: "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY: RK, GH_REPO: "o/r", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: PW, AUDIT: "off" });
  const ctx = { waitUntil() {} };
  const call = (p, body, h = {}, method = "POST") => worker.fetch(new Request("https://x.workers.dev" + p, { method, headers: { "content-type": "application/json", "x-admin": "1", ...h }, body: method === "GET" ? undefined : JSON.stringify(body) }), env, ctx);
  await call("/admin/control", { action: "enable", pass_hash: await sha256hex(SALT + PC), salt: SALT }, { "x-runner-key": RK });
  const cookie = ((await call("/admin/login", { passcode: PC, password: PW })).headers.get("set-cookie") || "").split(";")[0];
  const st = await (await call("/admin/api/state", null, { cookie }, "GET")).json();
  const row = st.rows[0];
  let release; const stalled = new Promise((r) => { release = r; });
  let dispatchSeen = false;
  const real = globalThis.fetch;
  globalThis.fetch = async (u) => { if (/profiles-snapshot\.yml\/dispatches/.test(String(u))) { dispatchSeen = true; await stalled; return new Response(null, { status: 204 }); } return new Response("{}", { status: 404 }); };
  try {
    const save = call("/admin/api/connection", await connectionRequest(env, { id: row.id, profile: { ...row.profile, tier: "read-only" }, base: row.profile }), { cookie });
    for (let i = 0; i < 100 && !dispatchSeen; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(dispatchSeen, "the snapshot start was reached");
    const t0 = Date.now();
    await withStateLock(env, addConn("oauth-signin")); // a sign-in while the snapshot start hangs on GitHub
    assert.ok(Date.now() - t0 < 1000, "sign-in did not wait for the snapshot start");
    release();
    const r = await save;
    assert.equal(r.status, 200);
    assert.equal((await r.json()).snapshot, "queued");
    assert.equal(JSON.parse(s.kv.get("profiles")).connections[row.id].tier, "read-only", "the save itself is kept");
  } finally { globalThis.fetch = real; release(); }
});

test("wiring: every profile/admin save path takes the lock", () => {
  const src = (f) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  const idx = src("index.js"), adm = src("admin.js"), oa = src("oauth.js");
  assert.match(idx, /const env = wrapState\(await withSettings\(rawEnv\)\)/);
  assert.equal((idx.match(/const env = wrapState\(await withSettings\(rawEnv\)\)/g) || []).length, 2, "fetch and scheduled");
  assert.match(idx, /withStateLock\(env, \(e\) => oauthSweep\(e\)\)/);
  assert.match(adm, /if \(await adminLockFree\(request, path\)\) return withNamedLock\(env, "admin-slow", \(\) => handleAdminLocked\(request, env, path, \{ \.\.\.deps, lockFree: true \}\)\);/);
  assert.match(adm, /res = await withStateLock\(e2, e => \{\s+entered = true;\s+return handleAdminLocked\(request, e, path, deps\);\s+\}\);/);
  assert.match(adm, /if \(entered \|\| !\(error instanceof GuardUnavailable\) \|\| request.method !== 'POST' \|\|\s+!\['\/admin\/logout', '\/admin\/api\/session', '\/admin\/control'\]\.includes\(path\)\) throw error;/);
  assert.match(adm, /e2\.__reduceOnly = true;\s+res = await handleAdminLocked\(request, e2, path, deps\);/);
  assert.ok(adm.includes('const fresh = deps.lockFree || (path === "/admin/api/events" && request.method === "GET");'), "S2 / B6: which requests check the login against the newest admin doc");
  assert.ok(adm.includes("const s = fresh ? (deps.lockFree ? await withStateLock(env, (e) => loadState(e)) : await loadStateFresh(env)) : await loadState(env);"), "S2: fresh login check (the event files' GET: only the read is under the lock, PR #435 piece 8d)");
  // Phase 0b: only these named routes skip the request-wide lock (they wait on GitHub / the runner); their KV writes
  // take it themselves. A new route is locked unless it is added here on purpose.
  assert.match(adm, /const LOCK_FREE_PATHS = new Set\(\["\/admin\/api\/listed", "\/admin\/api\/runner-settings", "\/admin\/api\/repos", "\/admin\/api\/wake", "\/admin\/api\/events"\]\);/);
  assert.match(adm, /const LOCK_FREE_FULLAPP = new Set\(\["run", "graphql", "accounts", "find", "schema", "count"\]\);/);
  for (const [from, to] of [['path === "/admin/api/listed" && request.method === "POST"', 'path === "/admin/api/runner-settings" && request.method === "GET"'],
    ['path === "/admin/api/runner-settings" && request.method === "POST"', 'path === "/admin/api/repos" && request.method === "GET"'],
    ['path === "/admin/api/repos" && request.method === "POST"', 'path === "/admin/api/connection" && request.method === "POST"']]) {
    const body = adm.slice(adm.indexOf(from), adm.indexOf(to));
    assert.ok(body.length > 100, from);
    assert.ok(!/saveState\(env, s2?\)|(?:saveProfiles|policyTxn)\(/.test(body), from + ": no unlocked save of admin / profiles");
  }
  const forget = oa.slice(oa.indexOf("export async function forgetSignIn"), oa.indexOf("async function liveConns"));
  assert.match(forget, /withStateLock\(env,/);
  const code = oa.slice(oa.indexOf("const conn = await keyId(`oauth:${k.g}`)"), oa.indexOf("return issueTokens("));
  assert.match(code, /withStateLock\(env,/);
});

for (const oversized of [false,true]) test(`guarded stop bounds stale KV at 5 s; oversized=${oversized}`,async t=>{
  const {loadProfilesForCall,policyTxn}=await import('../src/profiles.js');
  const s=setup({staleKV:true,delay:0});
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const data={version:1,seeded:true,updated_at:'2025-01-01T00:00:00.000Z',connections:{abc:{enabled:true,tier:'full'}}};
  await s.env.STATE.put('profiles',JSON.stringify(data));
  // Distinct raw binding identities model independent isolate caches.
  const other=wrapState({STATE:{...s.env.__rawState},AUTH_GUARD:s.env.AUTH_GUARD});
  const read=()=>loadProfilesForCall(other,'abc');
  assert.equal((await read()).connections.abc.enabled,true);
  data.connections.abc.enabled=false;data.paused={ids:['abc']};
  if(oversized)data.history={abc:['x'.repeat(1500001)]};
  await policyTxn(s.env,'stop',data);
  assert.equal((await loadProfilesForCall(s.env,'abc')).connections.abc.enabled,false);
  now+=5000;
  if(oversized) {
    await assert.rejects(read(),/synchronization pending/);
    assert.equal(s.storage.get('doc:profiles').required,data.updated_at);
  } else assert.equal((await read()).connections.abc.enabled,false);
});
