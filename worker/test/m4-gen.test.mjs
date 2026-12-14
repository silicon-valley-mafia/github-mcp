// TODO 376b M4 (agent review 2026-12-13, fixed 2026-12-14): a runner reported dead must never clear the runner that
// REPLACED it - neither in this instance's cache, nor in KV (no compare-and-delete there), nor in the lock.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _getRunner, _forgetRunner, sameRunner, WakeLock } from "../src/index.js";

const RUNNER_KEY = "runner-key-mmmmmmmmmmmmmmmm";
const T1 = "https://first-old-runner.trycloudflare.com";
const T2 = "https://second-new-runner.trycloudflare.com";

function kv() {
  const m = new Map();
  const s = {
    m, beforeGet: null,
    async get(k, t) {
      const v = m.get(k);
      if (s.beforeGet && k === "runner") { const h = s.beforeGet; s.beforeGet = null; await h(); }
      return v === undefined ? null : (t === "json" ? JSON.parse(v) : v);
    },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
  };
  return s;
}
function lockNamespace() {
  const store = new Map();
  const obj = new WakeLock({ storage: { async get(k) { return store.get(k); }, async put(k, v) { store.set(k, v); }, async delete(k) { store.delete(k); } } });
  let chain = Promise.resolve();
  return { store, idFromName: (n) => n, get: () => ({ fetch: (url, init) => { const p = chain.then(() => obj.fetch(new Request(url, init))); chain = p.catch(() => {}); return p; } }) };
}
const setup = (lock = true) => { _resetMemory(); return { MCP_GH_PAT: "pat", RUNNER_KEY, GH_REPO: "o/r", STATE: kv(), ...(lock ? { WAKE_LOCK: lockNamespace() } : {}) }; };
const register = (env, url, run_id) => worker.fetch(new Request("https://x.workers.dev/runner/register", {
  method: "POST", body: JSON.stringify({ url, run_id }), headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY },
}), env, { waitUntil() {} });
const kvRunner = (env) => { const v = env.STATE.m.get("runner"); return v ? JSON.parse(v) : null; };
globalThis.fetch = async () => new Response(null, { status: 204 });

test("M4: every registration gets its own gen; the lock holds the same record", async () => {
  const env = setup();
  await register(env, T1, 1);
  const a = kvRunner(env);
  await register(env, T1, 2); // same tunnel name, new run
  const b = kvRunner(env);
  assert.match(a.gen, /^[0-9a-f-]{36}$/);
  assert.notEqual(a.gen, b.gen);
  assert.equal(sameRunner(a, b), false, "same url, different registration");
  assert.equal(env.WAKE_LOCK.store.get("reg").gen, b.gen);
});

test("M4: the OLD runner reported dead after a new one registered -> new one kept (cache, KV, lock)", async () => {
  const env = setup();
  await register(env, T1, 1);
  const old = kvRunner(env);
  await register(env, T2, 2);
  const cur = kvRunner(env);
  await _forgetRunner(env, old, "a");
  assert.equal(kvRunner(env).gen, cur.gen, "KV keeps the new runner");
  assert.equal((await _getRunner(env)).gen, cur.gen, "cache keeps the new runner");
  assert.equal(env.WAKE_LOCK.store.get("reg").gen, cur.gen, "lock keeps the new runner");
});

test("M4: a stale KV copy elsewhere is repaired from the lock", async () => {
  const env = setup();
  await register(env, T1, 1);
  const old = kvRunner(env);
  await register(env, T2, 2);
  const cur = kvRunner(env);
  env.STATE.m.set("runner", JSON.stringify(old)); // this edge still sees the old record
  _resetMemory();
  await _forgetRunner(env, old, "a");
  assert.equal(kvRunner(env).gen, cur.gen, "KV put back to the registered runner");
  assert.equal((await _getRunner(env)).gen, cur.gen);
});

test("M4: a runner registering BETWEEN the KV read and the delete is restored", async () => {
  const env = setup();
  await register(env, T1, 1);
  const old = kvRunner(env);
  let fresh = null;
  // forget: lock says "still the old one" -> reads KV (old) ... the new runner registers right here ... -> deletes
  env.STATE.beforeGet = async () => { await register(env, T2, 2); fresh = JSON.parse(env.STATE.m.get("runner")); env.STATE.m.set("runner", JSON.stringify(old)); };
  // ^ the read still returns the old record (KV is not read-your-write across edges); then the new one lands
  const realGet = env.STATE.get;
  env.STATE.get = async (k, t) => { const v = await realGet(k, t); if (k === "runner" && fresh) env.STATE.m.set("runner", JSON.stringify(fresh)); return v; };
  await _forgetRunner(env, old, "a");
  assert.ok(fresh, "the race was staged");
  assert.equal(kvRunner(env) && kvRunner(env).gen, fresh.gen, "the delete wiped it, the lock put it back");
  assert.equal((await _getRunner(env)).gen, fresh.gen);
});

test("M4: the dead runner IS the current one -> forgotten everywhere (as before)", async () => {
  const env = setup();
  await register(env, T1, 1);
  const cur = kvRunner(env);
  await _forgetRunner(env, cur, "a");
  assert.equal(kvRunner(env), null);
  assert.equal(env.WAKE_LOCK.store.has("reg"), false);
  assert.equal(await _getRunner(env, true), null);
});

test("M4: records from before M4 (no gen) and no lock binding keep the old url rule", async () => {
  const env = setup(false);
  const pre = { url: T1, run_id: "1", at: 1 };
  env.STATE.m.set("runner", JSON.stringify(pre));
  await _forgetRunner(env, pre, "a");
  assert.equal(kvRunner(env), null, "same url, no gen -> forgotten");
  await register(env, T2, 2);
  await _forgetRunner(env, pre, "a");
  assert.equal(kvRunner(env).url, T2, "different url -> kept");
  assert.equal(sameRunner({ url: T1 }, { url: T1 }), true);
  assert.equal(sameRunner({ url: T1, gen: "x" }, { url: T1 }), true, "one side without gen -> url rule");
  assert.equal(sameRunner(null, { url: T1 }), false);
});

test("M4: an old run signing off does not drop the lock's record of the new one", async () => {
  const env = setup();
  await register(env, T1, 1);
  await register(env, T2, 2);
  const cur = kvRunner(env);
  await worker.fetch(new Request("https://x.workers.dev/runner/unregister", { method: "POST", body: JSON.stringify({ run_id: 1 }),
    headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY } }), env, { waitUntil() {} });
  assert.equal(env.WAKE_LOCK.store.get("reg").gen, cur.gen);
  await worker.fetch(new Request("https://x.workers.dev/runner/unregister", { method: "POST", body: JSON.stringify({ run_id: 2 }),
    headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY } }), env, { waitUntil() {} });
  assert.equal(env.WAKE_LOCK.store.has("reg"), false, "the current one signing off clears it");
  assert.equal(kvRunner(env), null);
});
