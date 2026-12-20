// custom GitHub MCP - where the audit log goes (TODO-6 #82 step 1; owner ruling 2026-12-03: logging must be
// switchable for people who do not run on GitHub / Cloudflare).
//   AUDIT_SINK = repo  JSON lines appended to the private GitHub repo named by AUDIT_LOG_REPO (today's behaviour)
//              = file  JSON lines appended to local files under AUDIT_FILE_DIR (default <MCP_DATA_DIR>/audit)
//              = off   no audit log at all
//              unset   repo when AUDIT_LOG_REPO is set, else off (so existing deployments keep working unchanged)
// Files are <dir>/<AUDIT_LOG_DIR>/<yyyy-mm>/<yyyy-mm-dd>.jsonl, the same layout as in the log repo.
import { randomUUID } from 'node:crypto';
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
export function makeFileAppend(rootDir, fsp = fs.promises, env = process.env) {
  let warned = false;
  async function checkOwner() {
    try { await fsp.lstat(path.join(rootDir, '.mcp-drain-owner')); }
    catch (e) { if (e.code === 'ENOENT') return; throw e; }
    const message = 'audit file: drain owns this root; legacy append refused';
    if (!warned) { warned = true; process.stderr.write(message + '\n'); }
    throw Object.assign(Error(message), {code:'DRAIN_ROOT_OWNED'});
  }
  const fileOf = (rel) => {
    const parts = String(rel ?? "").split(/[\\/]+/).filter(Boolean);
    if (!parts.length || parts.some((p) => p === "." || p === ".." || p.includes(":"))) throw new Error("audit file path refused");
    return path.join(rootDir, ...parts);
  };
  const append = async ({ path: rel, text, also = [] }) => {
    const file = fileOf(rel);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    let prior=0;
    if(also.length)try { prior=(await fsp.stat(file)).size; } catch(e) { if(e.code!=='ENOENT')prior=null; }
    await fsp.appendFile(file, String(text), "utf8");
    // also (#160 usage rollup): rewrite small side files; a failure never loses the audit lines above.
    for (const x of also) {
      try {
        const f = fileOf(x.path);
        let prev = null;
        try { prev = new TextDecoder('utf-8',{fatal:true}).decode(await fsp.readFile(f)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if(prev===null && prior!==0 && /\d{4}-\d{2}-\d{2}\.json$/.test(f))throw Object.assign(Error('Rebuild needed'),{rollupStatus:prior===null?'unavailable':'missing'});
        await fsp.mkdir(path.dirname(f), { recursive: true });
        await fsp.writeFile(f + ".tmp", String(x.update(prev)), "utf8");
        await fsp.rename(f + ".tmp", f);
      } catch(e) {
        const day=/(\d{4}-\d{2}-\d{2})\.json$/.exec(x.path)?.[1];
        if(day)try {
          const marker=fileOf(x.path.replace(/\.json$/,'.rebuild.json'));
          await fsp.mkdir(path.dirname(marker),{recursive:true});
          await fsp.writeFile(marker,JSON.stringify({day,status:e.rollupStatus||(e.code==='ERR_ENCODING_INVALID_ENCODED_DATA'?'invalid':'unavailable')})+'\n');
        } catch { console.warn('Usage rebuild marker unavailable for '+day); }
      }
    }
    return { file };
  };
  // Both production callers get the original writer, without even a marker probe.
  if (env.MCP_JOURNAL_DRAIN_TEST !== '1') return append;
  return async input => {
    fileOf(input.path);
    await checkOwner();
    await fsp.mkdir(rootDir,{recursive:true});
    // Publish a unique presence guard before rechecking the competing claim.
    const guard = path.join(rootDir,'.mcp-legacy-'+randomUUID());
    await fsp.writeFile(guard,'',{flag:'wx',mode:0o600});
    try {
      await checkOwner();
      if ((await fsp.readdir(rootDir)).some(n=>n.startsWith('.mcp-lock-')))
        throw Object.assign(Error('audit file: root enrollment in progress'),{code:'ROOT_BUSY'});
      await checkOwner(); // a drain may have finished between the first check and the listing
      return await append(input);
    } finally {
      // A reported failure requeues the batch. Cleanup must not change its outcome.
      try { await fsp.unlink(guard); } catch { /* best effort */ }
    }
  };
}
