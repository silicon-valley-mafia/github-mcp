// #160 part 3 (2026-12-08): the runner side of the admin usage page - summarise(), the cached day reader and GET /usage.
import test from "node:test";
import assert from "node:assert/strict";
import { rollupOf, stringifyRollup, summarise, percentileLabel, makeUsageReader, withUsage, MS_BUCKETS, rollupUpdater, addRateSamples, emptyRollup } from "../usage-rollup.mjs";
import { makeAuditLog } from "../audit.mjs";
import { makeServerUsageReader, oldLogRepos } from "../server.mjs";

const ev = (at, tool, extra = {}) => ({ at, tool, conn: "c1", decision: "allow", outcome: "ok", effect: "read", ...extra });
const day1 = rollupOf("2026-12-07", [
  ev("2026-12-07T10:00:00Z", "get_me", { ms: 80, gh: 1, src: "primary=1" }),
  ev("2026-12-07T10:05:00Z", "push_files", { ms: 900, gh: 4, src: "app=4", effect: "write", repo: "o/r" }),
  ev("2026-12-07T11:00:00Z", "push_files", { ms: 40000, outcome: "error", gh: 2, src: "app=2", effect: "write", repo: "o/r" }),
  { at: "2026-12-07T11:00:00Z", tool: "(internal)", decision: "note", area: "audit", src: "app=3", gh: 3 },
]);
const day2 = rollupOf("2026-12-08", [
  ev("2026-12-08T09:00:00Z", "get_me", { ms: 120, gh: 1, src: "primary=1", conn: "c2" }),
  ev("2026-12-08T09:01:00Z", "delete_file", { decision: "refuse", effect: "destructive" }),
]);

test("percentileLabel: bucket upper bounds, overflow bucket, empty", () => {
  const msb = new Array(MS_BUCKETS.length + 1).fill(0);
  assert.equal(percentileLabel(msb, 0.5), null);
  msb[0] = 9; msb[MS_BUCKETS.length] = 1;
  assert.equal(percentileLabel(msb, 0.5), "<=100 ms");
  assert.equal(percentileLabel(msb, 0.95), ">30000 ms");
});

test("summarise: totals exclude internal lines; per tool / conn / source; series by day; missing days listed", () => {
  const v = summarise([{ day: "2026-12-08", rollup: day2 }, { day: "2026-12-06", rollup: null }, { day: "2026-12-07", rollup: day1 }]);
  assert.deepEqual(v.days, ["2026-12-07", "2026-12-08"]);
  assert.deepEqual(v.missing, ["2026-12-06"]);
  assert.equal(v.totals.calls, 5);
  assert.equal(v.totals.errors, 1);
  assert.equal(v.totals.refused, 1);
  assert.equal(v.totals.writes, 1, "the failed write does not count");
  assert.equal(v.totals.gh, 8, "internal requests are not tool calls");
  const pf = v.by_tool.find((r) => r.tool === "push_files");
  assert.equal(pf.calls, 2); assert.equal(pf.errors, 1); assert.equal(pf.error_pct, 50); assert.equal(pf.gh_per_call, 3);
  assert.equal(pf.p95, ">30000 ms");
  assert.equal(v.by_tool[0].tool, "get_me", "ties sorted by name, most calls first");
  assert.deepEqual(v.by_conn.map((r) => r.conn).sort(), ["c1", "c2"]);
  assert.ok(v.by_source.some((r) => r.source === "app (internal:audit)" && r.gh === 3), "internal rows kept per source");
  assert.equal(v.gh_by_source.app, 9); assert.equal(v.gh_by_source.primary, 2);
  assert.deepEqual(v.repos, [{ repo: "o/r", calls: 2, writes: 1 }]);
  assert.equal(v.series.unit, "day");
  assert.deepEqual(v.series.points.map((p) => [p.t, p.calls, p.internal_gh]), [["2026-12-06", 0, 0], ["2026-12-07", 3, 3], ["2026-12-08", 2, 0]]);
  assert.equal(v.slowest[0].ms, 40000);
});

test("summarise: one day gives an hourly series", () => {
  const v = summarise([{ day: "2026-12-07", rollup: day1 }]);
  assert.equal(v.series.unit, "hour");
  assert.deepEqual(v.series.points.map((p) => [p.t, p.calls, p.errors]), [["2026-12-07T10", 2, 0], ["2026-12-07T11", 1, 1]]);
});

test("reader: newest-first days, caches past days 10 min and today 60 s, bad / missing files are null, max USAGE_RANGE_MAX (400) days", async () => {
  let t = Date.parse("2026-12-08T12:00:00Z");
  const asked = [];
  const r = makeUsageReader({ now: () => t, readDay: async (d) => { asked.push(d); return d === "2026-12-07" ? stringifyRollup(day1) : d === "2026-12-08" ? "not json" : null; } });
  let out = await r.days(2);
  assert.deepEqual(out.map((x) => x.day), ["2026-12-08", "2026-12-07"]);
  assert.equal(out[0].rollup, null, "unreadable file -> no data, not a crash");
  assert.equal(out[1].rollup.events, 4);
  await r.days(2);
  assert.equal(out[0].issue,'invalid');
  assert.equal(asked.length, 3, 'only verified successful reads are cached here');
  t += 61000; await r.days(2);
  assert.deepEqual(asked.slice(3), ["2026-12-08"], "only today is re-read after 60 s");
  t += 600000; await r.days(2);
  assert.equal(asked.length, 6);
  assert.equal((await r.days(500)).length, 400); // owner request 2026-12-09: no 31-day cap
  assert.equal((await r.days("x")).length, 1);
  const boom = makeUsageReader({ readDay: async () => { throw new Error("403"); } });
  assert.equal((await boom.days(1))[0].rollup, null);
});

function fakeRes() {
  const res = { status: 0, body: "", writeHead(s) { res.status = s; }, end(b) { res.body = b || ""; } };
  return res;
}
test("GET /usage: key checked, passes other paths through, off -> enabled:false", async () => {
  let passed = 0;
  const inner = async () => { passed++; };
  const reader = makeUsageReader({ now: () => Date.parse("2026-12-07T12:00:00Z"), readDay: async () => stringifyRollup(day1) });
  const h = withUsage(inner, reader, (req) => req.headers["x-runner-key"] === "k");
  let res = fakeRes();
  await h({ url: "/usage?days=1", method: "GET", headers: {} }, res);
  assert.equal(res.status, 401);
  res = fakeRes();
  await h({ url: "/usage?days=1", method: "GET", headers: { "x-runner-key": "k" } }, res);
  const d = JSON.parse(res.body);
  assert.equal(d.enabled, true); assert.equal(d.totals.calls, 3);
  await h({ url: "/mcp", method: "POST", headers: {} }, fakeRes());
  await h({ url: "/usage", method: "POST", headers: {} }, fakeRes());
  assert.equal(passed, 2);
  res = fakeRes();
  await withUsage(inner, null, () => true)({ url: "/usage", method: "GET", headers: {} }, res);
  assert.equal(JSON.parse(res.body).enabled, false);
});

test("#171: test:1 calls are kept apart and left out by default; GitHub requests still counted per source", () => {
  const r = rollupOf("2026-12-08", [
    ev("2026-12-08T10:00:00Z", "get_me", { ms: 50, gh: 1, src: "primary=1", repo: "o/real" }),
    ev("2026-12-08T10:01:00Z", "actions_get", { ms: 50, gh: 1, src: "primary=1", outcome: "error", test: "1", repo: "o/sandbox" }),
    ev("2026-12-08T10:02:00Z", "actions_get", { ms: 90000, gh: 1, src: "app=1", test: "1" }),
  ]);
  assert.ok(Object.keys(r.hours["10"]).some((k) => k.includes("|test:c1|")));
  assert.deepEqual(Object.keys(r.repos), ["o/real"], "test repos not in the repo list");
  assert.ok(r.slowest.every((s) => s.ms < 90000), "test calls not in slowest");
  let v = summarise([{ day: "2026-12-08", rollup: r }]);
  assert.equal(v.totals.calls, 1); assert.equal(v.totals.errors, 0);
  assert.deepEqual(v.test_calls, { calls: 2, errors: 1, included: false });
  assert.ok(!v.by_conn.some((c) => c.conn.startsWith("test:")));
  assert.equal(v.gh_by_source.primary, 2); assert.equal(v.gh_by_source.app, 1);
  assert.equal(v.by_source.find((s) => s.source === "primary").calls, 1);
  v = summarise([{ day: "2026-12-08", rollup: r }], { tests: true });
  assert.equal(v.totals.calls, 3); assert.equal(v.totals.errors, 1);
  assert.ok(v.by_conn.some((c) => c.conn === "test:c1"));
});

test("makeServerUsageReader: off when the audit log or USAGE_ROLLUP is off; repo mode reads the rollup path on the log branch", async () => {
  assert.equal(makeServerUsageReader({ enabled: false }, { mode: "repo" }, null, {}), null);
  assert.equal(makeServerUsageReader({ enabled: true }, { mode: "repo" }, null, { AUDIT_LOG_REPO: "o/logs", USAGE_ROLLUP: "off" }), null);
  const calls = [];
  const gh = async (m, p) => {
    calls.push(p);
    if (p === "/repos/o/logs") return { data: { default_branch: "main" } };
    if (p.includes("2026-12-07.json")) return Buffer.from(stringifyRollup(day1));
    const e = new Error("nf"); e.status = 404; throw e;
  };
  const r = makeServerUsageReader({ enabled: true }, { mode: "repo" }, gh, { AUDIT_LOG_REPO: "o/logs" });
  await r.days(1);
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(calls.includes(`/repos/o/logs/contents/github-mcp-usage/${today.slice(0, 7)}/${today}.json?ref=main`), "default branch looked up, path built");
  const f = makeServerUsageReader({ enabled: true }, { mode: "file", dir: "/nonexistent-dir-xyz" }, null, {});
  assert.equal((await f.days(1))[0].rollup, null, "file mode: missing file -> no data");
  // only the log repo is read: its rollup files, and (2026-12-09) its git tree to list which days exist
  assert.ok(calls.every((p) => p === "/repos/o/logs" || p.startsWith("/repos/o/logs/contents/github-mcp-usage/") || p.startsWith("/repos/o/logs/git/trees/")), calls.join(" "));
});

test("#162 step 2: oldLogRepos parses, drops invalid / duplicate / current, keeps at most 5", () => {
  assert.deepEqual(oldLogRepos({}), []);
  assert.deepEqual(oldLogRepos({ AUDIT_LOG_REPOS_OLD: "o/logs, o/logs-1  o/LOGS-1,bad name,o/x/y" }, "o/logs"), ["o/logs-1"]);
  assert.equal(oldLogRepos({ AUDIT_LOG_REPOS_OLD: "o/a o/b o/c o/d o/e o/f o/g" }).length, 5);
});

test("#162 step 2: a day missing in the current log repo is read from the old repos in order; unreadable old repo marks coverage incomplete", async () => {
  const calls = [];
  const gh = async (m, p) => {
    calls.push(p);
    if (/^\/repos\/o\/[a-z0-9-]+$/.test(p)) {
      if (p === "/repos/o/gone") { const e = new Error("forbidden"); e.status = 403; throw e; }
      return { data: { default_branch: p === "/repos/o/old2" ? "trunk" : "main" } };
    }
    if (p.startsWith("/repos/o/old2/contents/") && p.includes("2026-12-07.json?ref=trunk")) return Buffer.from(stringifyRollup(day1));
    const e = new Error("nf"); e.status = 404; throw e;
  };
  const r = makeServerUsageReader({ enabled: true }, { mode: "repo" }, gh, { AUDIT_LOG_REPO: "o/logs", AUDIT_LOG_REPOS_OLD: "o/gone, o/old1, o/old2" });
  const now = Date.parse("2026-12-07T12:00:00Z");
  const real = Date.now; Date.now = () => now;
  try {
    const got = await r.days(1);
    assert.equal(got[0].issue,'unavailable');
    assert.ok(got.some((d) => d.rollup), "the day came from o/old2 (its own default branch)");
  } finally { Date.now = real; }
  const i = (p) => calls.findIndex((c) => c.startsWith(p));
  assert.ok(i("/repos/o/logs/contents/") >= 0 && i("/repos/o/logs/contents/") < i("/repos/o/old1/contents/"), "current repo first");
  assert.ok(i("/repos/o/old1/contents/") < i("/repos/o/old2/contents/"), "old repos in the given order");
  assert.equal(calls.filter((c) => c.startsWith("/repos/o/gone/contents/")).length, 0, "unreadable repo skipped, no content read");
});

test("#160 2b: rate samples keep the lowest per hour + source, merge across flushes, summarise -> rate_low", () => {
  const day = "2026-12-09";
  const evs = [ev("2026-12-09T06:10:00Z", "get_me", { gh: 1, src: "primary=1" })];
  let text = rollupUpdater(day, evs, { at: "2026-12-09T06:10:00Z", samples: [{ source: "primary", remaining: 4224, limit: 5000 }, { source: "app", remaining: 6892, limit: 7600 }] })(null);
  text = rollupUpdater(day, evs, { at: "2026-12-09T06:40:00Z", samples: [{ source: "primary", remaining: 3900, limit: 5000 }, { source: "app", remaining: 7000, limit: 7600 }] })(text);
  text = rollupUpdater(day, evs, { at: "2026-12-09T07:05:00Z", samples: [{ source: "primary", remaining: 4990, limit: 5000 }] })(text);
  const r = JSON.parse(text);
  assert.deepEqual(r.rate["06"].primary, { min: 3900, limit: 5000, n: 2 }, "lowest of the hour, 2 samples");
  assert.deepEqual(r.rate["06"].app, { min: 6892, limit: 7600, n: 2 });
  assert.deepEqual(r.rate["07"].primary, { min: 4990, limit: 5000, n: 1 }, "a new hour starts fresh");
  assert.equal(r.events, 3, "events still counted once per flush");
  const v = summarise([{ day, rollup: r }]);
  assert.deepEqual(v.rate_low.primary, { min: 3900, limit: 5000, at: "2026-12-09T06" });
  assert.deepEqual(v.rate_low.app, { min: 6892, limit: 7600, at: "2026-12-09T06" });
});

test("#160 2b: no samples = no rate key (old files byte-identical); bad samples / other day ignored", () => {
  const day = "2026-12-09";
  const evs = [ev("2026-12-09T06:10:00Z", "get_me", { gh: 1 })];
  assert.equal(rollupUpdater(day, evs)(null), rollupUpdater(day, evs, null)(null));
  assert.ok(!("rate" in JSON.parse(rollupUpdater(day, evs)(null))));
  assert.ok(!("rate" in JSON.parse(rollupUpdater(day, evs, { at: "2026-12-08T23:59:00Z", samples: [{ source: "app", remaining: 1, limit: 2 }] })(null))), "sample from another day");
  const r = addRateSamples(emptyRollup(day), "2026-12-09T06:00:00Z", [null, { source: "" , remaining: 1 }, { source: "app", remaining: "x" }, { source: "app", remaining: 5 }]);
  assert.deepEqual(r.rate, { "06": { app: { min: 5, limit: null, n: 1 } } });
  assert.equal(addRateSamples(emptyRollup(day), "bad", [{ source: "app", remaining: 5 }]).rate, undefined);
  assert.equal(summarise([{ day, rollup: emptyRollup(day) }]).rate_low, undefined, "no samples -> no rate_low");
});

test("#160 2b: the audit flush folds the sampler into the rollup; a throwing sampler is ignored", async () => {
  const writes = [];
  const appendText = async (a) => { writes.push(a); };
  const at = new Date("2026-12-09T06:30:00Z");
  const log = makeAuditLog({ repoSpec: "o/logs", appendText, branch: "main", usage: { on: true, dir: "u" }, now: () => at,
    rateSample: () => [{ source: "primary", remaining: 4100, limit: 5000 }] });
  log.add([{ at: at.toISOString(), tool: "get_me", decision: "allow", outcome: "ok" }]);
  await log.flush();
  const r = JSON.parse(writes[0].also[0].update(null));
  assert.deepEqual(r.rate["06"].primary, { min: 4100, limit: 5000, n: 1 });
  const bad = makeAuditLog({ repoSpec: "o/logs", appendText, branch: "main", usage: { on: true, dir: "u" }, now: () => at, rateSample: () => { throw new Error("x"); } });
  bad.add([{ at: at.toISOString(), tool: "get_me", decision: "allow", outcome: "ok" }]);
  await bad.flush();
  assert.ok(!("rate" in JSON.parse(writes[1].also[0].update(null))), "sampler error = no samples, flush still written");
});
