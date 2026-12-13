// custom GitHub MCP - fetch_url (owner asked 2026-12-12): the runner downloads an https link (like curl) and then
//   mode "save"          (default) commits it to a repository - files over split_over (default 100,000,000 bytes) are
//                        split into <name>.part01, .part02 ... (part_bytes each, default 95,000,000) + <name>.parts.sha256,
//                        the same layout as the public-toolbox size_guard.py (rebuild: cat name.part?? > name);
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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import dns from "node:dns";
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
const DEFAULT_WAIT_S = 50;
const MAX_WAIT_S = 80;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const MODES = ["save", "send", "save_and_send"];
const ID_RE = /^[0-9a-f]{24}$/;
export const PRIVATE_HOST_RE = /^(localhost|.*\.localhost|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|169\.254\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[.*\])$/i;
// Bug hunt 2026-12-13: the name check alone let "localhost." (trailing dot), 0.x / 100.64/10 / IPv4-mapped IPv6 and
// public names that RESOLVE to a private address through. isPrivateIp checks a resolved address; isPrivateHost the name.
export function isPrivateIp(ip) {
  let a = String(ip || "").toLowerCase().replace(/^\[|\]$/g, "");
  const m4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (m4) a = m4[1];
  if (net.isIPv4(a)) {
    const [x, y] = a.split(".").map(Number);
    return x === 0 || x === 10 || x === 127 || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127) || x >= 224;
  }
  if (net.isIPv6(a)) return a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^::ffff:/.test(a);
  return false;
}
export function isPrivateHost(host) {
  const h = String(host || "").toLowerCase().replace(/\.+$/, "");
  return !h || PRIVATE_HOST_RE.test(h) || isPrivateIp(h);
}
const encPath = (p) => String(p).split("/").map(encodeURIComponent).join("/");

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
      "<name>.parts.sha256 (rebuild: cat <name>.part?? > <name>, then sha256sum -c). Default target: the artifacts repo " +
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

export function makeUrlTools({ gh, fetchImpl = fetch, lookup = (h) => dns.promises.lookup(h, { all: true }), commit = commitChanges, kindOf = pathKind, dir = path.join(os.tmpdir(), "mcp-fetch-url"), now = () => Date.now(), env = process.env }) {
  const jobs = new Map(); // id -> job
  const stats = { calls: 0, jobs: 0, bytes: 0, saved_files: 0, failed: 0 };

  function sweep() {
    for (const [id, j] of jobs) {
      if (j.state !== "running" && now() - j.touched > JOB_TTL_MS) { try { fs.rmSync(j.dir, { recursive: true, force: true }); } catch {} jobs.delete(id); }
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
        try { addrs = await lookup(u.hostname.replace(/\.+$/, "")); } catch { addrs = []; } // unknown name: the download itself fails
        if ((addrs || []).some((x) => isPrivateIp(x && x.address))) throw new Error("url points to a local or private address");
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
          fs.writeSync(fd, value);
        }
      } else {
        const b = Buffer.from(await res.arrayBuffer());
        if (b.length > job.maxBytes) throw new Error(`download is over max_bytes ${job.maxBytes}`);
        job.got = b.length; h.update(b); fs.writeSync(fd, b);
      }
    } finally { fs.closeSync(fd); }
    job.size = job.got;
    job.sha256 = h.digest("hex");
    stats.bytes += job.size;
  }

  function readRange(job, offset, length) {
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(job.file, "r");
    try { let o = 0; while (o < length) { const n = fs.readSync(fd, buf, o, length - o, offset + o); if (!n) break; o += n; } } finally { fs.closeSync(fd); }
    return buf;
  }

  async function save(job) {
    const t = job.target;
    if (!t.branch) t.branch = (await gh("GET", `/repos/${t.owner}/${t.repo}`)).data.default_branch;
    if (!t.path) t.path = (t.folder || `downloads/${new Date(now()).toISOString().slice(0, 10)}/`) + job.name;
    checkWritePath(t.path);
    const plan = splitPlan(t.path, job.size, job.splitOver, job.partBytes);
    const all = [...plan.files.map((f) => f.path), ...(plan.sha_file ? [plan.sha_file] : [])];
    for (const p of all) checkWritePath(p);
    job.plan = plan;
    job.saved = { owner: t.owner, repo: t.repo, branch: t.branch, path: t.path, split: plan.split, files: [], commits: [] };
    const base = job.message || `fetch_url ${job.final_url || job.url}`.slice(0, 300);
    // One commit per part keeps memory at one part (<= 99 MB) however big the download is.
    for (let i = 0; i < plan.files.length; i++) {
      const f = plan.files[i];
      const last = i === plan.files.length - 1;
      job.step = plan.split ? `saving part ${i + 1} of ${plan.files.length}` : "saving";
      const bytes = readRange(job, f.offset, f.length);
      const files = [{ path: f.path, bytes }];
      const lastFiles = last && plan.split && job.overwrite; // stale higher parts of an older, bigger download break `cat part??`
      if (last && plan.sha_file) files.push({ path: plan.sha_file, bytes: Buffer.from(`${job.sha256}  ${t.path.split("/").pop()}\n`) });
      const r = await commit(gh, {
        owner: t.owner, repo: t.repo, branch: t.branch,
        message: plan.split ? `${base} (part ${i + 1}/${plan.files.length})` : base,
        build: async (head) => {
          if (!job.overwrite) {
            for (const x of files) {
              if ((await kindOf(gh, t.owner, t.repo, x.path, head)) !== "none") throw new Error(`${x.path} already exists in ${t.owner}/${t.repo} (pass overwrite: true)`);
            }
          }
          if (!lastFiles) return files;
          const stale = [];
          for (let k = plan.files.length + 1; k <= LIMITS.maxParts; k++) {
            const sp = `${t.path}.part${String(k).padStart(2, "0")}`;
            if ((await kindOf(gh, t.owner, t.repo, sp, head)) === "none") break;
            stale.push({ path: sp, delete: true });
          }
          job.removed_stale_parts = stale.map((x) => x.path);
          return [...files, ...stale];
        },
      });
      job.saved.commits.push(r.commit);
      if (job.removed_stale_parts && job.removed_stale_parts.length) job.saved.removed_stale_parts = job.removed_stale_parts;
      for (const x of files) {
        const info = (r.files && r.files[x.path]) || {};
        job.saved.files.push({ path: x.path, bytes: x.bytes.length, git_blob_sha: info.blob_sha || null,
          sha256: crypto.createHash("sha256").update(x.bytes).digest("hex"),
          html_url: `https://github.com/${t.owner}/${t.repo}/blob/${encPath(t.branch)}/${encPath(x.path)}` });
        stats.saved_files++;
      }
    }
    job.saved.rebuild = plan.split ? `cat ${t.path.split("/").pop()}.part?? > ${t.path.split("/").pop()} && sha256sum -c ${plan.sha_file.split("/").pop()}` : null;
  }

  async function runJob(job) {
    try {
      job.step = "downloading";
      await download(job);
      if (job.expectedSha && job.expectedSha !== job.sha256) throw new Error(`download SHA-256 is ${job.sha256}, not the expected ${job.expectedSha}; nothing saved`);
      if (job.mode !== "send") await save(job);
      job.state = "done"; job.step = "done";
    } catch (e) {
      job.state = "failed"; job.error = String((e && e.message) || e).slice(0, 500); stats.failed++;
    } finally {
      job.touched = now();
      // Bug hunt 2026-12-13: a saved or failed download kept its whole copy (up to 2 GB) on the runner disk for 60
      // minutes - 20 kept jobs could fill the disk (and break git sessions). Only send modes read it later.
      if (job.state === "failed" || job.mode === "save") { try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch {} job.dropped = true; }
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
    if (job.state === "failed") return { ...out, error: job.error, ...(job.saved && job.saved.files.length ? { partly_saved: job.saved } : {}) };
    Object.assign(out, { bytes: job.size, sha256: job.sha256 });
    if (job.saved) out.saved = job.saved;
    if (job.mode === "save") { out.how_to_use = job.saved.split ? `saved in ${job.saved.files.length - 1} parts; ${job.saved.rebuild}` : "saved"; return out; }
    const maxInline = intArg(a.max_inline_bytes, DEFAULT_INLINE, 1, MAX_INLINE, "max_inline_bytes"); // 0: empty slices, next_offset never moved
    const off = intArg(a.offset, 0, 0, Number.MAX_SAFE_INTEGER, "offset");
    const want = a.length === undefined || a.length === null ? maxInline : intArg(a.length, 0, 1, Number.MAX_SAFE_INTEGER, "length");
    const start = Math.min(off, job.size);
    const n = Math.min(job.size - start, want);
    if (n > maxInline) {
      out.content_note = `slice of ${n} bytes is over max_inline_bytes ${maxInline}; ask for a smaller length`;
      out.next_offset = start;
      return out;
    }
    const slice = readRange(job, start, n);
    out.slice = { offset: start, length: slice.length, sha256: crypto.createHash("sha256").update(slice).digest("hex") };
    out.content_base64 = slice.toString("base64");
    if (off > 0 && off >= job.size) out.offset_note = `offset ${off} is past the end (${job.size} bytes)`;
    out.next_offset = start + slice.length < job.size ? start + slice.length : null;
    out.slices_left = out.next_offset === null ? 0 : Math.ceil((job.size - out.next_offset) / Math.max(1, want));
    out.how_to_use = out.next_offset === null
      ? "last slice: base64-decode each slice, join them in offset order, check sha256"
      : `call fetch_url with download_id ${job.id} and offset ${out.next_offset} (same max_inline_bytes / length)`;
    return out;
  }

  async function waitFor(job, seconds) {
    const end = now() + seconds * 1000;
    while (job.state === "running" && now() < end) await Promise.race([job.promise, new Promise((r) => setTimeout(r, 250))]);
  }

  async function fetch_url(a = {}) {
    stats.calls++;
    sweep();
    const waitS = intArg(a.wait_s, DEFAULT_WAIT_S, 0, MAX_WAIT_S, "wait_s");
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
      // "x/y/" = save into that folder under the download's own file name
      if (target.path && target.path.endsWith("/")) { target.folder = target.path; target.path = null; checkWritePath(target.folder + "f"); }
      checkRepo(target.owner, target.repo);
      if (target.path) checkWritePath(target.path);
    } else if (a.owner || a.repo || a.path || a.branch) {
      throw new Error("mode send writes nothing: owner / repo / branch / path are only for save or save_and_send");
    }
    const running = [...jobs.values()].filter((j) => j.state === "running").length;
    if (running >= 3) throw new Error("3 downloads are already running on this server; wait for one to finish");
    if (jobs.size >= JOBS_MAX) throw new Error(`${JOBS_MAX} downloads are kept on this server; try again later`);
    const id = crypto.randomBytes(12).toString("hex");
    const jdir = path.join(dir, id);
    fs.mkdirSync(jdir, { recursive: true });
    const job = { id, url: a.url, mode, target, message: a.message, overwrite: a.overwrite === true, splitOver, partBytes, maxBytes, expectedSha,
      name: a.path && !String(a.path).endsWith("/") ? String(a.path).split("/").pop() : null, dir: jdir, file: path.join(jdir, "data"), got: 0, state: "running", step: "starting", touched: now() };
    jobs.set(id, job);
    stats.jobs++;
    job.promise = runJob(job);
    await waitFor(job, waitS);
    return answer(job, a);
  }

  return { tools: { fetch_url }, stats: () => ({ ...stats, kept: jobs.size }), _jobs: jobs };
}
