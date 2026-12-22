// custom GitHub MCP - where the runner keeps things (TODO-6 #82 step 1; owner ruling 2026-12-03: "in the event this
// mcp server is run locally it should have an option to turn off the logging or change paths").
// Defaults keep today's GitHub-runner behaviour exactly (Linux: /tmp, RUNNER_TEMP); every location can be changed with
// an environment variable, and Windows / macOS get their own OS defaults.
//   MCP_SCRATCH_DIR  temporary work folders (git sessions, gh CLI, big-file pushes). Default: RUNNER_TEMP, else the
//                    OS temp folder (/tmp on Linux and macOS, %TEMP% on Windows).
//   UPLOAD_DIR       upload_chunk pieces. Default: <MCP_SCRATCH_DIR>/custom-mcp-uploads when MCP_SCRATCH_DIR is set,
//                    else <OS temp folder>/custom-mcp-uploads.
//   MCP_DATA_DIR     files that should outlive a restart (the local audit log). Default per OS: Windows
//                    %LOCALAPPDATA%\github-mcp; macOS ~/Library/Application Support/github-mcp; others
//                    $XDG_STATE_HOME/github-mcp or ~/.local/state/github-mcp.
import os from "node:os";
import fs from 'node:fs';
import path from "node:path";

export const APP_DIR_NAME = "github-mcp";
const clean = (v) => String(v ?? "").trim();

// /tmp on Linux and macOS (unchanged from before; run.sh cleans the same folder), the OS temp folder on Windows.
export function osTemp(platform = process.platform, tmpdir = os.tmpdir()) {
  return platform === "win32" ? tmpdir : "/tmp";
}

export function scratchRoot(env = process.env, { platform = process.platform, tmpdir = os.tmpdir() } = {}) {
  return clean(env.MCP_SCRATCH_DIR) || clean(env.RUNNER_TEMP) || osTemp(platform, tmpdir);
}

export function ensureUploads(root,uid=process.getuid?.(),env=process.env,builtin=uploadDir({})){
  root=path.resolve(root);
  if(clean(env.UPLOAD_DIR) || clean(env.MCP_SCRATCH_DIR) || root!==path.resolve(builtin)){
    try {
      fs.mkdirSync(root,{recursive:true,mode:0o700});
      if(process.platform!=='win32')fs.chmodSync(root,0o700);
    } catch {} // Owner-selected links and mounted volumes are best effort.
    return root;
  }
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  const st=fs.lstatSync(root);
  if(!st.isDirectory() || st.isSymbolicLink() || (uid!==undefined && st.uid!==uid))
    throw Error('Unsafe upload directory: expected a real directory owned by the runner');
  if(uid!==undefined && (st.mode&0o077))fs.chmodSync(root,0o700);
  return root;
}

export function uploadDir(env = process.env, { platform = process.platform, tmpdir = os.tmpdir() } = {}) {
  if (clean(env.UPLOAD_DIR)) return clean(env.UPLOAD_DIR);
  const p = platform === "win32" ? path.win32 : path.posix;
  return p.join(clean(env.MCP_SCRATCH_DIR) || osTemp(platform, tmpdir), "custom-mcp-uploads");
}

// Base environment for the git / gh child processes (they get a minimal env, never the server's secrets).
// Windows: the variable is usually spelled "Path" (a copied env object loses Node's case-insensitive lookup), and
// Git for Windows needs SystemRoot (networking), PATHEXT and TEMP. Found by local-mode.yml's Windows leg (#82).
const WIN_KEEP = ["SystemRoot", "windir", "PATHEXT", "ComSpec", "TEMP", "TMP", "ProgramData", "ProgramFiles"];
export function envGet(env, name) {
  if (env[name] !== undefined) return env[name];
  const k = Object.keys(env).find((x) => x.toLowerCase() === name.toLowerCase());
  return k === undefined ? undefined : env[k];
}
export function childEnvBase(env = process.env, platform = process.platform) {
  const out = { PATH: envGet(env, "PATH") || (platform === "win32" ? "" : "/usr/bin:/bin") };
  if (platform === "win32") for (const k of WIN_KEEP) { const v = envGet(env, k); if (v) out[k] = v; }
  return out;
}

export function dataDir(env = process.env, { platform = process.platform, home = os.homedir() } = {}) {
  if (clean(env.MCP_DATA_DIR)) return clean(env.MCP_DATA_DIR);
  if (platform === "win32") {
    const p = path.win32;
    return p.join(clean(env.LOCALAPPDATA) || clean(env.APPDATA) || p.join(home, "AppData", "Local"), APP_DIR_NAME);
  }
  const p = path.posix;
  if (platform === "darwin") return p.join(home, "Library", "Application Support", APP_DIR_NAME);
  return p.join(clean(env.XDG_STATE_HOME) || p.join(home, ".local", "state"), APP_DIR_NAME);
}
