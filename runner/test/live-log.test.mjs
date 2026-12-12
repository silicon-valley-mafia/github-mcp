import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { heartbeatConfig, liveLogConfig, heartbeatText, makeHeartbeat, liveText, tailOf, scrubAddresses, makeLiveLog } from "../live-log.mjs";

const MB = 1048576;
const mem = { heapUsed: 100 * MB, heapLimit: 2048 * MB, rss: 700 * MB, total: 16384 * MB };

test("heartbeatConfig: default 5 min, off / 0 = none, clamped 1..60", () => {
  assert.equal(heartbeatConfig({}).every_min, 5);
  assert.equal(heartbeatConfig({ HEARTBEAT_MIN: "off" }).every_min, 0);
  assert.equal(heartbeatConfig({ HEARTBEAT_MIN: "0" }).every_min, 0);
  assert.equal(heartbeatConfig({ HEARTBEAT_MIN: "500" }).every_min, 60);
  assert.equal(heartbeatConfig({ HEARTBEAT_MIN: "junk" }).every_min, 5);
});

test("heartbeatText: one short line with the evidence #194 lacked", () => {
  const t = heartbeatText({ uptimeS: 3600, mem, inFlight: 2, diskFreeMb: 20480, load: 1.234 });
  assert.equal(t, "up=60m mem=4.9% rss=700MB heap=100/2048MB ram=16384MB inflight=2 disk_free=20.0GB load=1.23");
  assert.ok(t.length <= 160);
});

test("makeHeartbeat: writes an (internal) heartbeat note to the audit and a log line", () => {
  const added = [], lines = [];
  const audit = { enabled: true, add: (e) => added.push(...e) };
  const hb = makeHeartbeat({ audit, memory: { stats: () => ({ in_flight: 1 }) }, log: (m) => lines.push(m), readMem: () => mem,
    disk: () => 1024, load: () => 0.5, t0: 0, now: () => 600000, config: { every_min: 5 } });
  hb.beat();
  assert.equal(added.length, 1);
  assert.equal(added[0].tool, "(internal)");
  assert.equal(added[0].decision, "note");
  assert.equal(added[0].area, "heartbeat");
  assert.match(added[0].msg, /^up=10m mem=4\.9% rss=700MB .* inflight=1 disk_free=1\.0GB load=0\.50$/);
  assert.match(lines[0], /^heartbeat 1970-01-01T00:10:00\.000Z: up=10m/);
  assert.equal(hb.stats().beats, 1);
  assert.equal(makeHeartbeat({ audit, config: { every_min: 0 } }).start(), false, "off = no timer");
});

test("liveLogConfig: needs LOG_KEEP_REPO, RUNNER_LOG_FILES and a numeric run id", () => {
  const ok = liveLogConfig({ LOG_KEEP_REPO: "o/logs", RUNNER_LOG_FILES: "/a,/b", GITHUB_RUN_ID: "123" });
  assert.equal(ok.enabled, true);
  assert.deepEqual(ok.files, ["/a", "/b"]);
  assert.equal(ok.every_min, 30);
  assert.equal(ok.max_bytes, 256 * 1024);
  assert.equal(liveLogConfig({ RUNNER_LOG_FILES: "/a", GITHUB_RUN_ID: "1" }).why, "LOG_KEEP_REPO not set");
  assert.equal(liveLogConfig({ LOG_KEEP_REPO: "o/l", GITHUB_RUN_ID: "1" }).why, "RUNNER_LOG_FILES not set");
  assert.equal(liveLogConfig({ LOG_KEEP_REPO: "o/l", RUNNER_LOG_FILES: "/a" }).enabled, false);
  assert.equal(liveLogConfig({ LOG_KEEP_REPO: "o/l", RUNNER_LOG_FILES: "/a", GITHUB_RUN_ID: "1", LIVE_LOG_EVERY_MIN: "off" }).every_min, 0);
});

test("tailOf / liveText: last bytes of each file from a whole line; a missing file is noted", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "live-"));
  const f = path.join(d, "agg.log");
  fs.writeFileSync(f, Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n") + "\n");
  const t = tailOf(f, 100);
  assert.match(t, /^\(\.\.\. \d+ earlier bytes\)\nline \d+\n/);
  assert.match(t, /line 199\n$/);
  const all = liveText([f, path.join(d, "nope.log")], 4096, { now: () => new Date(0) });
  assert.match(all, /===== agg\.log =====/);
  assert.match(all, /===== nope\.log =====\n\(not readable: ENOENT\)/);
  fs.rmSync(d, { recursive: true, force: true });
});

test("scrubAddresses: tunnel / Worker addresses go, github.com links stay", () => {
  assert.equal(scrubAddresses("tunnel https://abc-def.trycloudflare.com up, worker https://x.workers.dev/mcp, see https://github.com/o/r/actions"),
    "tunnel <address> up, worker <address> see https://github.com/o/r/actions");
});

test("makeLiveLog: one file per run, secrets and addresses scrubbed, failures counted (never thrown)", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "live-"));
  const f = path.join(d, "runner-console.log");
  fs.writeFileSync(f, "[00:00:01 +1s] servers up\ntoken ghp_SECRETSECRETSECRETSECRET at https://q.trycloudflare.com\n");
  const commits = [];
  const config = liveLogConfig({ LOG_KEEP_REPO: "o/logs", RUNNER_LOG_FILES: f, GITHUB_RUN_ID: "48853465512" });
  const ll = makeLiveLog({ config, gh: async () => ({ data: { default_branch: "main" } }), commit: async (c) => { commits.push(c); },
    redact: (s) => s.split("ghp_SECRETSECRETSECRETSECRET").join("[redacted: server secret]"), now: () => new Date("2026-12-11T21:40:00Z") });
  const r = await ll.upload("timer");
  assert.equal(r.ok, true);
  assert.equal(commits[0].branch, "main");
  assert.equal(commits[0].files[0].path, "runner-logs/2026-12/live/run-48853465512.txt");
  const text = commits[0].files[0].bytes.toString("utf8");
  assert.match(text, /servers up/);
  assert.doesNotMatch(text, /ghp_SECRET|trycloudflare/);
  assert.match(commits[0].message, /run 48853465512 \(timer\)/);
  await ll.upload("stop");
  assert.equal(commits[1].files[0].path, commits[0].files[0].path, "same file replaced, not a new one");
  const bad = makeLiveLog({ config, gh: async () => ({ data: {} }), commit: async () => { throw new Error("409 conflict"); }, now: () => new Date() });
  assert.deepEqual(await bad.upload("stop"), { ok: false, error: "409 conflict" });
  assert.equal(bad.stats().failures, 1);
  const off = makeLiveLog({ config: liveLogConfig({}), gh: async () => { throw new Error("no"); }, commit: async () => {} });
  assert.deepEqual(await off.upload(), { skipped: "LOG_KEEP_REPO not set" });
  fs.rmSync(d, { recursive: true, force: true });
});
