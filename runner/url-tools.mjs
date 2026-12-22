import { checksum, rebuild, partIdentity, obsolete, splitInventory, orphanScanner } from './download-state.mjs';
import { withModePreserve } from './filemode.mjs';
// custom GitHub MCP - fetch_url (owner asked 2026-12-12): the runner downloads an https link (like curl) and then
//   mode "save"          (default) commits it to a repository - files over split_over (default 100,000,000 bytes) are
//                        split into <name>.part01, .part02 ... (part_bytes each, default 95,000,000) + <name>.parts.sha256,
//                        the same layout as the public-toolbox size_guard.py (rebuild: use saved.rebuild);
//   mode "send"          returns the bytes to the caller in base64 slices (offset / length, like download_folder);
//   mode "save_and_send" does both.
// Default target: owner = the first ALLOWED_OWNERS entry, repo = FETCH_URL_REPO (default github-mcp-artifacts-1),
// branch = its default branch, path = downloads/<yyyy-mm-dd>/<file name from the link>.
// Big downloads take longer than one MCP call may run, so the work runs as a JOB on the runner: the first call waits
// up to wait_s seconds (default 50) and otherwise answers status "running" + download_id; call again with only
// download_id (and offset for the next slice) until status is "done". Jobs and their bytes live on the runner's disk
// for JOB_TTL_MS (60 min) - after that (or when the runner stops) a saved download is read from the repository.
// Every hop must be https and never a local / private address (redirects are followed by hand, at most 5).
// Loaded by runner/server.mjs. Checks ALLOWED_OWNERS and the write-path rules for every file it writes.
import {writeAll,exactRange,verifyStage} from './file-integrity.mjs';
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import dns from "node:dns";
import { guardedFetch } from "./net-guard.mjs"; // G28: addresses checked again at connect time (no DNS rebinding window)
import net from "node:net";
import { checkRepo, checkWritePath, commitChanges, pathKind } from "./aggregator.mjs";

export const LIMITS = {
  maxBytes: 2 * 1000 * 1000 * 1000, // hard cap of one download (runner disk)
  defaultMaxBytes: 1000 * 1000 * 1000,
  splitOver: 100 * 1000 * 1000, // public-toolbox rule: every file < 100 MB
  partBytes: 95 * 1000 * 1000,
  minPart: 1000 * 1000,
  maxParts: 99,
};
const DEFAULT_INLINE = 30000;
const MAX_INLINE = 200000;
const JOB_TTL_MS = 60 * 60 * 1000;
const JOBS_MAX = 20;
const FAILED_TTL_MS = 10 * 60 * 1000; // agent review G23
const DEFAULT_WAIT_S = 50;
const MAX_WAIT_S = 80;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const MODES = ["save", "send", "save_and_send"];
const ID_RE = /^[0-9a-f]{24}$/;
export const PRIVATE_HOST_RE = /^(localhost|.*\.localhost|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|169\.254\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[.*\])$/i;
// Bug hunt 2026-12-13: the name check alone let "localhost." (trailing dot), 0.x / 100.64/10 / IPv4-mapped IPv6 and
// public names that RESOLVE to a private address through. isPrivateIp checks a resolved address; isPrivateHost the name.
export function isPrivateIp(ip) {
  const a = String(ip || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (net.isIPv4(a)) {
    if (a === "168.63.129.16") return true; // Azure platform virtual address
    const [x, y, z] = a.split(".").map(Number);
    return x === 0 || x === 10 || x === 127 || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127) || x >= 224 ||
      // G28 (agent review 2026-12-13): benchmark 198.18/15, IETF 192.0.0/24, documentation nets
      (x === 198 && (y === 18 || y === 19)) || (x === 192 && y === 0 && (z === 0 || z === 2)) ||
      (x === 198 && y === 51 && z === 100) || (x === 203 && y === 0 && z === 113);
  }
  if (net.isIPv6(a)) {
    const full = expandV6(a);
    if (!full || a.includes("%")) return true;
    const words=full.map(x=>parseInt(x,16));
    const [first,second,third,hi,u,tail,lastHi,lastLo]=words;
    const embedded=(x,y)=>isPrivateIp([x>>8,x&255,y>>8,y&255].join("."));
    // Only explicit translation prefixes are exceptions to global unicast.
    // IPv4-compatible ::/96 is not IPv4-mapped ::ffff:0:0/96.
    if(words.slice(0,5).every(x=>x===0) && tail===0xffff)return embedded(lastHi,lastLo);
    if(first===0x64 && second===0xff9b){
      if((third===0 || third===1) && !hi && !u && !tail)return embedded(lastHi,lastLo);
      // Local /48 RFC 6052 layout: 16 bits, reserved zero octet, 16 bits.
      if(third===1 && !(u>>8) && !(tail&255) && !lastHi && !lastLo)
        return embedded(hi,((u&255)<<8)|(tail>>8));
      return true;
    }
    if (first < 0x2000 || first > 0x3fff) return true;
    // 2001::/23 includes Teredo (2001::/32). Also exclude documentation.
    if (first === 0x2001 && (second < 0x200 || second === 0xdb8)) return true;
    if (first === 0x2002) return embedded(second,third);
  }
  return false;
}
function expandV6(a) {
  let s = a;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) { const p = dotted[1].split(".").map(Number); s = s.slice(0, -dotted[1].length) + ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16); }
  const [l, r] = s.split("::");
  const L = l ? l.split(":") : [], R = r !== undefined && r !== "" ? r.split(":") : [];
  if (s.includes("::")) { const fill = 8 - L.length - R.length; if (fill < 0) return null; return [...L, ...Array(fill).fill("0"), ...R].map((x) => x.padStart(4, "0")); }
  return L.length === 8 ? L.map((x) => x.padStart(4, "0")) : null;
}
export function isPrivateHost(host) {
  const h = String(host || "").toLowerCase().replace(/\.+$/, "");
  if(h.startsWith("[") && h.endsWith("]") && net.isIPv6(h.slice(1,-1)))return isPrivateIp(h);
  return !h || PRIVATE_HOST_RE.test(h) || isPrivateIp(h);
}
const encPath = (p) => String(p).split("/").map(encodeURIComponent).join("/");
// Agent review G24 (2026-12-13): commit messages stay in git history forever - drop user:pass@, query and fragment
// (presigned links carry their signature there).
export function safeUrl(u) {
  try { const x = new URL(u); x.username = ""; x.password = ""; const q = x.search ? "?…" : ""; x.search = ""; x.hash = ""; return x.href + q; }
  catch { return "(link)"; }
}

const S = (props, required) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "integer", description });
const bool = (description) => ({ type: "boolean", description });

export const URL_TOOLS = [
  {
    name: "fetch_url",
    description:
      "Download a file from an https link on the server (like curl) and save it to a repository, send it back to you, " +
      "or both (mode: save (default) | send | save_and_send). Saving: a file of split_over bytes or more (default " +
      "100,000,000) is split into <name>.part01, .part02 ... of part_bytes each (default 95,000,000) plus " +
      "<name>.parts.sha256 (rebuild: use saved.rebuild with the exact ordered parts, then verify the checksum). Default target: the artifacts repo " +
      "(FETCH_URL_REPO, default github-mcp-artifacts-1) at downloads/<date>/<file name>; give owner/repo/branch/path to " +
      "choose. Sending: the reply carries a base64 slice (offset/length, max_inline_bytes up to 200000) - call again " +
      "with download_id and offset = next_offset until next_offset is null, join the slices, check sha256. Big files " +
      "run as a job: if the reply says status \"running\", call again with only download_id (wait_s seconds each). " +
      "Downloads up to max_bytes (default 1 GB, max 2 GB); kept on the server for 60 minutes.",
    inputSchema: S({
      url: str("https link to download (every redirect must stay https)"),
      download_id: str("Follow-up call: the download_id of an earlier reply (no url then)"),
      mode: { type: "string", enum: MODES, description: "save (default): commit to the repo; send: return the bytes to you; save_and_send: both" },
      owner: str("Target owner (default: the server's first allowed owner)"),
      repo: str("Target repository (default: FETCH_URL_REPO, an artifacts repo)"),
      branch: str("Target branch (default: the repository's default branch)"),
      path: str("Target file path (default: downloads/<yyyy-mm-dd>/<file name from the link>); ending in / = that folder + the file name"),
      message: str("Commit message (optional)"),
      overwrite: bool("Replace existing files at the target paths (default false: refuse)"),
      split_over: num("Split files of this many bytes or more (default and max 100000000)"),
      part_bytes: num("Size of each part when splitting (default 95000000, or split_over if smaller; 1000000..99000000)"),
      max_bytes: num("Refuse downloads larger than this (default 1000000000, max 2000000000)"),
      expected_sha256: str("Refuse (nothing saved) if the download's SHA-256 differs"),
      offset: num("send: start byte of the slice (default 0)"),
      length: num("send: bytes in this slice (default max_inline_bytes, at least 1)"),
      max_inline_bytes: num("send: largest slice returned inline (default 30000, 1..200000)"),
      wait_s: num("Seconds this call waits for the job before answering \"running\" (default 50, max 80)"),
    }, []),
  },
];

function intArg(v, def, min, max, what) {
  if (v === undefined || v === null) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${what} must be a whole number from ${min} to ${max}`);
  return n;
}

// "https://x/y/Some%20File.tar.gz?x=1" -> "Some_File.tar.gz"; content-disposition wins when present.
export function fileNameOf(url, disposition) {
  let name = "";
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(String(disposition || ""));
  if (m) { try { name = decodeURIComponent(m[1]); } catch { name = m[1]; } }
  if (!name) { try { name = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || ""); } catch { name = ""; } }
  name = name.split(/[\\/]/).pop().replace(/[^A-Za-z0-9._+-]+/g, "_").replace(/^[._]+/, "").slice(0, 150);
  return name || "download.bin";
}

// Plan of the files to write: one file, or parts + .parts.sha256 (size_guard.py layout).
export function splitPlan(target, size, splitOver, partBytes) {
  if (size < splitOver) return { split: false, files: [{ path: target, offset: 0, length: size }] };
  const n = Math.ceil(size / partBytes);
  if (n > LIMITS.maxParts) throw new Error(`${size} bytes in parts of ${partBytes} would be ${n} parts (max ${LIMITS.maxParts}); pass a bigger part_bytes`);
  const files = [];
  for (let i = 0; i < n; i++) {
    const offset = i * partBytes;
    files.push({ path: `${target}.part${String(i + 1).padStart(2, "0")}`, offset, length: Math.min(partBytes, size - offset) });
  }
  return { split: true, files, sha_file: `${target}.parts.sha256` };
}

export function makeUrlTools({ gh, fetchImpl = guardedFetch, io = fs, hooks = null, inventory = splitInventory, liveStorage, lookup = (h) => dns.promises.lookup(h, { all: true }), commit = commitChanges, kindOf = pathKind, dir = path.join(os.tmpdir(), "mcp-fetch-url"), now = () => Date.now(), env = process.env }) {
  const jobs = new Map(); // id -> job
  const stats = { calls: 0, jobs: 0, bytes: 0, saved_files: 0, failed: 0 };

  Object.assign(stats,{cleanup_failures:0,recovered:0});
  const scan = orphanScanner(dir,stats);
  function drop(j) {
    try { fs.rmSync(j.dir,{recursive:true,force:true}); j.dropped=true; return true; }
    catch { stats.cleanup_failures++; return false; }
  }
  const reserved = () => [...jobs.values()].reduce((s,j)=>s+(j.dropped?0:j.state==='running'?j.maxBytes:(j.size??j.maxBytes)),0);
  scan();
  const timer = setInterval(()=>{sweep();scan();},60000);
  timer.unref();
  function sweep() {
    for (const [id, j] of jobs) {
      const ttl = j.state === "failed" ? FAILED_TTL_MS : JOB_TTL_MS; // G23: failed jobs hold no file - keep them only briefly
      if (j.state !== 'running' && now() - j.touched >= ttl && (j.dropped || drop(j))) jobs.delete(id);
    }
  }

  // Stream the body to disk: https on every hop, no private hosts, max 5 redirects, hard size cap.
  async function download(job) {
    let cur = job.url, res;
    const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    for (let hop = 0; ; hop++) {
      let u;
      try { u = new URL(cur); } catch { throw new Error("bad url"); }
      if (u.protocol !== "https:") throw new Error("url (and every redirect) must be https://");
      if (isPrivateHost(u.hostname)) throw new Error("url points to a local or private address");
      if (!net.isIP(u.hostname.replace(/^\[|\]$/g, ""))) {
        let addrs = [];
        // G28 (agent review 2026-12-13): fail CLOSED - a failed look-up used to go ahead and let the download resolve again
        try { addrs = await lookup(u.hostname.replace(/\.+$/, "")); } catch { throw new Error(`could not resolve ${u.hostname}`); }
        if (!addrs || !addrs.length) throw new Error(`could not resolve ${u.hostname}`);
        if (addrs.some((x) => isPrivateIp(x && x.address))) throw new Error("url points to a local or private address");
      }
      res = await fetchImpl(cur, { redirect: "manual", signal, headers: { "user-agent": "custom-github-mcp" } });
      const loc = res.status >= 300 && res.status < 400 && res.headers.get("location");
      if (!loc) break;
      if (hop >= 5) throw new Error("too many redirects");
      try { await res.body?.cancel(); } catch {}
      cur = new URL(loc, cur).href;
    }
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    const len = Number(res.headers.get("content-length") || 0);
    if (len && len > job.maxBytes) throw new Error(`download is ${len} bytes, over max_bytes ${job.maxBytes}`);
    job.expected = len || null;
    job.name = job.name || fileNameOf(cur, res.headers.get("content-disposition"));
    job.final_url = cur;
    const h = crypto.createHash("sha256");
    const fd = fs.openSync(job.file, "w");
    try {
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          job.got += value.length;
          if (job.got > job.maxBytes) { try { await reader.cancel(); } catch {} throw new Error(`download is over max_bytes ${job.maxBytes}`); }
          h.update(value);
          writeAll(fd,value,io);
        }
      } else {
        const b = Buffer.from(await res.arrayBuffer());
        if (b.length > job.maxBytes) throw new Error(`download is over max_bytes ${job.maxBytes}`);
        job.got = b.length; h.update(b); writeAll(fd,b,io);
      }
    } finally { fs.closeSync(fd); }
    job.size = job.got;
    job.sha256 = h.digest("hex");
    if (res.headers.get('content-length')!=null && !res.headers.get('content-encoding') && len!==job.size) throw Error('unexpected EOF or incorrect Content-Length');
    verifyStage(job.file,job.size,job.sha256,io);
    stats.bytes += job.size;
  }

  function readRange(job, offset, length) {
    return exactRange(job.file,offset,length,io);
  }

  async function save(job) {
    const t = job.target;
    if (job.followStorage) {
      const {repo}=await liveStorage.resolve('fetch_url');
      [t.owner,t.repo]=repo.split('/');
      checkRepo(t.owner,t.repo);
    }
    if (!t.branch) t.branch = (await gh("GET", `/repos/${t.owner}/${t.repo}`)).data.default_branch;
    if (!t.path) t.path = (t.folder || `downloads/${new Date(now()).toISOString().slice(0, 10)}/`) + job.name;
    checkWritePath(t.path);
    const plan = splitPlan(t.path, job.size, job.splitOver, job.partBytes);
    const all = [...plan.files.map((f) => f.path), ...(plan.sha_file ? [plan.sha_file] : [])];
    for (const p of all) checkWritePath(p);
    job.plan = plan;
    job.saved = { owner: t.owner, repo: t.repo, branch: t.branch, path: t.path, split: plan.split, files: [], commits: [] };
    const base = job.message || `fetch_url ${safeUrl(job.final_url || job.url)}`.slice(0, 300); // G24: no secrets in git history
    // Build stable descriptors once. Recheck destination state on every branch
    // retry, but publish only after every part and the checksum have staged.
    const digest=crypto.createHash('sha256');
    const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
    const files=plan.files.map(f=>{
      const bytes=readRange(job,f.offset,f.length);
      digest.update(bytes);
      if(!plan.split) return {path:f.path,bytes};
      return {path:f.path,length:f.length,git:partIdentity(bytes),sha256:hash(bytes),loadBytes:()=>readRange(job,f.offset,f.length)};
    });
    if(digest.digest('hex')!==job.sha256) throw Error('staged digest mismatch before publication');
    if (plan.sha_file) files.push({path:plan.sha_file, bytes:checksum(t.path.split('/').pop(),job.sha256,files)});
    job.step='saving';
    const r=await commit(withModePreserve(gh),{owner:t.owner,repo:t.repo,branch:t.branch,message:base,
      build:async head=>{
        const stale=[];
        if(!job.overwrite) {
          for(const x of files) if(await kindOf(gh,t.owner,t.repo,x.path,head)!=='none')
            throw Error(`${x.path} already exists in ${t.owner}/${t.repo} (pass overwrite: true)`);
        }
        if (plan.split) stale.push(...obsolete(t.path, plan.files.length, await inventory(gh,t,head), job.overwrite));
        job.removed_stale_parts=stale.map(x=>x.path);
        return [...files,...stale];
      }});
    if(r.failed || r.refused || r.partly_saved || r.outcome_unknown || !r.commit) {
      if(r.partly_saved) job.partial=r.partly_saved;
      throw Object.assign(Error(r.error || 'save not confirmed'),{outcome_unknown:r.outcome_unknown});
    }
    job.saved.commits.push(r.commit);
    if(job.removed_stale_parts?.length) job.saved.removed_stale_parts=job.removed_stale_parts;
    for(const x of files) {
      job.saved.files.push({path:x.path,bytes:x.length??x.bytes.length,git_blob_sha:r.files?.[x.path]?.blob_sha||null,
        sha256:x.sha256??hash(x.bytes),html_url:`https://github.com/${t.owner}/${t.repo}/blob/${encPath(r.commit)}/${encPath(x.path)}`});
      stats.saved_files++;
    }
    job.saved.rebuild = plan.split ? rebuild(plan,t.path) : null;
  }

  async function runJob(job) {
    try {
      job.step = "downloading";
      await download(job);
      if (job.expectedSha && job.expectedSha !== job.sha256) throw new Error(`download SHA-256 is ${job.sha256}, not the expected ${job.expectedSha}; nothing saved`);
      if (job.mode !== "send") {
        try { await save(job); }
        catch(e) {
          if(job.followStorage && !e?.outcome_unknown) {
            try {await liveStorage.failed(`${job.target.owner}/${job.target.repo}`,e);} catch { /* preserve original failure */ }
          }
          throw e;
        }
      }
      job.state = "done"; job.step = "done";
    } catch (e) {
      if(e?.outcome_unknown) {job.unknown=true;job.candidate=e.commit;}
      if(e?.partly_saved) job.partial=e.partly_saved;
      job.state = "failed"; job.error = String((e && e.message) || e).slice(0, 500); stats.failed++;
    } finally {
      job.touched = now();
      // Bug hunt 2026-12-13: a saved or failed download kept its whole copy (up to 2 GB) on the runner disk for 60
      // minutes - 20 kept jobs could fill the disk (and break git sessions). Only send modes read it later.
      if (job.state === "failed" || job.mode === "save") drop(job);
    }
  }

  function answer(job, a) {
    job.touched = now();
    const out = { download_id: job.id, status: job.state, mode: job.mode, url: job.url, ...(job.final_url && job.final_url !== job.url ? { final_url: job.final_url } : {}) };
    if (job.name) out.file_name = job.name;
    if (job.state === "running") {
      return { ...out, step: job.step, bytes_so_far: job.got, ...(job.expected ? { bytes_expected: job.expected } : {}),
        how_to_use: `still working: call fetch_url again with download_id ${job.id} (nothing else needed)` };
    }
    if (job.state === 'failed') return { ...out, failed:true, error:job.error,
      ...(job.unknown?{outcome_unknown:true,candidate_commit:job.candidate}:{}),
      ...(job.partial||job.saved?.commits.length?{partly_saved:job.partial||job.saved}:{}) };
    Object.assign(out, { bytes: job.size, sha256: job.sha256 });
    if (job.saved) out.saved = job.saved;
    if (job.mode === "save") { out.how_to_use = job.saved.split ? `saved in ${job.saved.files.length - 1} parts; ${job.saved.rebuild}` : "saved"; return out; }
    const maxInline = intArg(a.max_inline_bytes, DEFAULT_INLINE, 1, MAX_INLINE, "max_inline_bytes"); // 0: empty slices, next_offset never moved
    const off = intArg(a.offset, 0, 0, Number.MAX_SAFE_INTEGER, "offset");
    const want = a.length === undefined || a.length === null ? maxInline : intArg(a.length, 0, 1, Number.MAX_SAFE_INTEGER, "length");
    const start = Math.min(off, job.size);
    const n = Math.min(job.size - start, want, maxInline);
    let slice;
    try { slice=readRange(job,start,n); }
    catch {
      job.state='failed'; job.error='staged download could not be read completely'; stats.failed++;
      return answer(job,a);
    }
    out.slice = { offset: start, length: slice.length, sha256: crypto.createHash("sha256").update(slice).digest("hex") };
    out.content_base64 = slice.toString("base64");
    if (off > 0 && off >= job.size) out.offset_note = `offset ${off} is past the end (${job.size} bytes)`;
    out.next_offset = start + slice.length < job.size ? start + slice.length : null;
    out.slices_left = out.next_offset === null ? 0 : Math.ceil((job.size - out.next_offset) / Math.min(maxInline, want));
    out.how_to_use = out.next_offset === null
      ? "last slice: base64-decode each slice, join them in offset order, check sha256"
      : `call fetch_url with download_id ${job.id} and offset ${out.next_offset} (same max_inline_bytes / length)`;
    return out;
  }

  async function waitFor(job, seconds) {
    const end = now() + seconds * 1000;
    while (job.state === "running" && now() < end) await Promise.race([job.promise, new Promise((r) => setTimeout(r, 250))]);
  }

  let draining = false;
  const active = new Set();
  async function drain() {
    draining = true;
    await Promise.allSettled([...active].map(j => j.promise));
  }
  function pending() {
    return [...active].map(j => ({download_id:j.id, step:j.step, outcome_unknown:j.mode !== 'send'}));
  }

  async function fetch_url(a = {}) {
    stats.calls++;
    sweep();
    const waitS = intArg(a.wait_s, DEFAULT_WAIT_S, 0, MAX_WAIT_S, "wait_s");
    // Agent review G22 (2026-12-13): a bad offset / length / max_inline_bytes used to fail only AFTER the download
    // (and the commit) - check them first, the same way answer() does.
    intArg(a.max_inline_bytes, DEFAULT_INLINE, 1, MAX_INLINE, "max_inline_bytes");
    intArg(a.offset, 0, 0, Number.MAX_SAFE_INTEGER, "offset");
    if (a.length !== undefined && a.length !== null) intArg(a.length, 0, 1, Number.MAX_SAFE_INTEGER, "length");
    if (a.download_id !== undefined && a.download_id !== null && a.download_id !== "") {
      if (a.url) throw new Error("give url (new download) or download_id (follow-up), not both");
      const job = ID_RE.test(String(a.download_id)) && jobs.get(String(a.download_id));
      if (!job) throw new Error(`download_id ${a.download_id} is unknown here (jobs are kept 60 minutes and end when the server restarts); a saved download can be read from its repository with read_file_any_size`);
      await waitFor(job, waitS);
      return answer(job, a);
    }
    if (typeof a.url !== "string" || !/^https:\/\//i.test(a.url)) throw new Error("url is required and must start with https://");
    const mode = a.mode === undefined ? "save" : a.mode;
    if (!MODES.includes(mode)) throw new Error(`mode must be one of ${MODES.join(", ")}`);
    const splitOver = intArg(a.split_over, LIMITS.splitOver, 1, LIMITS.splitOver, "split_over");
    const partBytes = intArg(a.part_bytes, Math.max(LIMITS.minPart, Math.min(LIMITS.partBytes, splitOver)), LIMITS.minPart, 99 * 1000 * 1000, "part_bytes");
    const maxBytes = intArg(a.max_bytes, LIMITS.defaultMaxBytes, 1, LIMITS.maxBytes, "max_bytes");
    const expectedSha = a.expected_sha256 ? String(a.expected_sha256).toLowerCase() : null;
    if (expectedSha && !/^[0-9a-f]{64}$/.test(expectedSha)) throw new Error("expected_sha256 must be 64 hex characters");
    let target = null;
    if (mode !== "send") {
      const allowed = String(env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean);
      target = { owner: a.owner || allowed[0], repo: a.repo || env.FETCH_URL_REPO || "github-mcp-artifacts-1", branch: a.branch || null, path: a.path ? String(a.path).replace(/^\/+/, "") : null };
      if(!a.repo && target.repo.includes('/')) {
        const [owner,repo,...rest]=target.repo.split('/');
        if(!rest.length){target.owner=a.owner||owner;target.repo=repo;}
      }
      // "x/y/" = save into that folder under the download's own file name
      if (target.path && target.path.endsWith("/")) { target.folder = target.path; target.path = null; checkWritePath(target.folder + "f"); }
      checkRepo(target.owner, target.repo);
      if (target.path) checkWritePath(target.path);
    } else if (a.owner || a.repo || a.path || a.branch) {
      throw new Error("mode send writes nothing: owner / repo / branch / path are only for save or save_and_send");
    }
    if (draining) throw Error('Runner is draining; download not started');
    const running = [...jobs.values()].filter((j) => j.state === "running").length;
    if (running >= 3) throw new Error("3 downloads are already running on this server; wait for one to finish");
    if (jobs.size >= JOBS_MAX) { // G23: make room by dropping the oldest FAILED jobs first (they keep no bytes)
      const failed = [...jobs.values()].filter((j) => j.state === "failed").sort((x, y) => x.touched - y.touched);
      while (jobs.size >= JOBS_MAX && failed.length) { const j=failed.shift(); if(j.dropped || drop(j)) jobs.delete(j.id); }
    }
    if (jobs.size >= JOBS_MAX) throw new Error(`${JOBS_MAX} downloads are kept on this server; try again later`);
    const id = crypto.randomBytes(12).toString("hex");
    if (reserved()+maxBytes > 6000000000) throw Error('download disk budget exceeded; lower max_bytes or wait for expiry');
    const jdir = path.join(dir, `job-${process.pid}-${id}`);
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    fs.mkdirSync(jdir,{mode:0o700});
    const job = { id, url: a.url, mode, target, message: a.message, overwrite: a.overwrite === true, splitOver, partBytes, maxBytes, expectedSha,
      name: a.path && !String(a.path).endsWith("/") ? String(a.path).split("/").pop() : null, dir: jdir, file: path.join(jdir, "data"), got: 0, state: "running", step: "starting", touched: now() };
    job.followStorage=!!liveStorage && !a.owner && !a.repo;
    jobs.set(id, job);
    stats.jobs++;
    hooks?.enter();
    active.add(job);
    job.promise = runJob(job).finally(() => {
      active.delete(job);
      hooks?.leave();
    });
    await waitFor(job, waitS);
    return answer(job, a);
  }

  return { tools: { fetch_url }, stats: () => ({ ...stats, kept: jobs.size, reserved_bytes: reserved() }), _jobs: jobs, sweep, drain, pending, close:()=>clearInterval(timer) };
}
