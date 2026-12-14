// TODO 376b O1 (gaOA01 review, 2026-12-14): run.sh's watchdog stopped the whole job on ONE missed /status poll, even
// while supervise.mjs was restarting the server child on purpose. The status_check block (between the markers in
// run.sh) is run here in real bash with a fake curl / jq.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const sh = readFileSync(join(here, "..", "run.sh"), "utf8");
const block = sh.slice(sh.indexOf("# >>> status-check"), sh.indexOf("# <<< status-check"));

function run(misses, answers, calls) {
  const d = mkdtempSync(join(tmpdir(), "gj-"));
  try {
    writeFileSync(join(d, "seq"), answers.join("\n") + "\n");
    writeFileSync(join(d, "cnt"), "0");
    const script = [
      misses === null ? "unset STATUS_MISSES" : `STATUS_MISSES='${misses}'`,
      `SEQ='${join(d, "seq")}'; CNT='${join(d, "cnt")}'; RUNNER_KEY=k; AGG_PORT=1`,
      'curl() { local c; c=$(cat "$CNT"); c=$((c+1)); echo "$c" > "$CNT"; sed -n "${c}p" "$SEQ"; }',
      "jq() { cat; }",
      block,
      `out=""; for i in $(seq 1 ${calls}); do status_check; out="$out $?:$MISSED:$IDLE"; done; echo $out`,
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  } finally { rmSync(d, { recursive: true, force: true }); }
}

const skip = process.platform === "win32";
test("status_check: misses below STATUS_MISSES are retried, an answer resets the count, the 3rd miss in a row gives up", { skip }, () => {
  assert.ok(block.length > 100, "markers found in run.sh");
  assert.equal(run(null, ["5", "", "", "7", "", "", ""], 7), "0:0:5 1:1: 1:2: 0:0:7 1:1: 1:2: 2:3:");
});
test("status_check: STATUS_MISSES=1 restores the old behaviour; junk falls back to 3, 0 to 1", { skip }, () => {
  assert.equal(run("1", ["", ""], 1), "2:1:");
  assert.equal(run("x", ["", "", ""], 3), "1:1: 1:2: 2:3:");
  assert.equal(run("0", [""], 1), "2:1:");
});
test("run.sh loop uses status_check and stops only after the limit", () => {
  assert.match(sh, /status_check; SC=\$\?/);
  assert.match(sh, /if \[ "\$SC" = 2 \]; then log "ERROR: runner server not answering/);
  assert.doesNotMatch(sh, /\[ -n "\$idle" \] \|\| \{ log "ERROR: runner server not answering"/);
});
