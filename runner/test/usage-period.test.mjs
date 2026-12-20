// Owner request 2026-12-09: the usage period is no longer capped at 31 days - "all" (everything recorded) and a
// custom from / to range.
import test from "node:test";
import assert from "node:assert/strict";
import { usagePeriod, makeUsageReader, withUsage, summarise, stringifyRollup, parseRollup, rollupUpdater, USAGE_RANGE_MAX, WEEKLY_AFTER_DAYS } from "../usage-rollup.mjs";

const TODAY = "2026-12-09";
const NOW = Date.parse(TODAY + "T12:00:00Z");

test("usagePeriod: last N days, all, custom range, future 'to', limits and plain-words errors", () => {
  assert.deepEqual(usagePeriod({ days: 1 }, TODAY), { from: TODAY, to: TODAY, clamped: false });
  assert.deepEqual(usagePeriod({ days: 90 }, TODAY), { from: "2026-09-11", to: TODAY, clamped: false });
  assert.deepEqual(usagePeriod({ days: "all" }, TODAY, "2026-11-20"), { from: "2026-11-20", to: TODAY, clamped: false });
  assert.deepEqual(usagePeriod({ days: "ALL" }, TODAY, null), { from: TODAY, to: TODAY, clamped: false }, "nothing recorded = today");
  assert.deepEqual(usagePeriod({ from: "2026-12-01", to: "2026-12-05" }, TODAY), { from: "2026-12-01", to: "2026-12-05", clamped: false });
  assert.deepEqual(usagePeriod({ from: "2026-12-01" }, TODAY), { from: "2026-12-01", to: TODAY, clamped: false });
  assert.deepEqual(usagePeriod({ from: "2026-12-01", to: "2027-01-01" }, TODAY), { from: "2026-12-01", to: TODAY, clamped: false }, "future end = today");
  const long = usagePeriod({ from: "2020-01-01", to: TODAY }, TODAY);
  assert.equal(long.clamped, true);
  assert.equal((Date.parse(long.to) - Date.parse(long.from)) / 86400000 + 1, USAGE_RANGE_MAX);
  assert.equal(usagePeriod({ days: 5000 }, TODAY).clamped, true);
  assert.equal(usagePeriod({ days: "all" }, TODAY, "2020-01-01").clamped, true);
  assert.throws(() => usagePeriod({ from: "2026-12-05", to: "2026-12-01" }, TODAY), /from is after to/);
  assert.throws(() => usagePeriod({ from: "2026-02-30" }, TODAY), /from must be a date/);
  assert.throws(() => usagePeriod({ from: "2026-12-01", to: "yesterday" }, TODAY), /to must be a date/);
});

function dayRollup(day, calls) {
  const evs = Array.from({ length: calls }, () => ({ at: day + "T10:00:00Z", conn: "c1", tool: "list_files", decision: "allow", outcome: "ok", ms: 5 }));
  return parseRollup(rollupUpdater(day, evs)(null), day);
}

test("reader 'all' starts at the first recorded day and reads only days that have a file (8 at a time)", async () => {
  const files = { "2026-12-01": dayRollup("2026-12-01", 2), "2026-12-07": dayRollup("2026-12-07", 3), [TODAY]: dayRollup(TODAY, 1) };
  const asked = [];
  let inFlight = 0, peak = 0;
  const r = makeUsageReader({
    now: () => NOW,
    listDays: async () => Object.keys(files),
    readDay: async (d) => { asked.push(d); inFlight++; peak = Math.max(peak, inFlight); await new Promise((x) => setTimeout(x, 1)); inFlight--; return files[d] ? stringifyRollup(files[d]) : null; },
  });
  const p = await r.period({ days: "all" });
  assert.deepEqual(p.range, { from: "2026-12-01", to: TODAY, days: 9, first_recorded: "2026-12-01" });
  assert.deepEqual(asked.sort(), ["2026-12-01", "2026-12-07", TODAY], "days without a file cost no request");
  const v = summarise(p.rollups);
  assert.equal(v.totals.calls, 6);
  assert.equal(v.missing.length, 6);
  // a long range never fires more than 8 reads at once
  asked.length = 0;
  const r2 = makeUsageReader({ now: () => NOW, readDay: async (d) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((x) => setTimeout(x, 1)); inFlight--; return null; } });
  peak = 0;
  const p2 = await r2.period({ from: "2026-09-01", to: TODAY });
  assert.equal(p2.rollups.length, 100);
  assert.ok(peak <= 8, "peak " + peak);
  // old API still works
  assert.equal((await r.days(3)).length, 3);
});

test("summarise: more than 92 days -> weekly points (Monday, UTC), totals unchanged", () => {
  const rollups = [];
  for (let i = 0; i < WEEKLY_AFTER_DAYS + 8; i++) {
    const day = new Date(NOW - i * 86400000).toISOString().slice(0, 10);
    rollups.push({ day, rollup: i % 3 === 0 ? dayRollup(day, 1) : null });
  }
  const v = summarise(rollups);
  assert.equal(v.series.unit, "week");
  assert.ok(v.series.points.every((p) => new Date(p.t + "T00:00:00Z").getUTCDay() === 1), "weeks start on Monday");
  assert.equal(v.series.points.reduce((a, p) => a + p.calls, 0), v.totals.calls);
  assert.equal(summarise(rollups.slice(0, 30)).series.unit, "day");
});

test("GET /usage: from/to and days=all reach the reader; a bad range is a 400 with plain words", async () => {
  const reader = makeUsageReader({ now: () => NOW, listDays: async () => ["2026-12-05"], readDay: async (d) => (d === "2026-12-05" ? stringifyRollup(dayRollup(d, 4)) : null) });
  const h = withUsage(() => { throw new Error("not for us"); }, reader, () => true);
  const call = async (url) => {
    const res = { code: 0, body: "", writeHead(c) { this.code = c; }, end(b) { this.body = b; } };
    await h({ url, method: "GET", headers: {} }, res);
    return { code: res.code, j: JSON.parse(res.body) };
  };
  let r = await call("/usage?from=2026-12-04&to=2026-12-06");
  assert.equal(r.code, 200);
  assert.deepEqual(r.j.range, { from: "2026-12-04", to: "2026-12-06", days: 3, first_recorded: "2026-12-05" });
  assert.equal(r.j.totals.calls, 4);
  r = await call("/usage?days=all");
  assert.equal(r.j.range.from, "2026-12-05");
  r = await call("/usage?days=7");
  assert.equal(r.j.range.days, 7);
  r = await call("/usage?from=2026-12-06&to=2026-12-01");
  assert.equal(r.code, 400);
  assert.match(r.j.error, /from is after to/);
});
