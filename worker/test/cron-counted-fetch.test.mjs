// The four older cron jobs that call GitHub take the fetch to use as their last parameter (PR #435, S8): the cron
// hands in one that counts its calls, so the weekly event files only use what a cron run has left. Without the
// parameter each job does exactly what it did before (the global fetch). For every job the same scenario runs
// twice - once the old way, once with a handed-in fetch while the global one must not be called at all - and the
// result, the requests (address, method, headers, body) and what is stored must be identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { housekeepingTick } from "../src/housekeeping-backstop.js";
import { scheduleBackstopTick, backstopOne, BACKSTOPS } from "../src/schedule-backstop.js";
import { scheduleWatchTick, watchRepo } from "../src/schedule-watch.js";
import { rerunDroppedTick } from "../src/rerun-dropped.js";
import { cronCalls } from "../src/admin-events-routes.js";

function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
// schedule-backstop / schedule-watch / rerun-dropped read JSON without a type argument
function kvJson() { const m = new Map(); return { m, get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => { m.set(k, v); } }; }
const res = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const b64 = (s) => Buffer.from(s).toString("base64");
const YML = "on:\n  workflow_dispatch:\n    inputs:\n      as_schedule:\n        default: \"false\"\n  schedule:\n    - cron: \"17,47 * * * *\"\n";

// One GitHub for all four jobs. Every request is written down.
function github() {
  const calls = [];
  const f = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ url: String(url), method: init.method || "GET", headers: JSON.stringify(init.headers || {}), body: init.body === undefined ? null : String(init.body) });
    const p = u.pathname;
    if (init.method === "POST") return res(p.endsWith("/rerun-failed-jobs") ? 201 : 204);
    if (p === "/repos/o/r/actions/variables/HOUSEKEEPING_SCHEDULE") return res(200, { value: "# c\no/a runs 30\n" });
    if (p === "/repos/o/r/actions/variables/SCHEDULE_WATCH_REPOS") return res(200, { value: "o/w\n" });
    if (p === "/repos/o/w") return res(200, { default_branch: "main" });
    if (p === "/repos/o/w/actions/workflows") return res(200, { workflows: [{ state: "active", path: ".github/workflows/a.yml" }] });
    if (p === "/repos/o/w/contents/.github/workflows/a.yml") return res(200, { content: b64(YML) });
    if (/\/actions\/workflows\/[^/]+\/runs$/.test(p)) return res(200, { total_count: 0, workflow_runs: [] });
    if (p === "/repos/o/r/actions/runs") return res(200, { workflow_runs: [{ id: 7, workflow_id: 1, name: "dev: test", head_branch: "b7", head_sha: "s7", event: "pull_request", status: "completed", conclusion: "failure", run_attempt: 1, pull_requests: [{ number: 7 }] }] });
    if (p === "/repos/o/r/actions/runs/7/jobs") return res(200, { jobs: [{ conclusion: "success", steps: [{}], runner_name: "x" }, { conclusion: "cancelled", steps: [], runner_name: "" }] });
    if (p === "/repos/o/r/branches/b7") return res(200, { commit: { sha: "s7" } });
    return res(404, { message: "Not Found" });
  };
  return { calls, f };
}

const JOBS = [
  { name: "housekeepingTick", file: "housekeeping-backstop.js", state: kv, run: (env, f) => (f ? housekeepingTick(env, new Date("2026-12-13T04:00:00Z"), f) : housekeepingTick(env, new Date("2026-12-13T04:00:00Z"))), calls: 3, post: 1 },
  { name: "scheduleBackstopTick", file: "schedule-backstop.js", state: kvJson, run: (env, f) => (f ? scheduleBackstopTick(env, new Date("2026-12-14T04:00:00Z"), f) : scheduleBackstopTick(env, new Date("2026-12-14T04:00:00Z"))), calls: 4, post: 2 }, // Monday 04:00 UTC: e2e and platform-e2e are due (token-expiry later that day)
  { name: "scheduleWatchTick", file: "schedule-watch.js", state: kvJson, run: (env, f) => (f ? scheduleWatchTick(env, Date.parse("2026-12-14T09:40:00Z"), f) : scheduleWatchTick(env, Date.parse("2026-12-14T09:40:00Z"))), calls: 6, post: 1 },
  { name: "rerunDroppedTick", file: "rerun-dropped.js", state: kvJson, run: (env, f) => (f ? rerunDroppedTick(env, new Date("2026-12-15T22:40:00Z"), f) : rerunDroppedTick(env, new Date("2026-12-15T22:40:00Z"))), calls: 4, post: 1 },
];

for (const job of JOBS) {
  test(`${job.name}: a handed-in fetch is used for every call (the global one for none); without it nothing changed`, async () => {
    const real = globalThis.fetch;
    try {
      // (a) as always: the global fetch
      const a = github();
      globalThis.fetch = a.f;
      const envA = { GH_REPO: "o/r", MCP_GH_PAT: "t", STATE: job.state() };
      const outA = await job.run(envA, null);
      assert.equal(a.calls.length, job.calls, `${job.name} made its calls: ${a.calls.map((c) => c.method + " " + new URL(c.url).pathname).join(", ")}`);
      assert.equal(a.calls.filter((c) => c.method === "POST").length, job.post, "and really started something");
      // (b) handed in: the cron's counting fetch on top of this run's GitHub; the global fetch must stay unused
      const b = github();
      let globalUsed = 0;
      const guard = async () => { globalUsed += 1; throw new Error("the global fetch was called"); };
      globalThis.fetch = guard;
      let counted = 0;
      const f = (...x) => { counted += 1; return b.f(...x); };
      const envB = { GH_REPO: "o/r", MCP_GH_PAT: "t", STATE: job.state() };
      const outB = await job.run(envB, f);
      assert.equal(globalThis.fetch, guard, "the global fetch was not replaced");
      assert.equal(globalUsed, 0, "and not called once");
      assert.equal(counted, job.calls, "every call went through the handed-in fetch");
      assert.deepEqual(b.calls, a.calls, "the same requests: address, method, headers, body, order");
      assert.deepEqual(outB, outA, "the same result");
      assert.deepEqual([...envB.STATE.m.entries()], [...envA.STATE.m.entries()], "the same things stored");
      // (c) with the cron's own counter (it calls the global fetch underneath, once per call)
      const c = github();
      globalThis.fetch = c.f;
      const net = cronCalls();
      const outC = await job.run({ GH_REPO: "o/r", MCP_GH_PAT: "t", STATE: job.state() }, net.fetch);
      assert.equal(net.used(), job.calls, "the cron's counter saw every call");
      assert.deepEqual(c.calls, a.calls); assert.deepEqual(outC, outA);
      assert.equal(globalThis.fetch, c.f);
    } finally { globalThis.fetch = real; }
  });
}

test("the exported single-step functions take the fetch too (backstopOne, watchRepo); their default is the global fetch", async () => {
  const real = globalThis.fetch;
  try {
    const g = github();
    let n = 0;
    globalThis.fetch = async () => { throw new Error("the global fetch was called"); };
    const f = (...x) => { n += 1; return g.f(...x); };
    assert.equal(await backstopOne({ GH_REPO: "o/r", MCP_GH_PAT: "t", STATE: kvJson() }, BACKSTOPS[0], new Date("2026-12-14T04:00:00Z"), f), "dispatched");
    assert.equal(n, 2);
    const w = await watchRepo({ GH_REPO: "o/r", MCP_GH_PAT: "t", STATE: kvJson() }, "o/w", Date.parse("2026-12-14T09:40:00Z"), f);
    assert.deepEqual(w, { "a.yml": "dispatched" });
    assert.equal(n, 2 + 5);
    const g2 = github();
    globalThis.fetch = g2.f;
    assert.equal(await backstopOne({ GH_REPO: "o/r", MCP_GH_PAT: "t", STATE: kvJson() }, BACKSTOPS[0], new Date("2026-12-14T04:00:00Z")), "dispatched");
    assert.equal(g2.calls.length, 2);
  } finally { globalThis.fetch = real; }
});

test("source: in the four job files the only way out is the handed-in fetch; the public signatures only grew a last, optional parameter", () => {
  const src = (f) => readFileSync(new URL("../src/" + f, import.meta.url), "utf8");
  for (const job of JOBS) {
    const s = src(job.file);
    assert.equal(/(^|[^.\w])fetch\(/.test(s), false, job.file + ": no direct call of the global fetch");
    assert.equal(s.split("return f(`https://api.github.com").length - 1, 1, job.file + ": one helper sends the requests, through f");
    assert.match(s, /\nfunction gh\(env, \w+, init = \{\}, f = fetch\) \{\n/, job.file + ": the helper's default is the global fetch");
    assert.match(s, new RegExp(`export async function ${job.name}\\(env, now = [^,]+, f = fetch\\) \\{`), job.file + ": the tick");
    // every use of the helper hands f on
    const uses = s.split(/\bgh\(env, /).slice(1).filter((x) => !x.startsWith("path, init") && !x.startsWith("url, init"));
    assert.ok(uses.length >= 1);
    for (const u of uses) assert.match(u.slice(0, u.indexOf(";")), /, f\)$/, job.file + ": " + u.slice(0, 60));
  }
  const w = src("schedule-watch.js");
  for (const call of ["ghJson(env, ", "loadList(env, now", "loadCrons(env, repo, now", "watchRepo(env, repo, now"]) {
    const uses = w.split(call).slice(1).filter((x) => !/^(url, f = fetch|, f = fetch| = Date\.now\(\), f = fetch)\) \{/.test(x));
    assert.ok(uses.length >= 1, call);
    for (const u of uses) assert.match(u.slice(0, u.indexOf(";")), /, f\)$/, call + u.slice(0, 50));
  }
  assert.match(src("schedule-backstop.js"), /await backstopOne\(env, b, now, f\);/);
});
