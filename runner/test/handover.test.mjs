import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { lifecycle, withLifecycleWarning } from "../server.mjs";

// TODO-6 #79 part 3: hand-over to a fresh runner before the 345-minute cut.
const PRINT = fileURLToPath(new URL("../print-setting.mjs", import.meta.url));
const print = (name, value) => spawnSync(process.execPath, [PRINT, name], { env: { ...process.env, [name]: value ?? "" }, encoding: "utf8" });

test("print-setting: run.sh gets the same numbers as the admin page; bad values -> default + warning", () => {
  assert.equal(print("MAX_MINUTES", "").stdout.trim(), "345");
  assert.equal(print("MAX_MINUTES", "20").stdout.trim(), "20");
  const bad = print("MAX_MINUTES", "400");
  assert.equal(bad.stdout.trim(), "345");
  assert.match(bad.stderr, /MAX_MINUTES: 400 is outside 20\.\.345/);
  assert.equal(print("HANDOVER_MINUTES", "").stdout.trim(), "15");
  assert.equal(print("HANDOVER_MINUTES", "off").stdout.trim(), "0", "off = no hand-over");
  assert.equal(print("NOPE", "1").status, 2);
});

test("lifecycle: hand-over time, minutes left, off", () => {
  const t0 = 1_800_000_000; // seconds
  const env = { RUNNER_T0: String(t0), MAX_MINUTES: "345", HANDOVER_MINUTES: "15", RUN_REASON: "handover", RUNNER_SLOT: "h" };
  const l = lifecycle(env, t0 * 1000 + 300 * 60000);
  assert.equal(l.handover_at, new Date(t0 * 1000 + 330 * 60000).toISOString());
  assert.equal(l.ends_by, new Date(t0 * 1000 + 345 * 60000).toISOString());
  assert.equal(l.minutes_left, 30);
  assert.equal(l.slot, "h");
  assert.equal(l.started_by, "handover");
  const off = lifecycle({ ...env, HANDOVER_MINUTES: "off" }, t0 * 1000 + 300 * 60000);
  assert.equal(off.handover_at, null);
  assert.equal(off.handover_minutes, "off");
  assert.equal(off.minutes_left, 45, "counts to the stop when hand-over is off");
});

test("upload_chunk gets a warning in the last 20 minutes only", async () => {
  const t0 = 1_800_000_000;
  const env = { RUNNER_T0: String(t0), MAX_MINUTES: "345", HANDOVER_MINUTES: "15" };
  let now = t0 * 1000 + 200 * 60000;
  const up = withLifecycleWarning(async () => ({ stored: true }), env, () => now);
  assert.equal((await up({})).warning, undefined);
  now = t0 * 1000 + 320 * 60000;
  assert.match((await up({})).warning, /hands over to a new runner in about 10 min.*not carried over/);
  const up2 = withLifecycleWarning(async () => ({ stored: true }), { ...env, HANDOVER_MINUTES: "off" }, () => now);
  assert.equal((await up2({})).warning, undefined, "hand-over off: 25 min to the stop, no warning yet");
  now = t0 * 1000 + 330 * 60000;
  assert.match((await up2({})).warning, /stops in about 15 min/);
});

test("run.sh hand-over: dispatch in the other slot, detect replacement by run_id, grace + drain", () => {
  const sh = fs.readFileSync(new URL("../run.sh", import.meta.url), "utf8");
  assert.match(sh, /MAX_MINUTES=\$\(node runner\/print-setting\.mjs MAX_MINUTES/);
  assert.match(sh, /export MAX_MINUTES HANDOVER_MINUTES RUNNER_T0=\$T0/);
  assert.match(sh, /local slot=h; \[ "\$\{RUNNER_SLOT:-\}" = h \] && slot=""/, "alternates slots so the next run is not queued behind this one");
  assert.match(sh, /reason:"handover", slot:\$s/);
  assert.match(sh, /actions\/workflows\/runner\.yml\/dispatches/);
  assert.match(sh, /--arg k "\$\{HKEY\}_run_id"/);
  assert.match(sh, /drain\(\) \{\n  nap 30/, "30 s grace for Worker instance caches");
  assert.match(sh, /\.in_flight \/\/ 0/);
  assert.match(sh, /if \{ \[ "\$HANDED" = 1 \] \|\| \[ \$\(\( LOOP % 3 \)\) = 0 \]; \} && replaced; then/, "a hand-over started elsewhere also drains this run");
  assert.match(sh, /LOOP=\$\(\( LOOP \+ 1 \)\)/);
  assert.doesNotMatch(sh, /MAX_MINUTES=\$\{MAX_MINUTES:-345\}/);
  // only wake-started runs do the "still needed?" check: a hand-over run must not exit because a runner is "up"
  assert.match(sh, /if \[ "\$REASON" = "wake" \]; then/);
});
