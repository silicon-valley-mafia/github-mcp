// Live 2026-12-09 07:43 UTC (run 48240499822): the Worker dropped a healthy runner after one failed forward; the runner
// registered only at start, so it sat unused for 15 min holding its slot while wake runs queued behind it. run.sh now
// registers again when the Worker shows no runner in its role. This runs the real run.sh functions with stubs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const sh = fs.readFileSync(new URL("../run.sh", import.meta.url), "utf8");
const start = sh.indexOf("DROPPED=0\nreplaced() {");
const end = sh.indexOf("\n}\n", sh.indexOf("reregister_if_dropped() {")) + 3;
const funcs = sh.slice(start, end);

function run(health, { handed = 0, regCode = 200, runId = "7", hkey = "runner" } = {}) {
  const script = `
set -u
log() { echo "LOG: $*"; }
curl() { printf '%s' "$HEALTH"; }
register_once() { echo "REGISTER"; code=$REG_CODE; }
RUNNER_KEY=k; WORKER_URL=https://w; RUN_ID=${runId}; HKEY=${hkey}; HANDED=${handed}; NEW_RUN=""
${funcs}
if replaced; then echo "REPLACED $NEW_RUN"; fi
reregister_if_dropped
if [ "$REG_CODE" = 200 ]; then reregister_if_dropped; fi
echo "DROPPED=$DROPPED REREGISTERED=$REREGISTERED"
`;
  const r = spawnSync("bash", ["-c", script], { env: { ...process.env, HEALTH: health, REG_CODE: String(regCode) }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test("extracted the run.sh functions", () => {
  assert.ok(start > 0 && end > start, "functions found in run.sh");
  assert.match(sh, /\n  reregister_if_dropped\n/, "called in the watchdog loop");
});

test("Worker shows no runner: register again; still this runner: nothing; another run: hand-over path", () => {
  let out = run(JSON.stringify({ ok: true, runner: "sleeping", runner_run_id: null }));
  assert.match(out, /REGISTER\n/);
  assert.match(out, /registered again \(1 so far\)/);
  assert.match(out, /DROPPED=0 REREGISTERED=1/);
  assert.equal(out.match(/^REGISTER$/gm)?.length, 1, 'no repeat before the next health check');
  out = run(JSON.stringify({ ok: true, runner: "up", runner_run_id: "7" }));
  assert.doesNotMatch(out, /REGISTER\n/);
  assert.match(out, /DROPPED=0/);
  out = run(JSON.stringify({ ok: true, runner: "up", runner_run_id: "9" }));
  assert.match(out, /REPLACED 9/);
  assert.doesNotMatch(out, /REGISTER\n/);
});

test("no answer / not JSON / handing over / role b: never re-register by mistake; failed attempt is logged", () => {
  for (const h of ["", "<html>error</html>", JSON.stringify({ ok: false })]) {
    assert.doesNotMatch(run(h), /REGISTER\n/, `health ${JSON.stringify(h)}`);
  }
  assert.doesNotMatch(run(JSON.stringify({ ok: true, runner_run_id: null }), { handed: 1 }), /REGISTER\n/, "during a hand-over");
  assert.doesNotMatch(run(JSON.stringify({ ok: true, runner_run_id: null, runner_b_run_id: "7" }), { hkey: "runner_b" }), /REGISTER\n/, "role b reads its own key");
  assert.match(run(JSON.stringify({ ok: true, runner_b_run_id: null }), { hkey: "runner_b" }), /REGISTER\n/);
  assert.match(run(JSON.stringify({ ok: true, runner_run_id: null }), { regCode: 502 }), /registering again failed \(HTTP 502\)/);
});
