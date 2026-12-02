// custom GitHub MCP - keeps runner/server.mjs alive across planned memory restarts (TODO-6 #79 part 6).
// run.sh starts THIS file. It runs server.mjs as a child (with --expose-gc so the memory guard can force a GC).
// Child exits with 75 (memory-guard.mjs RESTART_EXIT_CODE) -> started again at once, same port, so the tunnel and the
// Worker registration stay valid; uploads on disk survive, in-memory state (idempotency keys, git sessions, queue)
// does not. At most SUPERVISE_MAX_RESTARTS (default 5) per runner; then exit 1 so the run ends red and visible.
// Any other exit ends the supervisor with the same code. SIGTERM / SIGINT are passed to the child (it flushes the
// audit log) and the supervisor exits when the child does.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RESTART_EXIT_CODE } from "./memory-guard.mjs";

export async function supervise({ start, maxRestarts = 5, log = (m) => console.log(m), signals = process }) {
  let restarts = 0, stopping = false, child = null;
  const forward = (sig) => { stopping = true; if (child) { try { child.kill(sig); } catch {} } };
  const onTerm = () => forward("SIGTERM"), onInt = () => forward("SIGINT");
  signals.on("SIGTERM", onTerm);
  signals.on("SIGINT", onInt);
  try {
    for (;;) {
      child = start(restarts);
      const code = await new Promise((resolve) => child.on("exit", (c, s) => resolve(c === null ? (s ? 128 : 1) : c)));
      child = null;
      if (stopping) return 0;
      if (code !== RESTART_EXIT_CODE) return code;
      if (restarts >= maxRestarts) { log(`runner server asked for restart #${restarts + 1}, over SUPERVISE_MAX_RESTARTS=${maxRestarts}; stopping`); return 1; }
      restarts++;
      log(`runner server restarted to free memory (restart ${restarts}/${maxRestarts})`);
    }
  } finally {
    signals.off("SIGTERM", onTerm);
    signals.off("SIGINT", onInt);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = path.join(path.dirname(fileURLToPath(import.meta.url)), "server.mjs");
  const n = Number(process.env.SUPERVISE_MAX_RESTARTS);
  const maxRestarts = Number.isInteger(n) && n >= 0 && n <= 50 ? n : 5;
  const start = (restarts) => spawn(process.execPath, ["--expose-gc", server], { stdio: "inherit", env: { ...process.env, RUNNER_RESTARTS: String(restarts) } });
  supervise({ start, maxRestarts }).then((code) => process.exit(code), () => process.exit(1));
}
