// custom GitHub MCP - run_command (TODO-6 #85; owner rulings 2026-12-01: "own machine / VM only", built into
// github-mcp itself, multi-platform). Runs ONE program on the computer this server runs on.
//
// Safety, all enforced here (not only in the docs):
//   * OFF unless RUN_COMMAND=on, and only in local mode (runner/local.mjs). It is never offered on a GitHub-hosted
//     runner: GitHub's terms do not allow using hosted runners as a general compute service.
//   * Only programs named in RUN_COMMAND_ALLOW (comma separated, e.g. "npm,node,python,make"; "*" = anything).
//   * No shell: the program gets its arguments as a list, so ; | && $( ) are plain text. (To use a shell anyway, allow
//     "bash" / "cmd" / "pwsh" explicitly.)
//   * Working folder must stay inside RUN_COMMAND_DIR (default: the folder the server was started in).
//   * Minimal environment: PATH + OS basics + HOME (+ RUN_COMMAND_ENV names you list). Never the GitHub token or any
//     other secret of this server.
//   * Time limit (default 60 s, max 600 s) and output cap (default 200,000 characters per stream).
//   * Every call is in the audit log (tool, folder, exit code; not the arguments' contents beyond the program name).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { childEnvBase, envGet } from "./paths.mjs";
import {SECRET_ENV,ownSecrets} from './redact.mjs';

export const RUN_COMMAND_TOOL = {
  name: "run_command",
  description:
    "Run ONE program on the computer this MCP server runs on (local mode only, switched on by its owner). Give the " +
    "program and its arguments as a list - there is no shell, so pipes, ; and && are not interpreted. Only programs the " +
    "owner allowed (see server_info.run_command.allow) can run, inside the owner's folder, with a time limit. Programs can still read HOME. Returns " +
    "exit_code, stdout, stderr. Example: {\"command\":\"npm\",\"args\":[\"test\"],\"cwd\":\"my-project\"}.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Program name, e.g. node, npm, python, git, make" },
      args: { type: "array", items: { type: "string" }, description: "Arguments, one per item" },
      cwd: { type: "string", description: "Working folder, relative to the allowed folder (default: the allowed folder itself)" },
      stdin_text: { type: "string", description: "Text sent to the program's standard input" },
      timeout_seconds: { type: "number", description: "Stop the program after this many seconds (default 60, max 600)" },
    },
    required: ["command"],
    additionalProperties: false,
  },
};

const num = (v, def, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : def; };

// -> { enabled, reason, allow: [...] | "*", dir, timeoutMs, maxChars, envNames }
export function runCommandConfig(env = process.env, cwd = process.cwd()) {
  const on = String(env.RUN_COMMAND || "").trim().toLowerCase() === "on";
  const allowRaw = String(env.RUN_COMMAND_ALLOW || "").trim();
  const allow = allowRaw === "*" ? "*" : allowRaw.split(/[\s,]+/).filter(Boolean);
  const cfg = {
    enabled: false, reason: null, allow,
    dir: path.resolve(String(env.RUN_COMMAND_DIR || "").trim() || cwd),
    timeoutMs: num(env.RUN_COMMAND_TIMEOUT_S, 60, 1, 600) * 1000,
    maxChars: num(env.RUN_COMMAND_MAX_CHARS, 200000, 1000, 5000000),
    envNames: String(env.RUN_COMMAND_ENV || "").split(/[\s,]+/).filter(Boolean),
  };
  if (!on) cfg.reason = "off (owner: set RUN_COMMAND=on)";
  else if (env.MCP_MODE !== "local") cfg.reason = "only available in local mode (runner/local.mjs)";
  else if (String(env.GITHUB_ACTIONS || "") === "true" && String(env.RUNNER_ENVIRONMENT || "") !== "self-hosted")
    cfg.reason = "refused on a GitHub-hosted runner";
  else if (env.MCP_TRANSPORT === "http" && String(env.RUN_COMMAND_HTTP || "").trim().toLowerCase() !== "on")
    cfg.reason = "off in HTTP mode: callers may be remote (owner: also set RUN_COMMAND_HTTP=on)";
  else if (allow !== "*" && !allow.length) cfg.reason = "no programs allowed (owner: set RUN_COMMAND_ALLOW, e.g. npm,node,python)";
  else if (!fs.existsSync(cfg.dir) || !fs.statSync(cfg.dir).isDirectory()) cfg.reason = `RUN_COMMAND_DIR ${cfg.dir} is not a folder`;
  else cfg.enabled = true;
  return cfg;
}

// Program name as written in the allow list: base name, lower case, without .exe/.cmd/.bat on Windows.
export function programKey(command, platform = process.platform) {
  let b = String(command || "").split(/[\\/]/).pop();
  if (platform === "win32") b = b.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
  return b;
}

// Folder inside root (after resolving symbolic links), or an error text.
export function resolveCwd(root, rel) {
  const r = String(rel ?? "").trim();
  if (path.isAbsolute(r) || /^[A-Za-z]:/.test(r)) return { error: "cwd must be relative to the allowed folder" };
  const full = path.resolve(root, r || ".");
  let real, realRoot;
  try { real = fs.realpathSync(full); realRoot = fs.realpathSync(root); } catch { return { error: `cwd ${r || "."} does not exist` }; }
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return { error: "cwd leaves the allowed folder" };
  if (!fs.statSync(real).isDirectory()) return { error: `cwd ${r} is not a folder` };
  // rel is measured from the REAL root too (macOS: /var is a link to /private/var)
  return { dir: real, rel: path.relative(realRoot, real) || "." };
}

function cap(s, max) {
  return s.length <= max ? { text: s, truncated: false } : { text: s.slice(0, max) + `\n[cut: ${s.length - max} more characters]`, truncated: true };
}

export function makeRunCommand({ env = process.env, cwd = process.cwd(), platform = process.platform, spawnImpl = spawn, secrets=()=>[] } = {}) {
  const cfg = runCommandConfig(env, cwd);
  const dirs=childEnvBase(env,platform).PATH.split(path.delimiter).filter(Boolean).map(d=>path.resolve(cwd,d));
  const programs=new Map();
  function resolve(command){
    if(programs.has(command))return programs.get(command);
    const names=platform==='win32' && !/\.(exe|com|bat|cmd)$/i.test(command)?[command+'.exe',command+'.com',command]:[command];
    for(const dir of dirs)for(const name of names){
      const file=path.join(dir,name);
      try{
        if(!fs.statSync(file).isFile())continue;
        fs.accessSync(file,fs.constants.X_OK);
        programs.set(command,file);
        return file;
      }catch{}
    }
  }
  if(cfg.enabled && cfg.allow!=='*')for(const name of cfg.allow)resolve(name);
  const stats = { calls: 0, refused: 0, timed_out: 0, failed: 0 };
  const refuse = (m) => { stats.refused++; const e = new Error(`${m}. Nothing was run.`); e.refused = true; throw e; };

  async function run_command(a = {}) {
    if (!cfg.enabled) refuse(`run_command is ${cfg.reason}`);
    const command = String(a.command || "").trim();
    if (!command) refuse("command is required");
    if (/[\\/]/.test(command)) refuse("give the program name only (found on PATH), not a path");
    const key = programKey(command, platform);
    if (cfg.allow !== "*" && !cfg.allow.map((x) => programKey(x, platform)).includes(key)) {
      refuse(`program "${key}" is not allowed (allowed: ${cfg.allow.join(", ")})`);
    }
    const args = a.args === undefined ? [] : a.args;
    if (!Array.isArray(args) || args.some((x) => typeof x !== "string") || args.length > 200) refuse("args must be a list of up to 200 strings");
    const where = resolveCwd(cfg.dir, a.cwd);
    if (where.error) refuse(where.error);
    const timeoutMs = a.timeout_seconds === undefined ? cfg.timeoutMs : num(a.timeout_seconds, NaN, 1, 600) * 1000;
    if (!Number.isFinite(timeoutMs)) refuse("timeout_seconds must be 1..600");

    const childEnv = { ...childEnvBase(env, platform), HOME: envGet(env, "HOME") || os.homedir() };
    if (platform === "win32") { const up = envGet(env, "USERPROFILE"); if (up) childEnv.USERPROFILE = up; }
    for (const n of cfg.envNames) { const v = envGet(env, n); if (v !== undefined && !/^(MCP_|GH_|GITHUB_|RUNNER_KEY|AUDIT_LOG_TOKEN|RESERVE_PAT|EXTRA_GH_PATS)/i.test(n)) childEnv[n] = v; }

    const current=secrets();
    const hidden=new Set([...ownSecrets(env,()=>current),...current]);
    for(const line of String(env.EXTRA_GH_PATS||'').split(/\r?\n/)){
      const m=/^\s*[^=\s#]+\s*=\s*([^,\s]+)/.exec(line);
      if(m)hidden.add(m[1]);
    }
    for(const k of [...SECRET_ENV,'GITHUB_PERSONAL_ACCESS_TOKEN','ADMIN_MASTER_PASSWORD','EXTRA_GH_PATS']){
      const v=envGet(env,k);
      if(v){hidden.add(v);hidden.add(v.trim())}
    }
    for(const k of String(env.MCP_KEY||'').split(/[\s,]+/))if(k)hidden.add(k);
    for(const k of Object.keys(childEnv))if(hidden.has(childEnv[k]))delete childEnv[k];
    stats.calls++;
    const executable=resolve(command);
    if(!executable){stats.failed++;return {ran:false,error:`${command} not found on PATH`}}
    const t0 = Date.now();
    return await new Promise((resolve) => {
      let out = "", err = "", killed = false, settled = false;
      let p;
      try {
        // detached on POSIX: own process group, so a timeout stops the program AND anything it started.
        p = spawnImpl(executable, args, { cwd: where.dir, env: childEnv, stdio: ["pipe", "pipe", "pipe"], shell: false,
          windowsHide: true, detached: platform !== "win32" });
      } catch (e) {
        stats.failed++;
        resolve({ ran: false, error: String(e.message || e).slice(0, 300) });
        return;
      }
      const stop = () => {
        killed = true;
        try {
          if (platform === "win32") spawnImpl("taskkill", ["/pid", String(p.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
          else process.kill(-p.pid, "SIGKILL");
        } catch { try { p.kill("SIGKILL"); } catch {} }
      };
      const timer = setTimeout(stop, timeoutMs);
      // bug hunt 2026-12-13: keep UTF-8 characters split across chunks whole (fakes in tests may lack setEncoding)
      if (p.stdout && p.stdout.setEncoding) p.stdout.setEncoding("utf8");
      if (p.stderr && p.stderr.setEncoding) p.stderr.setEncoding("utf8");
      p.stdout.on("data", (c) => { if (out.length <= cfg.maxChars) out += c; });
      p.stderr.on("data", (c) => { if (err.length <= cfg.maxChars) err += c; });
      p.on("error", (e) => {
        if (settled) return; settled = true; clearTimeout(timer); stats.failed++;
        const hint = e.code === "ENOENT" ? ` (is "${command}" installed and on PATH?)` : platform === "win32" && e.code === "EINVAL"
          ? ` (Windows: .cmd/.bat programs need a shell - allow "cmd" and run ["cmd","/c",...])` : "";
        resolve({ ran: false, error: `${String(e.message || e).slice(0, 300)}${hint}` });
      });
      p.on("close", (code, signal) => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (killed) stats.timed_out++;
        const o = cap(out, cfg.maxChars), e2 = cap(err, cfg.maxChars);
        resolve({
          ran: true, command: key, cwd: where.rel, exit_code: code,
          ...(signal ? { signal } : {}), ...(killed ? { timed_out: true, note: `stopped after ${timeoutMs / 1000} s` } : {}),
          duration_ms: Date.now() - t0, stdout: o.text, stderr: e2.text,
          ...(o.truncated || e2.truncated ? { truncated: true } : {}),
        });
      });
      try { p.stdin.end(a.stdin_text === undefined ? "" : String(a.stdin_text)); } catch {}
    });
  }

  return {
    enabled: cfg.enabled,
    tool: RUN_COMMAND_TOOL,
    tools: { run_command },
    stats: () => ({ enabled: cfg.enabled, ...(cfg.enabled ? {} : { reason: cfg.reason }), allow: cfg.allow, dir: cfg.dir,
      timeout_s: cfg.timeoutMs / 1000, max_chars: cfg.maxChars, env_passed: cfg.envNames, ...stats }),
  };
}
