import test from "node:test";
import assert from "node:assert/strict";
import { wake, wakePlan, runMeta, _resetMemory } from "../src/index.js";

// #194 (live 2026-12-11 21:44 UTC): the runner's VM died, its job stayed "in progress" for 24 min and held the
// concurrency slot; every wake run queued behind it and replaced the last. wake() now looks at the active runs first.
function kv() {
  const m = new Map();
  return {
    m,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
  };
}
const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const run = (id, status, startedMinAgo, title = "runner: wake role=a slot=default") =>
  ({ id, status, display_title: title, run_started_at: ago(startedMinAgo), created_at: ago(startedMinAgo) });

let calls = [];
function mock(runs, { listStatus = 200, cancelStatus = 202 } = {}) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : undefined });
    if (u.includes("/runs?")) return listStatus === 200 ? Response.json({ workflow_runs: runs }) : new Response("x", { status: listStatus });
    if (u.endsWith("/force-cancel")) return new Response(null, { status: cancelStatus });
    if (u.includes("/dispatches")) return new Response(null, { status: 204 });
    return new Response("unexpected", { status: 500 });
  };
}
const env = (extra = {}) => ({ MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), ...extra });
const dispatches = () => calls.filter((c) => c.url.includes("/dispatches"));
const cancels = () => calls.filter((c) => c.url.endsWith("/force-cancel")).map((c) => c.url.match(/runs\/(\d+)\//)[1]);

test("runMeta: run-name gives role and slot; old runs without it = role a, default slot", () => {
  assert.deepEqual(runMeta({ display_title: "runner: wake role=b slot=h" }), { role: "b", slot: "h" });
  assert.deepEqual(runMeta({ display_title: "runner: handover role=a slot=default" }), { role: "a", slot: "" });
  assert.deepEqual(runMeta({ display_title: "ops: runner (started by the Worker)" }), { role: "a", slot: "" });
});

test("the incident: a stuck in-progress run (24 min) -> force-cancelled, new run on slot h", async () => {
  _resetMemory();
  mock([run(48853465512, "in_progress", 24)]);
  const e = env();
  assert.equal(await wake(e), "started");
  assert.deepEqual(dispatches().map((d) => d.body.inputs), [{ reason: "wake", slot: "h" }]);
  assert.deepEqual(cancels(), ["48853465512"]);
  const note = JSON.parse(e.STATE.m.get("last_wake"));
  assert.equal(note.result, "started");
  assert.equal(note.slot, "h");
  assert.deepEqual(note.force_cancelled, [48853465512]);
});

test("a stuck run on slot h -> the new run goes to the default slot", async () => {
  _resetMemory();
  mock([run(7, "in_progress", 30, "runner: handover role=a slot=h")]);
  assert.equal(await wake(env()), "started");
  assert.deepEqual(dispatches().map((d) => d.body.inputs), [{ reason: "wake" }]);
  assert.deepEqual(cancels(), ["7"]);
});

test("stuck runs on BOTH slots -> both force-cancelled, new run on the default slot", async () => {
  _resetMemory();
  mock([run(1, "in_progress", 40), run(2, "in_progress", 20, "runner: handover role=a slot=h")]);
  assert.equal(await wake(env()), "started");
  assert.deepEqual(cancels().sort(), ["1", "2"]);
  assert.deepEqual(dispatches().map((d) => d.body.inputs), [{ reason: "wake" }]);
});

test("(b) a wake run already queued (waiting for a machine) -> no new dispatch, still shows starting", async () => {
  _resetMemory();
  mock([run(5, "queued", 2)]);
  const e = env();
  assert.equal(await wake(e), "already-starting");
  assert.equal(dispatches().length, 0);
  assert.ok(e.STATE.m.has("waking"), "health keeps saying starting, so the queued run continues when it starts");
  assert.match(JSON.parse(e.STATE.m.get("last_wake")).why, /run 5 is queued/);
});

test("a young in-progress run that has not registered yet -> it is starting: no dispatch, no cancel", async () => {
  _resetMemory();
  mock([run(6, "in_progress", 3)]);
  assert.equal(await wake(env()), "already-starting");
  assert.equal(dispatches().length, 0);
  assert.equal(cancels().length, 0);
});

test("a young run that already registered and then died is NOT 'starting': cancelled, new run on slot h", async () => {
  _resetMemory();
  mock([run(8, "in_progress", 4)]);
  const e = env();
  await e.STATE.put("last_reg", "8");
  assert.equal(await wake(e), "started");
  assert.deepEqual(cancels(), ["8"]);
  assert.deepEqual(dispatches().map((d) => d.body.inputs), [{ reason: "wake", slot: "h" }]);
});

test("queued behind a stuck run in the same slot -> the stuck one is cancelled and the new run uses the free slot", async () => {
  _resetMemory();
  mock([run(10, "in_progress", 25), run(11, "pending", 3)]);
  assert.equal(await wake(env()), "started");
  assert.deepEqual(cancels(), ["10"]);
  assert.deepEqual(dispatches().map((d) => d.body.inputs), [{ reason: "wake", slot: "h" }]);
});

test("role b only looks at role b runs (a stuck A run does not move B)", async () => {
  _resetMemory();
  mock([run(20, "in_progress", 60)]);
  assert.equal(await wake(env(), "b"), "started");
  assert.equal(cancels().length, 0);
  assert.deepEqual(dispatches().map((d) => d.body.inputs), [{ reason: "wake", role: "b" }]);
});

test("run list unavailable (403 / error) -> dispatch exactly as before", async () => {
  _resetMemory();
  mock([], { listStatus: 403 });
  assert.equal(await wake(env()), "started");
  assert.deepEqual(dispatches().map((d) => d.body.inputs), [{ reason: "wake" }]);
});

test("force-cancel refused (403, token without Actions write) -> still starts on the free slot", async () => {
  _resetMemory();
  mock([run(30, "in_progress", 50)], { cancelStatus: 403 });
  const e = env();
  assert.equal(await wake(e), "started");
  assert.deepEqual(dispatches().map((d) => d.body.inputs), [{ reason: "wake", slot: "h" }]);
  assert.equal(JSON.parse(e.STATE.m.get("last_wake")).force_cancelled, undefined);
});

test("RUNNER_STUCK_MIN=off -> no run list, old behaviour; a number tunes the threshold; junk = default 10", async () => {
  _resetMemory();
  mock([run(40, "in_progress", 50)]);
  assert.equal(await wake(env({ RUNNER_STUCK_MIN: "off" })), "started");
  assert.equal(calls.filter((c) => c.url.includes("/runs?")).length, 0);
  mock([run(41, "in_progress", 5)]);
  const p = await wakePlan(env({ RUNNER_STUCK_MIN: "3" }), "o/github-mcp", "runner.yml", "a", NOW);
  assert.equal(p.slot, "h", "5 min > 3 min threshold: stuck");
  const p2 = await wakePlan(env(), "o/github-mcp", "runner.yml", "a", NOW);
  assert.equal(p2.wait, true, "5 min < 10 min default: still starting");
  const p3 = await wakePlan(env({ RUNNER_STUCK_MIN: "999" }), "o/github-mcp", "runner.yml", "a", NOW);
  assert.equal(p3.wait, true, "out of range = default 10");
});
