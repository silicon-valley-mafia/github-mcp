import test from "node:test";
import assert from "node:assert/strict";
import { RUNNER_SETTINGS, parseRunnerSetting, canonicalRunnerSetting } from "../../worker/src/runner-settings.js";
import { auditSettings, makeAuditLog } from "../audit.mjs";
import { heartbeatConfig, liveLogConfig } from "../live-log.mjs";
import { logKeepConfig } from "../log-keeper.mjs";
import { storageConfig } from "../storage-watch.mjs";

// Owner 2026-12-15: how often / how big the server writes its logs, set on the admin page (runner settings table).
// The admin page validates with RUNNER_SETTINGS; the runner modules parse the same variables themselves. Every value
// the admin page accepts must mean the same number to the runner.
const LOG = { LOG_KEEP_REPO: "o/logs", RUNNER_LOG_FILES: "/tmp/x.log", GITHUB_RUN_ID: "1", GITHUB_REPOSITORY: "o/github-mcp", LOG_KEEP_WORKFLOW: "runner.yml" };
const readers = {
  AUDIT_FLUSH_MS: (v) => auditSettings({ AUDIT_FLUSH_MS: v }).flushMs,
  AUDIT_FLUSH_AT: (v) => auditSettings({ AUDIT_FLUSH_AT: v }).flushAt,
  AUDIT_MAX_BUFFER: (v) => auditSettings({ AUDIT_MAX_BUFFER: v }).maxBuffer,
  HEARTBEAT_MIN: (v) => heartbeatConfig({ HEARTBEAT_MIN: v }).every_min,
  LIVE_LOG_EVERY_MIN: (v) => liveLogConfig({ ...LOG, LIVE_LOG_EVERY_MIN: v }).every_min,
  LIVE_LOG_MAX_KB: (v) => liveLogConfig({ ...LOG, LIVE_LOG_MAX_KB: v }).max_bytes / 1024,
  LOG_KEEP_EVERY_MIN: (v) => logKeepConfig({ ...LOG, LOG_KEEP_EVERY_MIN: v }).every_min,
  LOG_KEEP_RECENT: (v) => logKeepConfig({ ...LOG, LOG_KEEP_RECENT: v }).recent,
  LOG_KEEP_MAX_PER_SWEEP: (v) => logKeepConfig({ ...LOG, LOG_KEEP_MAX_PER_SWEEP: v }).max_per_sweep,
  STORAGE_EVERY_MIN: (v) => storageConfig({ ...LOG, STORAGE_EVERY_MIN: v }).every_min,
  STORAGE_WARN_MB: (v) => storageConfig({ ...LOG, STORAGE_WARN_MB: v, STORAGE_FULL_MB: "5000" }).warn_mb,
  STORAGE_FULL_MB: (v) => storageConfig({ ...LOG, STORAGE_FULL_MB: v }).full_mb,
};

test("log settings: every value the admin page stores means the same to the runner (default, lo, hi, off)", () => {
  const logRows = Object.keys(RUNNER_SETTINGS).filter((n) => RUNNER_SETTINGS[n].group === "logs");
  assert.deepEqual(logRows.sort(), Object.keys(readers).sort());
  for (const n of logRows) {
    const r = RUNNER_SETTINGS[n], read = readers[n];
    assert.equal(read(""), r.def, `${n} default`);
    for (const v of [r.lo, r.hi, Math.floor((r.lo + r.hi) / 2)]) {
      const stored = canonicalRunnerSetting(n, String(v)).value;
      assert.equal(read(stored), v, `${n} ${v}`);
    }
    const off = canonicalRunnerSetting(n, "off");
    if (r.off === undefined) assert.match(off.error, /not allowed/, `${n} refuses off`);
    else assert.equal(read(off.value), r.off, `${n} off`);
    assert.ok(canonicalRunnerSetting(n, String(r.hi + 1)).error, `${n} above range refused`);
  }
});

test("AUDIT_MAX_BUFFER caps the memory buffer; AUDIT_FLUSH_AT writes early once that many lines wait", async () => {
  const writes = [];
  const append = async (a) => { writes.push(a.text.trim().split("\n").length); };
  const ev = (i) => ({ at: "2026-12-15T00:00:00.000Z", tool: "t" + i, decision: "allow" });
  const a = makeAuditLog({ local: true, appendText: append, dir: "d", branch: "", maxBuffer: 100, flushAt: 0 });
  for (let i = 0; i < 150; i++) a.add([ev(i)]);
  assert.equal(a.size(), 100);
  assert.equal(a.stats().dropped, 50);
  assert.equal(writes.length, 0, "no early write without AUDIT_FLUSH_AT");
  const b = makeAuditLog({ local: true, appendText: append, dir: "d", branch: "", maxBuffer: 100, flushAt: 10 });
  for (let i = 0; i < 9; i++) b.add([ev(i)]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(writes.length, 0);
  b.add([ev(9)]);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(writes, [10]);
  assert.equal(b.size(), 0);
  assert.equal(parseRunnerSetting("AUDIT_FLUSH_AT", "").value, 0, "default off");
});
