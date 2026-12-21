// custom GitHub MCP - upload store housekeeping (TODO-6 #79 part 1-2).
// upload_chunk pieces live on the runner's disk in UPLOAD_DIR/<upload_id>/<seq>. Before this module nothing was ever
// deleted and there was no limit across uploads, so a long busy runner could fill its disk (and then crash in some
// unrelated tool). Rules, all read from the environment at call time (repo variables -> runner.yml). The ranges,
// defaults and the "off" meaning live in ONE place, worker/src/runner-settings.js (the admin page uses the same file):
//   UPLOAD_IDLE_MS       an upload not written or read for this long is deleted   (default 3600000 = 60 min; off = never)
//   UPLOAD_MAX_OPEN      most uploads kept at once                                (default 50; off = no limit)
//   UPLOAD_MAX_TOTAL_MB  most MB kept over all uploads                            (default 2000; off = no limit)
//   UPLOAD_MIN_FREE_MB   refuse a piece that would leave less free disk than this (default 256; off/0 = no floor)
// One pool for the whole runner (the runner does not know connections; per-connection limits are the Worker's job).
// A refused piece is NOT stored and the error says which limit and how to proceed; nothing else is touched.
// An invalid value falls back to the default and is listed in server_info -> uploads.config_warnings.
// Unfinished uploads are lost when the runner stops (it is a throwaway VM) - documented, not changeable.
// Spent uploads (#79 part 7, live 2026-12-02: committed uploads kept counting toward UPLOAD_MAX_OPEN until they idled
// out, so a second load run was refused at 50): after a successful write_binary / commit_files the upload is marked
// spent (marker file <root>/<id>.spent, outside the piece folder). It stays usable (a commit can be repeated), but when
// a new piece would cross UPLOAD_MAX_OPEN or UPLOAD_MAX_TOTAL_MB, spent uploads are deleted first, oldest first.
// Writing a new piece to a spent upload makes it unspent again.
import fs from "node:fs";
import path from "node:path";
import { parseRunnerSetting } from "../worker/src/runner-settings.js";

export function uploadConfig(env = process.env) {
  const warnings = [];
  const get = (name) => { const p = parseRunnerSetting(name, env[name]); if (p.error) warnings.push(p.error); return p.value; };
  const cfg = { idleMs: get("UPLOAD_IDLE_MS"), maxOpen: get("UPLOAD_MAX_OPEN"), maxTotalMb: get("UPLOAD_MAX_TOTAL_MB"), minFreeMb: get("UPLOAD_MIN_FREE_MB") };
  Object.defineProperty(cfg, "warnings", { value: warnings, enumerable: false });
  return cfg;
}

const stats = { expired: 0, refused: 0, last_refusal: null, evicted_spent: 0, deleted: 0 };
const MB = 1048576;
const show = (v) => (v === Infinity ? "off" : v);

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
    out.push({ id: n, dir, bytes, last: st.mtimeMs, spent: fs.existsSync(`${dir}.spent`) });
  }
  return out;
}

// Only in-flight consumers in this process can mark an upload spent.
const versions=new Map();
let serial=0;
export const generation=dir=>versions.get(dir) ?? 0;
export function advanceGeneration(dir) { versions.set(dir,++serial); }
export function markSpent(dir) { try { fs.writeFileSync(`${dir}.spent`, ""); } catch {} }
export function unmarkSpent(dir) { try { fs.rmSync(`${dir}.spent`, { force: true }); } catch {} }
function removeUpload(dir) { fs.rmSync(dir, { recursive: true, force: true }); versions.delete(dir); fs.rmSync(`${dir}.spent`, { force: true }); }

// delete_upload tool: delete named uploads (ids) or every upload idle for at least idleMinutes. Finished, spent and
// unfinished uploads alike - this is how a client clears an upload a failed run left behind without waiting for the
// idle expiry or restarting the runner. Never throws for an unknown id (reported in not_found, so a retry is safe).
export function deleteUploads(root, { ids = null, idleMinutes = null, now = Date.now() } = {}) {
  const all = entries(root);
  const byId = new Map(all.map((e) => [e.id, e]));
  let pick; const notFound = [];
  if (ids) {
    pick = [];
    for (const id of ids) { const e = byId.get(id); if (e) pick.push(e); else notFound.push(id); }
  } else {
    pick = all.filter((e) => now - e.last >= idleMinutes * 60000);
  }
  const deleted = []; let freed = 0;
  for (const e of pick) {
    try {
      const pieces = fs.readdirSync(e.dir).filter((n) => /^\d{6}$/.test(n)).length;
      removeUpload(e.dir);
      deleted.push({ upload_id: e.id, bytes: e.bytes, pieces, spent: e.spent, idle_minutes: Math.floor((now - e.last) / 60000) });
      freed += e.bytes;
    } catch { notFound.push(e.id); }
  }
  stats.deleted += deleted.length;
  return { deleted, not_found: notFound, freed_bytes: freed };
}

export function touchUpload(dir, now = Date.now()) {
  try { const t = new Date(now); fs.utimesSync(dir, t, t); } catch {}
}

// Deletes uploads idle longer than idleMs (never when UPLOAD_IDLE_MS=off). Returns how many were deleted.
export function sweepUploads(root, { env = process.env, now = Date.now() } = {}) {
  const cfg = uploadConfig(env);
  // markers whose upload is gone
  try { for (const f of fs.readdirSync(root)) { const m = /^([a-f0-9]{16,64})\.spent$/.exec(f); if (m && !fs.existsSync(path.join(root, m[1]))) fs.rmSync(path.join(root, f), { force: true }); } } catch {}
  if (cfg.idleMs === Infinity) return 0;
  let n = 0;
  for (const e of entries(root)) {
    if (now - e.last > cfg.idleMs) {
      try { removeUpload(e.dir); n++; } catch {}
    }
  }
  stats.expired += n;
  return n;
}

export function freeMb(root, statfs = fs.statfsSync) {
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    // TODO 376b step 2 review (baOC02): uploads may sit in a shared temp folder (/tmp); only the runner user may read
    // them (the git user, and anyone else on the machine, may not).
    try { if (process.platform !== "win32" && (fs.statSync(root).mode & 0o077)) fs.chmodSync(root, 0o700); } catch {}
    const s = statfs(root);
    return Math.floor((Number(s.bavail) * Number(s.bsize)) / MB);
  } catch { return null; }
}

// Called before a piece is written. Throws (piece not stored) when a limit would be crossed.
export function checkUploadPiece(root, { id, isNew, addBytes, replacesBytes = 0, swept = false, env = process.env, now = Date.now(), statfs } = {}) {
  if(!swept) sweepUploads(root,{env,now});
  const cfg = uploadConfig(env);
  let all = entries(root);
  if (!isNew && id && !all.some(e=>e.id===id && now-e.last<=cfg.idleMs)) throw Error('upload not found or expired');
  // Make room by deleting spent uploads (oldest first, never the one being written) before refusing anything.
  const over = (list) => (isNew && list.length >= cfg.maxOpen) || list.reduce((s, e) => s + e.bytes, 0) - replacesBytes + addBytes > cfg.maxTotalMb * MB;
  if (over(all)) {
    for (const e of all.filter((x) => x.spent && x.id !== id).sort((x, y) => x.last - y.last)) {
      try { removeUpload(e.dir); stats.evicted_spent++; } catch { continue; }
      all = all.filter((x) => x !== e);
      if (!over(all)) break;
    }
  }
  const refuse = (why) => {
    stats.refused++;
    stats.last_refusal = new Date(now).toISOString();
    const wait = cfg.idleMs === Infinity ? "" : `, or wait: idle uploads are deleted after ${Math.round(cfg.idleMs / 60000)} min`;
    throw new Error(`upload_chunk refused, piece not stored: ${why}. Finish or use the uploads you have (write_binary / commit_files upload_id)${wait}. The owner can raise the limit (repo variable or admin page "Runner settings"; next runner start).`);
  };
  if (isNew && all.length >= cfg.maxOpen) refuse(`${all.length} uploads are already kept on this runner (limit UPLOAD_MAX_OPEN = ${cfg.maxOpen})`);
  const total = all.reduce((s, e) => s + e.bytes, 0) - replacesBytes + addBytes;
  if (total > cfg.maxTotalMb * MB) refuse(`all uploads together would be ${Math.ceil(total / MB)} MB (limit UPLOAD_MAX_TOTAL_MB = ${cfg.maxTotalMb})`);
  if (cfg.minFreeMb > 0) {
    const free = freeMb(root, statfs);
    if (free !== null && free - addBytes / MB < cfg.minFreeMb) refuse(`the runner's disk would have under ${cfg.minFreeMb} MB free (now ${free} MB; limit UPLOAD_MIN_FREE_MB)`);
  }
  return { id };
}

export function uploadStats(root, env = process.env) {
  const cfg = uploadConfig(env);
  const all = entries(root);
  return {
    open: all.length, spent: all.filter((e) => e.spent).length, bytes: all.reduce((s, e) => s + e.bytes, 0), free_mb: freeMb(root),
    expired: stats.expired, evicted_spent: stats.evicted_spent, deleted: stats.deleted, refused: stats.refused, last_refusal: stats.last_refusal,
    idle_minutes: cfg.idleMs === Infinity ? "off" : Math.round(cfg.idleMs / 60000), max_open: show(cfg.maxOpen),
    max_total_mb: show(cfg.maxTotalMb), min_free_mb: cfg.minFreeMb,
    config_warnings: cfg.warnings,
  };
}
export function _resetUploadStats() { stats.expired = 0; stats.refused = 0; stats.last_refusal = null; stats.evicted_spent = 0; stats.deleted = 0; }
