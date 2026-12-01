// Live 2026-12-01: cancelling an OLD runner run (replaced by a newer one) made its clean-up call /runner/unregister.
// The Worker kept the newer run's record in KV but wiped its in-memory runner, so the next call answered
// RUNNER_STARTING and dispatched a spare runner while the current one was up.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _getRunner } from "../src/index.js";

const RUNNER_KEY = "runner-key-cccccccccccccccc";
const TUNNEL = "https://calm-river-fox.trycloudflare.com";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const unregister = (env, body) => worker.fetch(new Request("https://x.workers.dev/runner/unregister", {
  method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify(body),
}), env, { waitUntil() {} });

test("an old run signing off does not forget the current runner", async () => {
  _resetMemory();
  const env = { RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv() };
  await env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "39", at: Date.now() }));
  assert.equal((await _getRunner(env)).run_id, "39");          // cached in this instance
  const r = await unregister(env, { run_id: "38" });
  assert.equal((await r.json()).unregistered, false);
  assert.equal((await _getRunner(env)).run_id, "39", "still up in this instance");
  assert.equal(JSON.parse(env.STATE.m.get("runner")).run_id, "39");
  const r2 = await unregister(env, { run_id: "39" });
  assert.equal((await r2.json()).unregistered, true);
  assert.equal(await _getRunner(env), null);
  assert.equal(env.STATE.m.has("runner"), false);
});

test("numeric run ids match string ones", async () => {
  _resetMemory();
  const env = { RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv() };
  await env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "41", at: Date.now() }));
  assert.equal((await (await unregister(env, { run_id: 41 })).json()).unregistered, true);
});
