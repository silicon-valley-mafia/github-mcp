// custom GitHub MCP - where the audit log goes (TODO-6 #82 step 1; owner ruling 2026-12-03: logging must be
// switchable for people who do not run on GitHub / Cloudflare).
//   AUDIT_SINK = repo  JSON lines appended to the private GitHub repo named by AUDIT_LOG_REPO (today's behaviour)
//              = file  JSON lines appended to local files under AUDIT_FILE_DIR (default <MCP_DATA_DIR>/audit)
//              = off   no audit log at all
//              unset   repo when AUDIT_LOG_REPO is set, else off (so existing deployments keep working unchanged)
// Files are <dir>/<AUDIT_LOG_DIR>/<yyyy-mm>/<yyyy-mm-dd>.jsonl, the same layout as in the log repo.
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./paths.mjs";

export const AUDIT_SINKS = ["repo", "file", "off"];

export function auditSink(env = process.env, opts = {}) {
  const raw = String(env.AUDIT_SINK ?? "").trim().toLowerCase();
  const hasRepo = String(env.AUDIT_LOG_REPO ?? "").trim() !== "";
  let mode = raw || (hasRepo ? "repo" : "off");
  let warning = null;
  if (!AUDIT_SINKS.includes(mode)) {
    warning = `AUDIT_SINK "${raw.slice(0, 20)}" is not repo, file or off: audit log is off`;
    mode = "off";
  } else if (mode === "repo" && !hasRepo) {
    warning = "AUDIT_SINK=repo but AUDIT_LOG_REPO is not set: audit log is off";
    mode = "off";
  }
  // Join with the target platform's separators (opts.platform in tests), not the host's.
  const p = (opts.platform ?? process.platform) === "win32" ? path.win32 : path.posix;
  const dir = mode === "file" ? (String(env.AUDIT_FILE_DIR ?? "").trim() || p.join(dataDir(env, opts), "audit")) : null;
  return { mode, dir, warning };
}

// appendText for the file sink: same call shape as the repo append ({ path, text, ... }); owner / repo / branch are
// ignored. The relative path may never leave the folder.
export function makeFileAppend(rootDir, fsp = fs.promises) {
  const fileOf = (rel) => {
    const parts = String(rel ?? "").split(/[\\/]+/).filter(Boolean);
    if (!parts.length || parts.some((p) => p === "." || p === ".." || p.includes(":"))) throw new Error("audit file path refused");
    return path.join(rootDir, ...parts);
  };
  return async ({ path: rel, text, also = [] }) => {
    const file = fileOf(rel);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.appendFile(file, String(text), "utf8");
    // also (#160 usage rollup): rewrite small side files; a failure never loses the audit lines above.
    for (const x of also) {
      try {
        const f = fileOf(x.path);
        let prev = "";
        try { prev = await fsp.readFile(f, "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; }
        await fsp.mkdir(path.dirname(f), { recursive: true });
        await fsp.writeFile(f + ".tmp", String(x.update(prev)), "utf8");
        await fsp.rename(f + ".tmp", f);
      } catch {}
    }
    return { file };
  };
}
