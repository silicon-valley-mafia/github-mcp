// Live 2026-12-01: a wake-started runner died on a download error before registering; the next client call had to
// wait for the 3-minute wake window. The runner now reports a failed start and the Worker releases the wake marks.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, wake, WakeLock } from "../src/index.js";

const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function lockNamespace() {
  const store = new Map();
  const obj = new WakeLock({ storage: { async get(k) { return store.get(k); }, async put(k, v) { store.set(k, v); }, async delete(k) { store.delete(k); } } });
  let chain = Promise.resolve();
  return { store, idFromName: (n) => n, get: () => ({ fetch: (url, init) => { const p = chain.then(() => obj.fetch(new Request(url, init))); chain = p.catch(() => {}); return p; } }) };
}
const setup = (lock = true) => { _resetMemory(); return { MCP_GH_PAT: "pat", RUNNER_KEY, GH_REPO: "o/r", STATE: kv(), ...(lock ? { WAKE_LOCK: lockNamespace() } : {}) }; };
let dispatches = 0;
const mockFetch = () => { dispatches = 0; globalThis.fetch = async (url) => { if (String(url).includes("/dispatches")) dispatches++; return new Response(null, { status: 204 }); }; };
const report = (env, body, key = RUNNER_KEY) => worker.fetch(new Request("https://x.workers.dev/runner/unregister", {
  method: "POST", headers: { "content-type": "application/json", "x-runner-key": key }, body: JSON.stringify(body),
}), env, { waitUntil() {} });

test("failed start (reported via another instance) lets the next call wake a new runner at once", async () => {
  const env = setup();
  mockFetch();
  assert.equal(await wake(env), "started");
  assert.equal(await wake(env), "already-starting");
  const started = Date.now() + 5;          // the run starts after the dispatch
  await new Promise((r) => setTimeout(r, 10));
  _resetMemory();                          // the report lands on another Worker instance
  const r = await report(env, { run_id: "9", failed_start: true, started_at: started });
  assert.equal((await r.json()).released, true);
  assert.equal(env.STATE.m.has("waking"), false);
  assert.equal(await wake(env), "started");
  assert.equal(dispatches, 2);
});

test("same instance: memory mark only holds 20 s when the lock exists, so the release counts there too", async () => {
  const env = setup();
  mockFetch();
  assert.equal(await wake(env), "started");
  const started = Date.now() + 5;
  await new Promise((r) => setTimeout(r, 10));
  await report(env, { run_id: "9", failed_start: true, started_at: started });
  assert.equal(await wake(env), "started");
  assert.equal(dispatches, 2);
});

test("a NEWER wake (after the failed run started) is kept", async () => {
  const env = setup();
  mockFetch();
  const started = Date.now() - 60000;      // the failed run started a minute before this wake
  assert.equal(await wake(env), "started");
  _resetMemory();
  await report(env, { run_id: "9", failed_start: true, started_at: started });
  assert.equal(env.STATE.m.has("waking"), true);
  assert.equal(await wake(env), "already-starting");
  assert.equal(dispatches, 1);
});

test("failed-start report never removes a registered runner, needs the runner key and a start time", async () => {
  const env = setup();
  await env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now() }));
  assert.equal((await report(env, { run_id: "9", failed_start: true, started_at: Date.now() }, "wrong-key-wrong-key")).status, 401);
  assert.equal((await report(env, { run_id: "9", failed_start: true })).status, 400);
  assert.equal((await report(env, { run_id: "9", failed_start: true, started_at: Date.now() })).status, 200);
  assert.equal(JSON.parse(env.STATE.m.get("runner")).run_id, "7");
});

test("without the lock binding nothing changes for simultaneous calls (one dispatch)", async () => {
  const env = setup(false);
  mockFetch();
  const res = await Promise.all([1, 2, 3].map(() => wake(env)));
  assert.equal(res.filter((x) => x === "started").length, 1);
  assert.equal(dispatches, 1);
});
