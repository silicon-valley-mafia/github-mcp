// #178: error kinds per tool on the admin Usage page.
import test from "node:test";
import assert from "node:assert/strict";
import { addEvent, emptyRollup, mergeRollups, parseRollup, stringifyRollup, summarise, errKind } from "../usage-rollup.mjs";

const D = "2026-12-09";
const ev = (o) => ({ at: `${D}T01:00:00.000Z`, conn: "c1", tool: "t", effect: "read", decision: "allow", outcome: "ok", ms: 10, ...o });

test("#178: errors are counted per kind; refusals and ok calls add no kind; odd kinds become other", () => {
  const r = emptyRollup(D);
  addEvent(r, ev({ outcome: "error", err: "not_found" }));
  addEvent(r, ev({ outcome: "error", err: "not_found" }));
  addEvent(r, ev({ outcome: "error", err: "bad_args" }));
  addEvent(r, ev({ outcome: "error" }));
  addEvent(r, ev({ outcome: "error", err: "Weird Kind!" }));
  addEvent(r, ev({ decision: "deny", outcome: "error", err: "refused" }));
  addEvent(r, ev({}));
  const cell = Object.values(r.hours["01"])[0];
  assert.equal(cell.errors, 5);
  assert.deepEqual(cell.ek, { not_found: 2, bad_args: 1, other: 2 });
  assert.equal(errKind("stale_head"), "stale_head");
  assert.equal(errKind(""), "other");
});

test("#178: kinds survive store + merge; cells without errors carry no ek; older files (no ek) report unknown", () => {
  const a = emptyRollup(D);
  addEvent(a, ev({ outcome: "error", err: "not_found" }));
  addEvent(a, ev({ tool: "quiet" }));
  const stored = parseRollup(stringifyRollup(a), D);
  const quiet = Object.entries(stored.hours["01"]).find(([k]) => k.startsWith("quiet|"))[1];
  assert.equal(quiet.ek, undefined, "no ek on a cell without errors");
  const b = emptyRollup(D);
  addEvent(b, ev({ outcome: "error", err: "not_found" }));
  addEvent(b, ev({ outcome: "error", err: "stale_head" }));
  const m = mergeRollups(stored, b);
  const old = emptyRollup("2026-12-08");
  old.hours["05"] = { "t|c1|-": { calls: 3, errors: 2, refused: 0, writes: 0, gh: 0, ms: 0, timed: 0, msb: [0, 0, 0, 0, 0, 0, 0, 0, 0] } };
  const v = summarise([{ day: D, rollup: m }, { day: "2026-12-08", rollup: old }]);
  const t = v.by_tool.find((x) => x.tool === "t");
  assert.equal(t.errors, 5);
  assert.deepEqual(t.error_kinds, { not_found: 2, unknown: 2, stale_head: 1 });
  assert.deepEqual(Object.keys(t.error_kinds), ["not_found", "unknown", "stale_head"], "largest first");
  assert.equal(v.by_tool.find((x) => x.tool === "quiet").error_kinds, undefined);
});

test("#178: test calls' kinds stay out unless tests are included", () => {
  const r = emptyRollup(D);
  addEvent(r, ev({ outcome: "error", err: "not_found", test: "1" }));
  addEvent(r, ev({ outcome: "error", err: "bad_args" }));
  assert.deepEqual(summarise([{ day: D, rollup: r }]).by_tool[0].error_kinds, { bad_args: 1 });
  assert.deepEqual(summarise([{ day: D, rollup: r }], { tests: true }).by_tool[0].error_kinds, { bad_args: 1, not_found: 1 });
});
