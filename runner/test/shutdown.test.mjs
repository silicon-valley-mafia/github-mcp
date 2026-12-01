// Runner shutdown (0.8.8): the last audit flush gets a configurable window (was a fixed 8 s), and run.sh waits
// for the server, exits non-zero when the tunnel/server died, and removes the upload folder.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shutdownMs } from "../server.mjs";

test("shutdownMs: default 20 s, valid range 1-60 s, junk falls back", () => {
  assert.equal(shutdownMs({}), 20000);
  assert.equal(shutdownMs({ AUDIT_SHUTDOWN_MS: "" }), 20000);
  assert.equal(shutdownMs({ AUDIT_SHUTDOWN_MS: "30000" }), 30000);
  assert.equal(shutdownMs({ AUDIT_SHUTDOWN_MS: "500" }), 20000);
  assert.equal(shutdownMs({ AUDIT_SHUTDOWN_MS: "999999" }), 20000);
  assert.equal(shutdownMs({ AUDIT_SHUTDOWN_MS: "abc" }), 20000);
});

test("run.sh: waits for the server, keeps the exit code, cleans uploads, failures exit 1", () => {
  const sh = readFileSync(new URL("../run.sh", import.meta.url), "utf8");
  assert.match(sh, /AGG_PID=\$!/, "server pid captured");
  assert.match(sh, /stop_server\(\)/);
  assert.match(sh, /kill -TERM "\$AGG_PID"/);
  assert.match(sh, /rm -rf "\$\{UPLOAD_DIR:-\/tmp\/custom-mcp-uploads\}"/);
  assert.match(sh, /exit "\$rc"/);
  assert.match(sh, /tunnel process ended"; STOP_RC=1/);
  assert.match(sh, /exit "\$STOP_RC"/);
  assert.doesNotMatch(sh, /\nexit 0\s*$/, "no unconditional exit 0 at the end");
  // cancel (0.8.9): signals end the wait at once and leave through the EXIT trap; no plain long sleeps in the loop
  assert.match(sh, /trap on_signal INT TERM/);
  assert.match(sh, /nap\(\) \{ sleep "\$1" & wait \$!/);
  assert.match(sh, /while true; do\n  nap 20\n/);
  assert.doesNotMatch(sh, /^\s*sleep 20\s*$/m);
  assert.ok(sh.indexOf("nap() {") < sh.indexOf("nap 20"), "nap defined before first use");
  assert.match(sh, /trap '' INT TERM/, "clean-up not cut short by GitHub's follow-up SIGTERM");
  // order inside cleanup: unregister before stop_server (the Worker stops routing first), uploads removed last
  const c = sh.slice(sh.indexOf("cleanup() {"));
  assert.ok(c.indexOf("unregister") < c.indexOf("stop_server") && c.indexOf("stop_server") < c.indexOf("rm -rf"));
});
