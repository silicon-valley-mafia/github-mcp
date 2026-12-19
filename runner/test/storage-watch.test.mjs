// #162 step 1: repository size watch.
import test from "node:test";
import assert from "node:assert/strict";
import { storageConfig, storageLevel, makeStorageWatch } from "../storage-watch.mjs";

test("storageConfig: audit + log-keeper repos, same repo listed once with both roles, bounds, off", () => {
  const c = storageConfig({ AUDIT_LOG_REPO: "me/logs", LOG_KEEP_REPO: "me/arts" });
  assert.deepEqual(c.repos.map((r) => [r.owner + "/" + r.repo, r.roles]), [["me/logs", ["audit log"]], ["me/arts", ["runner logs","housekeeping","pc_inbox"]]]);
  assert.equal(c.warn_mb, 800); assert.equal(c.full_mb, 1000);
  const same = storageConfig({ AUDIT_LOG_REPO: "me/logs", LOG_KEEP_REPO: "ME/Logs" });
  assert.deepEqual(same.repos.map((r) => r.roles), [["audit log", "runner logs","housekeeping","pc_inbox"]]);
  assert.equal(storageConfig({}).repos.length, 0);
  assert.equal(storageConfig({ AUDIT_LOG_REPO: "not a repo" }).repos.length, 0);
  const b = storageConfig({ STORAGE_WARN_MB: "2000", STORAGE_FULL_MB: "1500" });
  assert.equal(b.warn_mb, 1500, "warn never above full");
  assert.equal(storageConfig({ STORAGE_WATCH: "off" }).off, true);
});

test("storageLevel: ok / warn / full in KB", () => {
  const c = { warn_mb: 800, full_mb: 1000 };
  assert.equal(storageLevel(10475, c), "ok");
  assert.equal(storageLevel(800 * 1024, c), "warn");
  assert.equal(storageLevel(1000 * 1024, c), "full");
});

test("watch: reads each repo once per check, reports MB + level, keeps errors per repo, logs level changes", async () => {
  const sizes = { "/repos/me/logs": 900 * 1024, "/repos/me/arts": 5000 };
  const calls = []; const logs = [];
  const gh = async (m, p) => { calls.push(p); if (p === "/repos/me/boom") throw new Error("HTTP 500"); return { data: { size: sizes[p] } }; };
  const w = makeStorageWatch({ gh, config: storageConfig({ AUDIT_LOG_REPO: "me/logs", LOG_KEEP_REPO: "me/arts" }), log: (m) => logs.push(m), now: () => 0 });
  assert.equal(w.stats().repos[0].level, "unchecked");
  const s = await w.check();
  assert.deepEqual(s.repos.map((r) => [r.repo, r.level, r.size_mb]), [["me/logs", "warn", 900], ["me/arts", "ok", 4.9]]);
  assert.equal(calls.length, 2);
  assert.equal(logs.length, 1); assert.match(logs[0], /me\/logs .*900 MB - warn/);
  await w.check();
  assert.equal(logs.length, 1, "same level is not logged again");
  const e = makeStorageWatch({ gh, config: storageConfig({ AUDIT_LOG_REPO: "me/boom" }) });
  const es = await e.check();
  assert.match(es.repos[0].error, /500/);
  const off = makeStorageWatch({ gh: async () => assert.fail("no calls when off"), config: storageConfig({ AUDIT_LOG_REPO: "me/logs", STORAGE_WATCH: "off" }) });
  assert.equal((await off.check()).off, true);
});

test("admin page alerts (#162): warn / full / check error from the runner status; ok repos are quiet", async () => {
  const { adminAlerts } = await import("../../worker/src/admin-status.js");
  const storage = { warn_mb: 800, full_mb: 1000, repos: [
    { repo: "me/logs", roles: ["audit log"], size_mb: 850, level: "warn" },
    { repo: "me/arts", roles: ["runner logs"], size_mb: 1020, level: "full" },
    { repo: "me/ok", roles: ["audit log"], size_mb: 10, level: "ok" },
    { repo: "me/err", roles: ["runner logs"], level: "unchecked", error: "HTTP 500" },
  ] };
  const a = adminAlerts({ live: { storage } }).map((x) => `${x.level}: ${x.text}`);
  assert.ok(a.some((t) => /^warn: me\/logs \(audit log\) is 850 MB of 1000 MB/.test(t)), a.join("\n"));
  assert.ok(a.some((t) => /^warn: me\/arts \(runner logs\) is 1020 MB - at or past the 1000 MB rollover point/.test(t)));
  assert.ok(a.some((t) => /^info: size check of me\/err .*HTTP 500/.test(t)));
  assert.ok(!a.some((t) => /me\/ok/.test(t)));
  assert.deepEqual(adminAlerts({ live: {} }), []);
});
