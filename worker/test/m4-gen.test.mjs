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
    beforePut: null, beforeDelete: null,
    async put(k, v) { if (s.beforePut && k === "runner") { const h = s.beforePut; s.beforePut = null; await h(); } m.set(k, v); },
    async delete(k) { if (s.beforeDelete && k === "runner") { const h = s.beforeDelete; s.beforeDelete = null; await h(); } m.delete(k); },
  };
  return s;
}
function lockNamespace() {
  const store = new Map();
  const obj = new WakeLock({ storage: { async get(k) { return store.get(k); }, async put(k, v) { if(typeof k==='object'){for(const [key,value] of Object.entries(k))store.set(key,value);} else store.set(k, v); }, async delete(k) { store.delete(k); } } });
  let chain = Promise.resolve();
  return { store, idFromName: (n) => n, get: () => ({ fetch: (url, init) => { const p = chain.then(() => obj.fetch(new Request(url, init))); chain = p.catch(() => {}); return p; } }) };
}
const setup = (lock = true) => { _resetMemory(); return { MCP_GH_PAT: "pat", RUNNER_KEY, GH_REPO: "o/r", STATE: kv(), ...(lock ? { WAKE_LOCK: lockNamespace() } : {}) }; };
const register = (env, url, run_id) => worker.fetch(new Request("https://x.workers.dev/runner/register", {
  method: "POST", body: JSON.stringify({ url, run_id }), headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY },
}), env, { waitUntil() {} });
const kvRunner = (env) => { const v = env.STATE.m.get("runner"); return v ? JSON.parse(v) : null; };
globalThis.fetch = async () => new Response(null, { status: 204 });

test('registration: lost response retry makes no KV mutations; genuine handover survives late retry',async()=>{
  for(const lock of [true,false]) {
    const env=setup(lock),changes=[];
    for(const op of ['put','delete']) {
      const real=env.STATE[op];env.STATE[op]=async(...args)=>{changes.push([op,args[0]]);return real(...args);};
    }
    const send=async(retry,url=T1)=>{
      const r=await worker.fetch(new Request('https://x.workers.dev/runner/register',{method:'POST',headers:{'content-type':'application/json','x-runner-key':RUNNER_KEY,'x-registration-id':retry},body:JSON.stringify({url,run_id:'7',tools:[{name:'sample'}]})}),env,{waitUntil(){}});
      assert.equal(r.status,200);return r.json();
    };
    await send('first');const first=kvRunner(env);changes.length=0;_resetMemory();
    await send('first');assert.deepEqual(changes,[]);assert.equal(kvRunner(env).gen,first.gen);
    await send('new');const next=kvRunner(env);assert.notEqual(first.gen,next.gen);
    if(lock){changes.length=0;assert.equal((await send('first')).replaced,true);assert.deepEqual(changes,[]);assert.equal(kvRunner(env).gen,next.gen);}
    await send('new',T2);assert.equal(kvRunner(env).url,T2);
    let fail=true;const put=env.STATE.put;
    env.STATE.put=async(k,...args)=>{if(k==='last_reg'&&fail){fail=false;throw Error('fixture');}return put(k,...args);};
    env.STATE.m.delete('last_reg');await send('partial');changes.length=0;await send('partial');assert.deepEqual(changes,[['put','last_reg']]);
  }
});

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

// ---- PR #402 review (connected agent baOC02, 2026-12-14) ----
const unregister = (env, run_id) => worker.fetch(new Request("https://x.workers.dev/runner/unregister", { method: "POST",
  body: JSON.stringify({ run_id }), headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY } }), env, { waitUntil() {} });

test("review: overlapping registrations - the older one's KV write landing last does not win", async () => {
  const env = setup();
  env.STATE.beforePut = () => register(env, T2, 2); // A is in the lock; B registers completely before A's KV write
  const ra = await (await register(env, T1, 1)).json();
  assert.equal(ra.replaced, true, "A is told a newer runner is current");
  assert.equal(kvRunner(env).url, T2, "KV shows B");
  assert.equal((await _getRunner(env)).url, T2, "cache shows B");
  assert.equal(env.WAKE_LOCK.store.get("reg").url, T2);
});

test("review: unregister racing a new registration does not erase it", async () => {
  const env = setup();
  await register(env, T1, 1);
  env.STATE.beforeDelete = () => register(env, T2, 2); // B registers between unregister's lock call and its KV delete
  await unregister(env, 1);
  assert.equal(kvRunner(env) && kvRunner(env).url, T2, "B put back from the lock");
  assert.equal((await _getRunner(env)).url, T2);
});

test("review: a runner that signs off while being restored is not left advertised", async () => {
  const env = setup();
  await register(env, T1, 1);
  const a = kvRunner(env);
  await register(env, T2, 2);
  env.STATE.beforeGet = () => unregister(env, 2); // B signs off during A's clean-up (which restores B)
  await _forgetRunner(env, a, "a");
  assert.equal(kvRunner(env), null, "KV empty");
  assert.equal(await _getRunner(env), null, "cache empty (was B before the fix)");
});

test("review: a pre-M4 record (no gen) never matches a new run on the same url", async () => {
  const env = setup();
  const pre = { url: T1, run_id: "1", at: 1 };
  await register(env, T1, 2);
  const cur = kvRunner(env);
  await _forgetRunner(env, pre, "a");
  assert.equal(kvRunner(env).gen, cur.gen, "kept");
  assert.equal(sameRunner(cur, pre), false);
  assert.equal(sameRunner({ url: T1, run_id: "1" }, { url: T1, run_id: 1 }), true, "same run = same runner");
});

test("review 2: a live runner whose KV record was lost anyway is found through the lock (and KV repaired)", async () => {
  const env = setup();
  await register(env, T1, 1);
  const cur = kvRunner(env);
  env.STATE.m.delete("runner"); // lost by a delete that raced its registration
  _resetMemory();
  assert.equal((await _getRunner(env)).gen, cur.gen);
  assert.equal(kvRunner(env).gen, cur.gen, "KV put back");
  await _forgetRunner(env, cur, "a"); // dead after all -> gone from lock + KV, no endless comeback
  _resetMemory();
  assert.equal(await _getRunner(env), null);
  const noLock = setup(false);
  assert.equal(await _getRunner(noLock), null, "no lock binding: unchanged");
});

test("review 2: an older registration finishing late does not take the cache from a newer one", async () => {
  const env = setup();
  let b = null;
  // B registers completely while A is between its lock check and the end of its handler (tools cache read)
  const realGet = env.STATE.get;
  let armed = false;
  env.STATE.get = async (k, t) => { if (armed && k === "tools") { armed = false; await register(env, T2, 2); b = kvRunner(env); } return realGet(k, t); };
  env.STATE.beforePut = async () => { armed = true; };
  await worker.fetch(new Request("https://x.workers.dev/runner/register", { method: "POST", body: JSON.stringify({ url: T1, run_id: 1, tools: [{ name: "x" }] }),
    headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY } }), env, { waitUntil() {} });
  assert.ok(b, "race staged");
  assert.equal((await _getRunner(env)).gen, b.gen, "cache keeps B");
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
