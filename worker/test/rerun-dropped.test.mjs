// Owner idea 2026-12-15: CI jobs GitHub dropped for lack of a runner (macOS arm64 capacity) are re-run from the
// Worker cron, also when nobody is watching. Never a real failure, never a cancelled/replaced run, never an old commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rerunDroppedTick, rerunConfig, newestRuns, RERUN_KEY } from "../src/rerun-dropped.js";

const NOW = new Date("2026-12-15T22:40:00Z");
function kv(init) { const m = new Map(init ? [[RERUN_KEY, JSON.stringify(init)]] : []); return { m, get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => { m.set(k, v); } }; }
const env = (extra = {}) => ({ GH_REPO: "o/r", MCP_GH_PAT: "t", STATE: kv(), ...extra });
const res = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const run = (id, o = {}) => ({ id, workflow_id: 1, name: "dev: test", head_branch: `b${id}`, head_sha: `s${id}`, event: "pull_request",
  status: "completed", conclusion: "failure", run_attempt: 1, pull_requests: [{ number: id }], ...o });
const dropped = { conclusion: "cancelled", steps: [], runner_name: "" };
const ok = { conclusion: "success", steps: [{}], runner_name: "x" };
const realFail = { conclusion: "failure", steps: [{}], runner_name: "x" };

// runs: list; jobs: id -> jobs; heads: branch -> sha (missing = 404); post: status
function fake({ runs, jobs = {}, heads = {}, post = 201, runsStatus = 200 }) {
  return async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST") return res(post);
    let m = u.match(/\/actions\/runs\/(\d+)\/jobs\?/);
    if (m) return res(200, { jobs: jobs[m[1]] || [] });
    if (u.includes("/actions/runs?")) return res(runsStatus, { workflow_runs: runs });
    m = u.match(/\/branches\/([^/?]+)$/);
    if (m) { const b = decodeURIComponent(m[1]); return b in heads ? res(200, { commit: { sha: heads[b] } }) : res(404, { message: "Branch not found" }); }
    return res(500);
  };
}
async function withFetch(handler, fn) {
  const old = globalThis.fetch; const calls = [];
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(url, init); };
  try { return await fn(calls); } finally { globalThis.fetch = old; }
}
const posts = (calls) => calls.filter((c) => c.init.method === "POST").map((c) => c.url.replace("https://api.github.com/repos/", ""));

test("config: defaults, off switch, repos from RERUN_DROPPED_REPOS or GH_REPO, bad numbers fall back", () => {
  assert.deepEqual(rerunConfig({ GH_REPO: "o/r" }), { on: true, repos: ["o/r"], max: 3, minutes: 10, hours: 12 });
  assert.equal(rerunConfig({ GH_REPO: "o/r", RERUN_DROPPED: "OFF" }).on, false);
  assert.deepEqual(rerunConfig({ GH_REPO: "o/r", RERUN_DROPPED_REPOS: "a/b, c/d bad a/b" }).repos, ["a/b", "c/d"]);
  const c = rerunConfig({ GH_REPO: "o/r", RERUN_DROPPED_MAX: "9", RERUN_DROPPED_MINUTES: "1", RERUN_DROPPED_HOURS: "x" });
  assert.deepEqual([c.max, c.minutes, c.hours], [3, 10, 12]);
});

test("newestRuns: one per workflow+branch+event, CI events only", () => {
  const r = newestRuns([run(3), run(2, { head_branch: "b3" }), run(1, { event: "workflow_dispatch" }), run(4, { workflow_id: 2, head_branch: "b3" })]);
  assert.deepEqual(r.map((x) => x.id), [3, 4]);
});

test("dropped macOS job on a current PR head: re-run (rerun-failed-jobs, owner's token), logged in KV", async () => {
  const e = env();
  await withFetch(fake({ runs: [run(7)], jobs: { 7: [ok, dropped, dropped] }, heads: { b7: "s7" } }), async (calls) => {
    const out = await rerunDroppedTick(e, NOW);
    assert.equal(out.result, "ok");
    assert.deepEqual(posts(calls), ["o/r/actions/runs/7/rerun-failed-jobs"]);
    assert.equal(calls.find((c) => c.init.method === "POST").init.headers.authorization, "Bearer t");
    assert.equal(out.reran[0].jobs, 2);
    const st = JSON.parse(e.STATE.m.get(RERUN_KEY));
    assert.equal(st.total, 1); assert.equal(st.log[0].run_id, 7); assert.equal(st.checked_at, NOW.toISOString());
  });
});

test("never: real failure, cancelled run (user / newer push), success, still running", async () => {
  const runs = [run(1), run(2, { conclusion: "cancelled" }), run(3, { conclusion: "success" }), run(4, { status: "in_progress", conclusion: null })];
  const jobs = { 1: [dropped, realFail], 2: [dropped], 3: [ok], 4: [dropped] };
  await withFetch(fake({ runs, jobs, heads: { b1: "s1", b2: "s2", b3: "s3", b4: "s4" } }), async (calls) => {
    const out = await rerunDroppedTick(env(), NOW);
    assert.equal(posts(calls).length, 0);
    assert.deepEqual(out.reran, []);
    assert.equal(calls.filter((c) => /\/runs\/[234]\/jobs/.test(c.url)).length, 0, "only failure runs are looked into");
  });
});

test("not current: closed PR, deleted branch, branch moved on, older run of the same branch -> skipped with a reason", async () => {
  const runs = [run(10, { pull_requests: [] }), run(11), run(12), run(13, { head_branch: "b12", head_sha: "old" })];
  const jobs = { 10: [dropped], 11: [dropped], 12: [dropped], 13: [dropped] };
  await withFetch(fake({ runs, jobs, heads: { b12: "newer" } }), async (calls) => {
    const out = await rerunDroppedTick(env(), NOW);
    assert.equal(posts(calls).length, 0);
    assert.deepEqual(out.skipped.map((s) => [s.run_id, s.reason]),
      [[10, "pull request not open"], [11, "branch gone"], [12, "branch moved on (newer commit)"]]);
    assert.equal(calls.some((c) => c.url.includes("/runs/13/")), false, "older run of b12 not even looked at");
  });
});

test("limit: attempt above RERUN_DROPPED_MAX is skipped; push events need no PR", async () => {
  const runs = [run(20, { run_attempt: 4 }), run(21, { event: "push", pull_requests: [], run_attempt: 3 })];
  await withFetch(fake({ runs, jobs: { 20: [dropped], 21: [dropped] }, heads: { b20: "s20", b21: "s21" } }), async (calls) => {
    const out = await rerunDroppedTick(env(), NOW);
    assert.deepEqual(posts(calls), ["o/r/actions/runs/21/rerun-failed-jobs"]);
    assert.match(out.skipped[0].reason, /limit: 3 re-run/);
  });
});

test("throttle, off switch, missing config; GitHub refusing is an error entry, never a throw", async () => {
  await withFetch(fake({ runs: [run(30)], jobs: { 30: [dropped] }, heads: { b30: "s30" }, post: 403 }), async (calls) => {
    const e = env();
    const out = await rerunDroppedTick(e, NOW);
    assert.equal(out.result, "error: o/r#30: re-run refused 403");
    assert.equal(JSON.parse(e.STATE.m.get(RERUN_KEY)).total, 0);
    assert.equal((await rerunDroppedTick(e, new Date(NOW.getTime() + 5 * 60e3))).result, "wait");
    const n = calls.length;
    assert.equal((await rerunDroppedTick(env({ RERUN_DROPPED: "off" }), NOW)).result, "off");
    assert.match((await rerunDroppedTick(env({ MCP_GH_PAT: "" }), NOW)).result, /^error: GH_REPO/);
    assert.equal(calls.length, n, "off / not configured: no GitHub call");
  });
  await withFetch(async () => { throw new Error("network down"); }, async () => {
    assert.match((await rerunDroppedTick(env(), NOW)).result, /^error: o\/r: network down/);
  });
});

test("at most 5 re-runs per tick", async () => {
  const runs = Array.from({ length: 8 }, (_, i) => run(40 + i));
  const jobs = Object.fromEntries(runs.map((r) => [r.id, [dropped]]));
  const heads = Object.fromEntries(runs.map((r) => [r.head_branch, r.head_sha]));
  await withFetch(fake({ runs, jobs, heads }), async (calls) => {
    const out = await rerunDroppedTick(env(), NOW);
    assert.equal(out.reran.length, 5); assert.equal(posts(calls).length, 5);
  });
});

test("wired into the Worker cron", () => {
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(src, /import \{ rerunDroppedTick \} from "\.\/rerun-dropped\.js";/);
  assert.match(src, /async scheduled\([\s\S]*ctx\.waitUntil\(rerunDroppedTick\(env, undefined, net\.fetch\)\.catch\(\(\) => \{\}\)\)/);
});
