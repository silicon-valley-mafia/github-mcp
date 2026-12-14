// Scheduled health check (e2e.yml schedule + HEALTH_CHECK_DAYS on the admin page). Additive: manual runs unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decide } from "../../scripts/health-check-gate.mjs";
import * as R from "../../worker/src/runner-settings.js";

const DAY = 86400000;
const yml = readFileSync(new URL("../../.github/workflows/e2e.yml", import.meta.url), "utf8");

test("manual and dispatched runs always go ahead, whatever the setting", () => {
  for (const ev of ["workflow_dispatch", "repository_dispatch", "", undefined]) {
    assert.equal(decide(ev, "off", 3 * DAY).run, true, String(ev));
    assert.equal(decide(ev, "7", 3 * DAY).run, true, String(ev));
  }
});

test("schedule: default every 7 days, runs only on check days", () => {
  assert.equal(decide("schedule", "", 14 * DAY).run, true);
  assert.equal(decide("schedule", undefined, 15 * DAY).run, false);
  assert.match(decide("schedule", "", 15 * DAY).reason, /next check in 6 day/);
  assert.equal(decide("schedule", "1", 15 * DAY + 5000).run, true);
  assert.equal(decide("schedule", "3", 9 * DAY).run, true);
  assert.equal(decide("schedule", "3", 10 * DAY).run, false);
});

test("schedule: off / none never runs; a bad value warns and uses the default", () => {
  for (const v of ["off", "OFF", "none", "unlimited"]) assert.equal(decide("schedule", v, 14 * DAY).run, false, v);
  const bad = decide("schedule", "99", 14 * DAY);
  assert.equal(bad.run, true);
  assert.match(bad.warning, /outside 1\.\.30/);
  assert.match(decide("schedule", "abc", 14 * DAY).warning, /not a whole number/);
});

test("HEALTH_CHECK_DAYS is a workflow-scoped admin setting (not runner, not Worker)", () => {
  assert.deepEqual(R.WORKFLOW_SCOPED_SETTINGS, ["HEALTH_CHECK_DAYS"]);
  assert.ok(!R.WORKER_SCOPED_SETTINGS.includes("HEALTH_CHECK_DAYS"));
  assert.deepEqual(R.canonicalRunnerSetting("HEALTH_CHECK_DAYS", " 14 "), { value: "14" });
  assert.deepEqual(R.canonicalRunnerSetting("HEALTH_CHECK_DAYS", "Off"), { value: "off" });
  assert.match(R.canonicalRunnerSetting("HEALTH_CHECK_DAYS", "0").error, /outside 1\.\.30/);
});

test("e2e.yml: schedule gated by the setting; manual triggers kept; e2e job waits for the gate", () => {
  assert.match(yml, /^  workflow_dispatch:/m);
  assert.match(yml, /^  repository_dispatch:\n    types: \[e2e\]/m);
  assert.match(yml, /^  schedule:\n    - cron: "\d+ \d+ \* \* \*"/m);
  assert.match(yml, /HEALTH_CHECK_DAYS: \$\{\{ vars\.HEALTH_CHECK_DAYS \}\}/);
  assert.match(yml, /node scripts\/health-check-gate\.mjs/);
  assert.match(yml, /^    needs: gate\n    if: needs\.gate\.outputs\.run == 'true'/m);
});
