// TODO #149: scripts/e2e-local.mjs (the platform end-to-end check) runs offline in the normal test suite, so every OS
// in local-mode.yml exercises it on each change: stdio and the localhost HTTP front, start-up to shutdown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const env = { ...process.env, MCP_GH_PAT: "not-a-real-token", E2E_READ_REPO: "" };
delete env.MCP_HTTP_PORT; delete env.MCP_KEY;

for (const mode of ["stdio", "http"]) {
  test(`e2e-local offline, ${mode}: every check passes`, { timeout: 120000 }, () => {
    const report = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "e2e-t-")), "r.json");
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "e2e-local.mjs"), "--modes", mode, "--report", report], { cwd: ROOT, env, encoding: "utf8", timeout: 110000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const s = JSON.parse(fs.readFileSync(report, "utf8"));
    assert.equal(s.fail, 0);
    assert.equal(s.live, false);
    assert.ok(s.pass >= (mode === "http" ? 11 : 8), `only ${s.pass} checks passed`);
    assert.ok(s.results.some((x) => x.name === "live reads" && x.status === "SKIP"));
  });
}
