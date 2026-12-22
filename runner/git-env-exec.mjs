// TODO 376b step 2: runs AS the separate git user (sudo -n -u <user> -- node git-env-exec.mjs). The runner sends one
// JSON object on stdin: { args, env, cwd, timeoutMs, store? }. The optional credential file is created as this
// user, not passed on to Git via environment or argv. No environment preservation is needed. Output and exit
// code pass straight through; the timeout kills git here, as the same user. runner/git-user.sh installs this file
// root-owned to /usr/local/lib/mcp-git/.
import { installStore, removeStore } from './git-credential.mjs';
import { spawn } from "node:child_process";

const MAX_IN = 1 << 20;
let buf = "";
const fail = (m, code = 126) => { process.stderr.write(`git-env-exec: ${m}\n`); process.exit(code); };
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { buf += d; if (buf.length > MAX_IN) fail("input too large"); });
process.stdin.on("end", () => {
  let j;
  try { j = JSON.parse(buf); } catch { fail("input is not JSON"); }
  if (!j || !Array.isArray(j.args) || j.args.some((a) => typeof a !== "string" || a.includes("\0"))) fail("args must be a list of strings");
  const env = {};
  for (const [k, v] of Object.entries(j.env && typeof j.env === "object" ? j.env : {})) if (typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = v;
  const ms = Number.isFinite(Number(j.timeoutMs)) ? Math.min(Math.max(Number(j.timeoutMs), 1000), 6 * 3600000) : 100000;
  if (j.store) {
    try { installStore(j.store); } catch { fail('credential setup failed'); }
    process.once('exit',()=>{ try { removeStore(j.store.file); } catch { /* parent also removes it */ } });
  }
  const detached=process.platform!=='win32';
  const p = spawn("git", j.args, { cwd: typeof j.cwd === "string" && j.cwd ? j.cwd : "/", env, detached, stdio: ["ignore", "inherit", "inherit"] });
  const t = setTimeout(() => {
    process.stderr.write(`\n[stopped after ${ms} ms]`);
    if(detached && p.pid)try {process.kill(-p.pid,'SIGKILL');return} catch {}
    p.kill('SIGKILL');
  }, ms);
  p.on("error", (e) => { clearTimeout(t); fail(e.message, 127); });
  p.on("close", (code) => { clearTimeout(t); process.exit(code === null ? 137 : code); });
});
