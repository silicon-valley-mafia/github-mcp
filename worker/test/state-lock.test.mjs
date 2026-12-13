// G9-G12 step 2 (owner yes 2026-12-14): profiles/admin load-change-save runs under one lock in the AuthGuard object,
// and locked reads use the object's fresh copy, so neither interleaving nor stale KV can lose a save.
import test from "node:test";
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

test("wiring: every profile/admin save path takes the lock", () => {
  const src = (f) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  const idx = src("index.js"), adm = src("admin.js"), oa = src("oauth.js");
  assert.match(idx, /const env = wrapState\(await withSettings\(rawEnv\)\)/);
  assert.equal((idx.match(/const env = wrapState\(await withSettings\(rawEnv\)\)/g) || []).length, 2, "fetch and scheduled");
  assert.match(idx, /withStateLock\(env, \(e\) => oauthSweep\(e\)\)/);
  assert.match(adm, /request\.method !== "GET" && request\.method !== "HEAD"\) return withStateLock\(env, \(e\) => handleAdminLocked\(/);
  const forget = oa.slice(oa.indexOf("export async function forgetSignIn"), oa.indexOf("async function liveConns"));
  assert.match(forget, /withStateLock\(env,/);
  const code = oa.slice(oa.indexOf("const conn = await keyId(`oauth:${k.g}`)"), oa.indexOf("return issueTokens("));
  assert.match(code, /withStateLock\(env,/);
});
