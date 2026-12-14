import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Owner 2026-12-02: "what if I want to upload more" -> limits can go far higher or "off", set by repo variable or the
// admin page; invalid values are reported, not silently ignored. Rules live in worker/src/runner-settings.js.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-us2-"));
process.env.UPLOAD_DIR = ROOT;
const S = await import("../upload-store.mjs");
const R = await import("../../worker/src/runner-settings.js");
const yml = fs.readFileSync(new URL("../../.github/workflows/runner.yml", import.meta.url), "utf8");

test("ceilings raised; off = no limit; 0 free-disk floor allowed", () => {
  assert.deepEqual(S.uploadConfig({ UPLOAD_MAX_OPEN: "1000000", UPLOAD_MAX_TOTAL_MB: "10000000", UPLOAD_IDLE_MS: "604800000", UPLOAD_MIN_FREE_MB: "0" }),
    { idleMs: 604800000, maxOpen: 1000000, maxTotalMb: 10000000, minFreeMb: 0 });
  assert.deepEqual(S.uploadConfig({ UPLOAD_MAX_OPEN: "off", UPLOAD_MAX_TOTAL_MB: "Unlimited", UPLOAD_IDLE_MS: "none", UPLOAD_MIN_FREE_MB: "off" }),
    { idleMs: Infinity, maxOpen: Infinity, maxTotalMb: Infinity, minFreeMb: 0 });
});

test("invalid values fall back to the default AND are reported in server_info uploads.config_warnings", () => {
  const env = { UPLOAD_MAX_OPEN: "50000000", UPLOAD_MAX_TOTAL_MB: "lots", UPLOAD_IDLE_MS: "1.5" };
  const c = S.uploadConfig(env);
  assert.equal(c.maxOpen, 50);
  assert.equal(c.maxTotalMb, 2000);
  assert.equal(c.idleMs, 3600000);
  const st = S.uploadStats(ROOT, env);
  assert.equal(st.config_warnings.length, 3);
  assert.match(st.config_warnings.join(" | "), /UPLOAD_MAX_OPEN: 50000000 is outside 1\.\.1000000/);
  assert.match(st.config_warnings.join(" | "), /UPLOAD_MAX_TOTAL_MB: "lots" is not a whole number/);
  assert.deepEqual(S.uploadStats(ROOT, {}).config_warnings, []);
});

test("off limits: many uploads and no idle expiry; stats show 'off'", () => {
  const env = { UPLOAD_MAX_OPEN: "off", UPLOAD_MAX_TOTAL_MB: "off", UPLOAD_IDLE_MS: "off", UPLOAD_MIN_FREE_MB: "0" };
  for (let i = 0; i < 60; i++) {
    S.checkUploadPiece(ROOT, { isNew: true, addBytes: 10, env });
    const d = path.join(ROOT, (i.toString(16).padStart(2, "0")).repeat(8));
    fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, "0"), "x");
    const old = new Date(Date.now() - 30 * 24 * 3600000); fs.utimesSync(d, old, old);
  }
  assert.equal(S.sweepUploads(ROOT, { env }), 0, "idle off: nothing deleted");
  const st = S.uploadStats(ROOT, env);
  assert.equal(st.open, 60);
  assert.equal(st.max_open, "off");
  assert.equal(st.max_total_mb, "off");
  assert.equal(st.idle_minutes, "off");
  assert.equal(S.sweepUploads(ROOT, { env: {} }), 60, "back to the default 60 min: all old ones go");
});

test("free-disk floor 0 never calls statfs-based refusal", () => {
  const statfs = () => ({ bavail: 1, bsize: 1048576 }); // 1 MB free
  assert.doesNotThrow(() => S.checkUploadPiece(ROOT, { isNew: true, addBytes: 5 * 1048576, statfs, env: { UPLOAD_MIN_FREE_MB: "0" } }));
  assert.throws(() => S.checkUploadPiece(ROOT, { isNew: true, addBytes: 5 * 1048576, statfs, env: {} }), /under 256 MB free/);
});

test("every runner setting is passed by runner.yml and canonicalised the same way the admin page stores it", () => {
  for (const n of R.RUNNER_SETTING_NAMES.filter((x) => !R.WORKER_SCOPED_SETTINGS.includes(x) && !R.WORKFLOW_SCOPED_SETTINGS.includes(x))) assert.match(yml, new RegExp(`${n}: \\$\\{\\{ vars\\.${n} \\}\\}`), n);
  assert.deepEqual(R.canonicalRunnerSetting("UPLOAD_MAX_OPEN", " 500 "), { value: "500" });
  assert.deepEqual(R.canonicalRunnerSetting("UPLOAD_MAX_OPEN", "UNLIMITED"), { value: "off" });
  assert.deepEqual(R.canonicalRunnerSetting("UPLOAD_MAX_OPEN", ""), { value: "" });
  assert.match(R.canonicalRunnerSetting("UPLOAD_MAX_OPEN", "-1").error, /not a whole number/);
});
