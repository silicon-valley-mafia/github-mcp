import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, wake, WakeLock } from "../src/index.js";

const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";

function kv() {
  const m = new Map();
  return {
    m,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
  };
}
// A fake Durable Object namespace that runs the real WakeLock class with in-memory storage.
function lockNamespace() {
  const store = new Map();
  const obj = new WakeLock({
    storage: {
      async get(k) { return store.get(k); },
      async put(k, v) { store.set(k, v); },
      async delete(k) { store.delete(k); },
    },
  });
  // A real Durable Object handles one request at a time around storage calls (input gates); mimic that.
  let chain = Promise.resolve();
  return {
    store,
    idFromName: (n) => n,
    get: () => ({
      fetch: (url, init) => {
        const p = chain.then(() => obj.fetch(new Request(url, init)));
        chain = p.catch(() => {});
        return p;
      },
    }),
  };
}
function setup() {
  _resetMemory();
  return { MCP_GH_PAT: "pat", RUNNER_KEY, GH_REPO: "example-owner/github-mcp", STATE: kv(), WAKE_LOCK: lockNamespace() };
}
let dispatches = 0;
function mockFetch(status = 204) {
  dispatches = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/dispatches")) dispatches++;
    return new Response(null, { status });
  };
}

test("lock: two Worker instances with stale KV dispatch the runner only once", async () => {
  const env = setup();
  mockFetch();
  assert.equal(await wake(env), "started");
  _resetMemory();                 // a second Worker instance: no in-memory mark
  env.STATE.m.delete("waking");   // and KV still shows no "waking" there
  assert.equal(await wake(env), "already-starting");
  assert.equal(dispatches, 1);
});

test("lock: calls arriving together at different instances -> one dispatch", async () => {
  const env = setup();
  mockFetch();
  const results = await Promise.all([1, 2, 3, 4].map(async () => { _resetMemory(); return wake(env); }));
  assert.equal(results.filter((r) => r === "started").length, 1);
  assert.equal(dispatches, 1);
});

test("lock: released when GitHub refuses the dispatch, so the next call can retry", async () => {
  const env = setup();
  mockFetch(403);
  assert.match(await wake(env), /403/);
  assert.equal(env.WAKE_LOCK.store.has("at"), false);
  mockFetch(204);
  _resetMemory();
  assert.equal(await wake(env), "started");
});

const post = (env, path, body) => worker.fetch(new Request(`https://x.workers.dev${path}`, {
  method: "POST", body: JSON.stringify(body),
  headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY },
}), env, { waitUntil() {} });

// Live 2026-12-01 (runner runs 47 + 48, 35 s apart): registering used to RELEASE the lock, so an instance whose
// cache still said "no runner" dispatched a spare run right after the new one came up.
test("lock: kept (stamped with the runner's time) when the runner registers -> no spare dispatch", async () => {
  const env = setup();
  mockFetch();
  await wake(env);
  const r = await post(env, "/runner/register", { url: TUNNEL, run_id: 1 });
  assert.equal(r.status, 200);
  const runner = JSON.parse(env.STATE.m.get("runner"));
  assert.equal(env.WAKE_LOCK.store.get("at"), runner.at);
  _resetMemory();                     // another instance, cache says nothing / KV not yet visible there
  env.STATE.m.delete("runner");
  assert.equal(await wake(env), "already-starting");
  assert.equal(dispatches, 1);
});

test("lock: the current runner signing off frees it (next sleep -> wake works at once)", async () => {
  const env = setup();
  mockFetch();
  await wake(env);
  await post(env, "/runner/register", { url: TUNNEL, run_id: 7 });
  const r = await post(env, "/runner/unregister", { run_id: 7 });
  assert.equal((await r.json()).unregistered, true);
  assert.equal(env.WAKE_LOCK.store.has("at"), false);
  _resetMemory();
  assert.equal(await wake(env), "started");
  assert.equal(dispatches, 2);
});

test("lock: an OLD run signing off keeps the current runner's mark", async () => {
  const env = setup();
  mockFetch();
  await wake(env);
  await post(env, "/runner/register", { url: TUNNEL, run_id: 8 });
  await post(env, "/runner/unregister", { run_id: 5 });
  assert.equal(env.WAKE_LOCK.store.has("at"), true);
});

test("lock: a dead runner (forgotten after a failed forward) frees it", async () => {
  const env = setup();
  mockFetch();
  await wake(env);
  await post(env, "/runner/register", { url: TUNNEL, run_id: 9 });
  // A tool call: the runner's tunnel is gone (530), health probe fails too -> forgetRunner + wake.
  globalThis.fetch = async (url) => {
    if (String(url).includes("/dispatches")) { dispatches++; return new Response(null, { status: 204 }); }
    return new Response("gone", { status: 530 });
  };
  const call = await worker.fetch(new Request("https://x.workers.dev/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client-key-dddddddddddd" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_me", arguments: {} } }),
  }), { ...env, MCP_KEY: "client-key-dddddddddddd", PROFILES: "off", AUDIT: "off" }, { waitUntil() {} });
  assert.equal(call.status, 200);
  assert.equal(dispatches, 2, "a replacement runner was started at once");
});

test("lock: release with an older 'before' keeps a newer mark", async () => {
  const ns = lockNamespace();
  const stub = ns.get(ns.idFromName("wake"));
  await stub.fetch("https://wake-lock/claim?ms=180000", { method: "POST" });
  const at = ns.store.get("at");
  await stub.fetch(`https://wake-lock/release?before=${at - 1}`, { method: "POST" });
  assert.equal(ns.store.get("at"), at);
  await stub.fetch(`https://wake-lock/release?before=${at}`, { method: "POST" });
  assert.equal(ns.store.has("at"), false);
});

test("health reports whether the lock is configured (true/false only)", async () => {
  const env = setup();
  // Since 0.5.1 the details need a key; anonymous callers get only {ok, name, version, runner}.
  const anon = await (await worker.fetch(new Request("https://x.workers.dev/health"), env, {})).json();
  assert.equal(anon.configured, undefined);
  const j = await (await worker.fetch(new Request("https://x.workers.dev/health", { headers: { "x-runner-key": RUNNER_KEY } }), env, {})).json();
  assert.equal(j.configured.wake_lock, true);
  assert.match(j.version, /^\d+\.\d+\.\d+$/); // any release; not pinned to one version
});
