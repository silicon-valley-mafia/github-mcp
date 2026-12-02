// custom GitHub MCP - upload store housekeeping (TODO-6 #79 part 1-2).
// upload_chunk pieces live on the runner's disk in UPLOAD_DIR/<upload_id>/<seq>. Before this module nothing was ever
// deleted and there was no limit across uploads, so a long busy runner could fill its disk (and then crash in some
// unrelated tool). Rules, all read from the environment at call time (repo variables -> runner.yml):
//   UPLOAD_IDLE_MS       an upload not written or read for this long is deleted   (default 3600000 = 60 min)
//   UPLOAD_MAX_OPEN      most uploads kept at once                                (default 50)
//   UPLOAD_MAX_TOTAL_MB  most bytes kept over all uploads                         (default 2000)
//   UPLOAD_MIN_FREE_MB   refuse a piece that would leave less free disk than this (default 256)
// One pool for the whole runner (the runner does not know connections; per-connection limits are the Worker's job).
// A refused piece is NOT stored and the error says which limit and how to proceed; nothing else is touched.
// Unfinished uploads are lost when the runner stops (it is a throwaway VM) - documented, not changeable.
import fs from "node:fs";
import path from "node:path";

const num = (v, d, lo, hi) => { const x = Number(v); return v === undefined || v === null || String(v).trim() === "" || !Number.isFinite(x) || x < lo || x > hi ? d : Math.floor(x); };
export function uploadConfig(env = process.env) {
  return {
    idleMs: num(env.UPLOAD_IDLE_MS, 3600000, 60000, 6 * 3600000),
    maxOpen: num(env.UPLOAD_MAX_OPEN, 50, 1, 1000),
    maxTotalMb: num(env.UPLOAD_MAX_TOTAL_MB, 2000, 50, 20000),
    minFreeMb: num(env.UPLOAD_MIN_FREE_MB, 256, 0, 100000),
  };
}

const stats = { expired: 0, refused: 0, last_refusal: null };
const MB = 1048576;

function entries(root) {
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!/^[a-f0-9]{16,64}$/.test(n)) continue;
    const dir = path.join(root, n);
    let st;
    try { st = fs.statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    let bytes = 0;
    try { for (const f of fs.readdirSync(dir)) { try { bytes += fs.statSync(path.join(dir, f)).size; } catch {} } } catch {}
    out.push({ id: n, dir, bytes, last: st.mtimeMs });
  }
  return out;
}

export function touchUpload(dir, now = Date.now()) {
  try { const t = new Date(now); fs.utimesSync(dir, t, t); } catch {}
}

// Deletes uploads idle longer than idleMs. Returns how many were deleted.
export function sweepUploads(root, { env = process.env, now = Date.now() } = {}) {
  const cfg = uploadConfig(env);
  let n = 0;
  for (const e of entries(root)) {
    if (now - e.last > cfg.idleMs) {
      try { fs.rmSync(e.dir, { recursive: true, force: true }); n++; } catch {}
    }
  }
  stats.expired += n;
  return n;
}

export function freeMb(root, statfs = fs.statfsSync) {
  try {
    fs.mkdirSync(root, { recursive: true });
    const s = statfs(root);
    return Math.floor((Number(s.bavail) * Number(s.bsize)) / MB);
  } catch { return null; }
}

// Called before a piece is written. Throws (piece not stored) when a limit would be crossed.
export function checkUploadPiece(root, { id, isNew, addBytes, replacesBytes = 0, env = process.env, now = Date.now(), statfs } = {}) {
  sweepUploads(root, { env, now });
  const cfg = uploadConfig(env);
  const all = entries(root);
  const refuse = (why) => {
    stats.refused++;
    stats.last_refusal = new Date(now).toISOString();
    throw new Error(`upload_chunk refused, piece not stored: ${why}. Finish or use the uploads you have (write_binary / commit_files upload_id), or wait: idle uploads are deleted after ${Math.round(cfg.idleMs / 60000)} min.`);
  };
  if (isNew && all.length >= cfg.maxOpen) refuse(`${all.length} uploads are already kept on this runner (limit UPLOAD_MAX_OPEN = ${cfg.maxOpen})`);
  const total = all.reduce((s, e) => s + e.bytes, 0) - replacesBytes + addBytes;
  if (total > cfg.maxTotalMb * MB) refuse(`all uploads together would be ${Math.ceil(total / MB)} MB (limit UPLOAD_MAX_TOTAL_MB = ${cfg.maxTotalMb})`);
  const free = freeMb(root, statfs);
  if (free !== null && free - addBytes / MB < cfg.minFreeMb) refuse(`the runner's disk would have under ${cfg.minFreeMb} MB free (now ${free} MB; limit UPLOAD_MIN_FREE_MB)`);
  return { id };
}

export function uploadStats(root, env = process.env) {
  const cfg = uploadConfig(env);
  const all = entries(root);
  return {
    open: all.length, bytes: all.reduce((s, e) => s + e.bytes, 0), free_mb: freeMb(root),
    expired: stats.expired, refused: stats.refused, last_refusal: stats.last_refusal,
    idle_minutes: Math.round(cfg.idleMs / 60000), max_open: cfg.maxOpen, max_total_mb: cfg.maxTotalMb, min_free_mb: cfg.minFreeMb,
  };
}
export function _resetUploadStats() { stats.expired = 0; stats.refused = 0; stats.last_refusal = null; }
