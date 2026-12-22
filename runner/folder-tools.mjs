import { withModePreserve } from './filemode.mjs';
// custom GitHub MCP - download_folder (TODO-6 #101, owner asked 2026-12-02): a whole folder (sub-folders + files) in ONE
// call. The runner downloads the repository archive of one commit once (1 API call), keeps only `path/**` (optionally
// filtered by include / exclude globs) and returns it as:
//   format "zip"   (default) a zip (deterministic: sorted entries, fixed timestamps, unix modes incl. the exec bit),
//                  its size + SHA-256 + a file manifest, and a base64 slice (offset / length) so any client can fetch
//                  it in pieces; or with save_to, committed to a repository (e.g. an artifacts repo) instead;
//   format "files" the manifest plus the content of small files, paged (file_offset / file_limit).
// Every slice call of the same commit returns the same bytes (cached for 15 minutes; rebuilt identically otherwise).
// Loaded by runner/server.mjs. Checks ALLOWED_OWNERS; save_to also follows the write-path rules.
import zlib from "node:zlib";
import { regexRunner } from "./safe-regex.mjs";
import { checkRepo, checkReadPath, checkWritePath, commitChanges, pathKind, gitBlobSha, sha256, readCalls } from "./aggregator.mjs";
import { BIG_REPO_BYTES, TREE_ROUTE, repoInfo, folderTree, blobBytes, mapLimit, mb } from "./big-repo.mjs";

export const LIMITS = {
  tarball: 500 * 1024 * 1024, // compressed archive download
  unpacked: 1024 * 1024 * 1024, // whole repository, unpacked
  folder: 200 * 1024 * 1024, // the selected files together
  files: 20000,
  saveZip: 100 * 1024 * 1024, // GitHub file limit for save_to
};
const DEFAULT_INLINE = 30000;
const MAX_INLINE = 200000;
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX = 3;
// Agent review G20 (2026-12-13): cached results used to keep views into the whole unpacked archive (up to 1 GiB each,
// 3 entries) and expired entries stayed until looked up again. Now each file is copied out of the archive (the archive
// can be freed), expired entries are dropped on every call, and all cached file bytes together stay under this cap.
export const CACHE_MAX_BYTES = 256 * 1048576;
const SHA_RE = /^[0-9a-f]{40}$/;
const encPath = (p) => String(p).split("/").map(encodeURIComponent).join("/");
const LFS_HEAD = "version https://git-lfs.github.com/spec/v1";

function isUtf8Text(buf) {
  if (buf.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(buf); return true; } catch { return false; }
}

// ---------- tar (ustar + GNU long names + pax path / linkpath), with modes and symlinks ----------
export function* untarEntries(buf) {
  let off = 0, longName = null, longLink = null, pax = {};
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    let empty = true;
    for (let i = 0; i < 512; i++) if (h[i] !== 0) { empty = false; break; }
    if (empty) break;
    const field = (s, l) => { const x = h.subarray(s, s + l); const z = x.indexOf(0); return x.subarray(0, z < 0 ? l : z).toString("utf8"); };
    const size = parseInt(field(124, 12).trim() || "0", 8) || 0;
    const mode = parseInt(field(100, 8).trim() || "0", 8) || 0;
    const type = h[156] === 0 ? "0" : String.fromCharCode(h[156]);
    let name = field(0, 100);
    const prefix = field(345, 155);
    if (prefix) name = `${prefix}/${name}`;
    const start = off + 512;
    const data = buf.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = data.toString("utf8").replace(/\0+$/, ""); continue; }
    if (type === "K") { longLink = data.toString("utf8").replace(/\0+$/, ""); continue; }
    if (type === "x") {
      pax = {};
      // Agent review G21 (2026-12-13): LEN counts BYTES; slicing the decoded string by it gave long non-ASCII
      // paths a trailing newline (and shifted every later record). Walk the bytes, decode each record.
      let i = 0;
      while (i < data.length) { // records "LEN key=value\n"
        const sp = data.indexOf(0x20, i);
        if (sp < 0) break;
        const len = parseInt(data.subarray(i, sp).toString("latin1"), 10);
        if (!(len > 0) || i + len > data.length) break;
        const rec = data.subarray(sp + 1, i + len - 1).toString("utf8");
        const eq = rec.indexOf("=");
        if (eq > 0) pax[rec.slice(0, eq)] = rec.slice(eq + 1);
        i += len;
      }
      continue;
    }
    if (type === "g") continue;
    const full = pax.path || longName || name;
    const link = pax.linkpath || longLink || field(157, 100);
    pax = {}; longName = null; longLink = null;
    if (type === "0" || type === "7") yield { path: full, type: "file", mode, data };
    else if (type === "2") yield { path: full, type: "symlink", mode, data: Buffer.from(link, "utf8") };
    else if (type === "5") yield { path: full.replace(/\/+$/, ""), type: "dir", mode, data: Buffer.alloc(0) };
  }
}

// ---------- globs: ** = any depth, * = within one name, ? = one character ----------
export function globToRe(g) {
  let re = "";
  const s = String(g);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "*" && s[i + 1] === "*") {
      i++;
      if (s[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
// Bug hunt 2026-12-13: a glob such as "*a*a*a*a*a*a*a*a*a*a*a*a*b" becomes a regex that backtracks practically forever
// on a long name of a's, and froze the whole runner (all connections). Each matcher now tests through a time-limited
// regexRunner (safe-regex.mjs) shared by the call.
async function selected(path,inc,exc){
  let include=!inc.length;
  for(const r of inc)if(await r.test(path)){include=true;break}
  if(!include)return false;
  for(const r of exc)if(await r.test(path))return false;
  return true;
}
function globList(v, what, rx) {
  if (v === undefined || v === null) return [];
  const arr = Array.isArray(v) ? v : String(v).split(",");
  const out = arr.map((x) => String(x).trim()).filter(Boolean);
  if (out.length > 50 || out.some((x) => x.length > 300)) throw new Error(`${what}: at most 50 patterns of up to 300 characters`);
  return out.map((g) => { const re = globToRe(g); return { test: (p) => rx.test(re, p) }; });
}

// ---------- zip (deterministic, no zip64: the folder limit keeps it far below 4 GB) ----------
let CRC_TABLE = null;
export function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_TABLE[n] = c >>> 0; }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
const DOS_TIME = 0;
// entries: [{ name, data: Buffer, unixMode }] (already sorted)
export function buildZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const crc = crc32(e.data);
    let method = 0, body = e.data;
    if (e.data.length > 0) {
      const d = zlib.deflateRawSync(e.data, { level: 6 });
      if (d.length < e.data.length) { method = 8; body = d; }
    }
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(DOS_TIME, 10); lh.writeUInt16LE(DOS_DATE, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10); ch.writeUInt16LE(DOS_TIME, 12); ch.writeUInt16LE(DOS_DATE, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(((e.unixMode & 0xffff) << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, body);
    centrals.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, end]);
}

// ---------- tool definition ----------
const S = (props, required) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "integer", description });
const bool = (description) => ({ type: "boolean", description });
const strList = (description) => ({ type: "array", items: { type: "string" }, maxItems: 50, description });

export const FOLDER_TOOLS = [
  {
    name: "download_folder",
    description:
      "Download a whole folder (all sub-folders and files) of a repository in ONE call: the runner fetches the repository " +
      "archive once and keeps only that folder (in a repository over 150 MB it reads just that folder's files instead, at most " +
      "2,000). format \"zip\" (default): returns the zip's size, SHA-256, a file manifest " +
      "(path, bytes, mode, git_blob_sha) and a base64 slice of the zip - call again with offset = next_offset and " +
      "ref = the returned commit until next_offset is null, then decode each slice, join the bytes and check sha256. With save_to the zip " +
      "is committed to a repository instead (for chats that can't take big replies). format \"files\": the manifest plus " +
      "the content of small files (bigger ones list read_calls pinned to the commit), paged with file_offset. path \"\" = whole repository. Limits: folder <= 200 MB, " +
      "<= 20,000 files; Git LFS files come back as pointer files.",
    inputSchema: S({
      owner: str("Repository owner (user or organization)"), repo: str("Repository name"),
      path: str("Folder path, e.g. docs/specs (\"\" = whole repository)"),
      ref: str("Branch, tag or commit (default: default branch). For follow-up slices pass the commit from the first answer"),
      include: strList("Optional globs (relative to the folder) to keep, e.g. [\"**/*.v\", \"README.md\"]"),
      exclude: strList("Optional globs (relative to the folder) to drop, e.g. [\"build/**\"]"),
      format: { type: "string", enum: ["zip", "files"], description: "zip (default) or files" },
      offset: num("zip: start byte of the slice (default 0)"),
      length: num("zip: bytes in this slice (default max_inline_bytes)"),
      max_inline_bytes: num("Largest content returned inline (default 30000, max 200000)"),
      expected_sha256: str("zip: refuse if the zip's SHA-256 differs (use it on follow-up slices)"),
      file_offset: num("files: first file of this page (default 0)"),
      file_limit: num("files: files in this page (default 100, max 1000)"),
      manifest_offset: num("zip: first manifest entry returned (default 0)"),
      manifest_limit: num("zip: manifest entries returned (default 200, max 2000; 0 = none)"),
      save_to: {
        type: "object",
        description: "Commit the zip to a repository instead of returning it (up to 100 MB)",
        properties: {
          owner: str("Target owner"), repo: str("Target repository"), branch: str("Target branch"),
          path: str("Target file path, e.g. downloads/docs.zip"), message: str("Commit message (optional)"),
          overwrite: bool("Replace an existing file at path"),
        },
        required: ["owner", "repo", "branch", "path"],
        additionalProperties: false,
      },
    }, ["owner", "repo", "path"]),
  },
];

function intArg(v, def, min, max, what) {
  if (v === undefined || v === null) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${what} must be a whole number from ${min} to ${max}`);
  return n;
}

export function makeFolderTools({ gh, now = () => Date.now(), cacheMaxBytes = CACHE_MAX_BYTES }) {
  const cache = new Map(); // key -> { at, result }
  const stats = { calls: 0, archives: 0, cache_hits: 0 };

  async function resolveCommit(owner, repo, ref) {
    if (ref && SHA_RE.test(String(ref).toLowerCase())) return String(ref).toLowerCase();
    let r = ref;
    if (!r) r = (await gh("GET", `/repos/${owner}/${repo}`)).data.default_branch;
    const c = await gh("GET", `/repos/${owner}/${repo}/commits/${encPath(r)}`);
    if (!c.data || !SHA_RE.test(String(c.data.sha))) throw new Error(`ref ${r} not found in ${owner}/${repo}`);
    return c.data.sha;
  }

  function remember(key, result) {
    const t = now();
    for (const [k, v] of cache) if (t - v.at >= CACHE_TTL_MS) cache.delete(k);
    cache.set(key, { at: t, result });
    trimCache(result);
  }
  const bytes = () => [...cache.values()].reduce((n, { result }) =>
    n + (result.total || 0) + (result.zip?.length || 0), 0);
  function trimCache(active) {
    // The limit governs coexistence, not admission. A files-mode hit can
    // materialize its ZIP later, when the active entry is the oldest one.
    const CACHE_MAX_BYTES = cacheMaxBytes;
    while (cache.size > 1 && (cache.size > CACHE_MAX || bytes() > CACHE_MAX_BYTES)) {
      for (const [key, entry] of cache) {
        if (entry.result === active) continue;
        cache.delete(key);
        break;
      }
    }
  }
  async function collect(a, commit, folder) {
    for (const [k, v] of cache) if (now() - v.at >= CACHE_TTL_MS) cache.delete(k); // G20
    const key = JSON.stringify([a.owner.toLowerCase(), a.repo.toLowerCase(), commit, folder, a.include || null, a.exclude || null]);
    const hit = cache.get(key);
    if (hit && now() - hit.at < CACHE_TTL_MS) { stats.cache_hits++; return hit.result; }
    const rx = regexRunner();
    const inc = globList(a.include, "include", rx), exc = globList(a.exclude, "exclude", rx);
    const info = await repoInfo(gh, a.owner, a.repo);
    if (folder && info.bytes > BIG_REPO_BYTES) {
      const result = await collectByTree(a, commit, folder, inc, exc, info);
      remember(key, result);
      return result;
    }
    if (info.bytes > LIMITS.tarball) {
      throw new Error(`repository is about ${mb(info.bytes)}, too large to download whole (archive limit ${mb(LIMITS.tarball)}). ` +
        "Pass path = a folder: then only that folder's files are read");
    }
    const tgz = await gh("GET", `/repos/${a.owner}/${a.repo}/tarball/${commit}`, undefined, { raw: true });
    stats.archives++;
    if (tgz.length > LIMITS.tarball) {
      throw new Error(`repository archive is too large (${mb(tgz.length)}, limit ${mb(LIMITS.tarball)}). ` +
        "Pass path = a folder: in a big repository only that folder's files are read");
    }
    let tar;
    try { tar = zlib.gunzipSync(tgz, { maxOutputLength: LIMITS.unpacked }); } catch (e) { throw new Error(`could not unpack the archive (${String(e.message).slice(0, 120)}); repository over 1 GB unpacked?`); }
    const pre = folder ? `${folder}/` : "";
    const files = [];
    let total = 0, isFile = false, sawFolder = !folder, seen = 0;
    for (const e of untarEntries(tar)) {
      const p = e.path.split("/").slice(1).join("/"); // drop "<owner>-<repo>-<sha>/"
      if (!p) continue;
      if (folder && p === folder) { if (e.type === "dir") sawFolder = true; else isFile = true; continue; }
      if (pre && !p.startsWith(pre)) continue;
      sawFolder = true;
      if (e.type === "dir") continue; // git keeps no empty folders; every folder shows up through its files
      const rel = p.slice(pre.length);
      seen++;
      if(!await selected(rel,inc,exc))continue;
      total += e.data.length;
      if (files.length + 1 > LIMITS.files) throw new Error(`folder has more than ${LIMITS.files} files; narrow it with path / include / exclude`);
      if (total > LIMITS.folder) throw new Error(`folder is over ${LIMITS.folder} bytes; narrow it with path / include / exclude`);
      const exec = e.type === "file" && (e.mode & 0o111) !== 0;
      files.push({
        path: rel, type: e.type, bytes: e.data.length, mode: e.type === "symlink" ? "120000" : exec ? "100755" : "100644",
        git_blob_sha: gitBlobSha(e.data), data: Buffer.from(e.data), // G20: a copy, not a view into the whole archive
        lfs_pointer: e.type === "file" && e.data.length < 300 && e.data.subarray(0, LFS_HEAD.length).toString("utf8") === LFS_HEAD,
      });
    }
    if (isFile) throw new Error(`${folder} is a file, not a folder; use read_file_any_size`);
    if (!sawFolder) throw new Error(`folder ${folder} not found at ${commit}`);
    files.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
    const result = { files, total, seen };
    remember(key, result);
    return result;
  }

  // Big repository (big-repo.mjs): the folder's git tree, then each file as a blob. Same result shape as the archive
  // route (git trees list no empty folders either, so the file lists match).
  async function collectByTree(a, commit, folder, inc, exc, info) {
    const all = await folderTree(gh, a.owner, a.repo, commit, folder);
    const entries=[];
    for(const e of all)if(await selected(e.path,inc,exc))entries.push(e);
    if (entries.length > TREE_ROUTE.files) {
      throw new Error(`folder has ${entries.length} files. The repository is about ${mb(info.bytes)}, so download_folder reads a ` +
        `folder file by file, at most ${TREE_ROUTE.files} files: narrow it with path / include / exclude`);
    }
    const total = entries.reduce((n, e) => n + e.size, 0);
    if (total > LIMITS.folder) throw new Error(`folder is over ${LIMITS.folder} bytes; narrow it with path / include / exclude`);
    stats.tree_reads = (stats.tree_reads || 0) + 1;
    const datas = await mapLimit(entries, TREE_ROUTE.concurrency, (e) => blobBytes(gh, a.owner, a.repo, e.sha));
    const files = entries.map((e, i) => {
      const data = datas[i];
      const symlink = e.mode === "120000";
      return {
        path: e.path, type: symlink ? "symlink" : "file", bytes: data.length,
        mode: symlink ? "120000" : e.mode === "100755" ? "100755" : "100644",
        git_blob_sha: gitBlobSha(data), data,
        lfs_pointer: !symlink && data.length < 300 && data.subarray(0, LFS_HEAD.length).toString("utf8") === LFS_HEAD,
      };
    });
    return { files, total: files.reduce((n, f) => n + f.bytes, 0), seen: all.length, route: "folder files (big repository)" };
  }

  function zipOf(res) {
    if (!res.zip) {
      res.zip = buildZip(res.files.map((f) => ({
        name: f.path, data: f.data, unixMode: f.mode === "120000" ? 0o120777 : f.mode === "100755" ? 0o100755 : 0o100644,
      })));
      res.zipSha = sha256(res.zip);
      trimCache(res);
    }
    return res.zip;
  }

  const meta = (f) => ({ path: f.path, bytes: f.bytes, mode: f.mode, git_blob_sha: f.git_blob_sha, ...(f.type === "symlink" ? { symlink: true } : {}), ...(f.lfs_pointer ? { lfs_pointer: true } : {}) });

  async function download_folder(a) {
    stats.calls++;
    checkRepo(a.owner, a.repo);
    if (typeof a.path !== "string") throw new Error("path is required (\"\" = whole repository)");
    const folder = a.path.replace(/^\/+|\/+$/g, "");
    if (folder) checkReadPath(folder);
    if (/(^|\/)\.\.?(\/|$)|\/\//.test(folder)) throw new Error("bad path");
    const format = a.format === undefined ? "zip" : a.format;
    if (format !== "zip" && format !== "files") throw new Error("format must be zip or files");
    const maxInline = intArg(a.max_inline_bytes, DEFAULT_INLINE, 0, MAX_INLINE, "max_inline_bytes");
    if (a.save_to !== undefined) {
      if (format !== "zip") throw new Error("save_to works with format zip");
      const t = a.save_to || {};
      checkRepo(t.owner, t.repo);
      checkWritePath(t.path);
      if (typeof t.branch !== "string" || !t.branch) throw new Error("save_to.branch is required");
    }
    const commit = await resolveCommit(a.owner, a.repo, a.ref);
    const res = await collect(a, commit, folder);
    const lfs = res.files.filter((f) => f.lfs_pointer).length;
    const base = {
      owner: a.owner, repo: a.repo, path: folder, ref: a.ref || null, commit, format,
      file_count: res.files.length, total_bytes: res.total, ...(res.route ? { route: res.route } : {}),
      ...(lfs ? { lfs_pointers: lfs, lfs_note: "Git LFS files are returned as their pointer files (fetch real content with a git session)" } : {}),
      // Bug hunt 2026-12-10: include ["**/*.zzz"] on a 3-file folder answered file_count 0 + "all files returned".
      ...((a.include || a.exclude) && !res.files.length && res.seen
        ? { filter_note: `include / exclude matched none of the ${res.seen} file(s) in the folder; the globs are relative to the folder (e.g. "**/*.md", not "${folder ? `${folder}/` : ""}...")` } : {}),
    };

    if (format === "files") {
      const fo = intArg(a.file_offset, 0, 0, LIMITS.files, "file_offset");
      const fl = intArg(a.file_limit, 100, 1, 1000, "file_limit");
      const page = res.files.slice(fo, fo + fl);
      let budget = maxInline;
      const out = page.map((f) => {
        const m = { ...meta(f), sha256: sha256(f.data) };
        if (f.data.length > budget) {
          const p = `${folder ? `${folder}/` : ""}${f.path}`;
          m.content_note = `not inline (${f.bytes} bytes; budget left ${budget}); run the read_calls in order`;
          // Pinned to the commit, so the parts match this listing even if the branch moves.
          Object.assign(m, readCalls("read_file_any_size", { owner: a.owner, repo: a.repo, path: p, ref: commit }, 0, f.data.length, maxInline || undefined));
          return m;
        }
        budget -= f.data.length;
        if (isUtf8Text(f.data)) m.text = f.data.toString("utf8"); else m.content_base64 = f.data.toString("base64");
        return m;
      });
      const next = fo + page.length < res.files.length ? fo + page.length : null;
      const past = fo > 0 && fo >= res.files.length ? { offset_note: `file_offset ${fo} is past the last file (${res.files.length} file(s)); nothing returned - start at 0` } : {};
      return { ...base, ...past, file_offset: fo, returned: out.length, next_file_offset: next, files: out,
        how_to_use: next === null ? "all files returned" : `call again with file_offset ${next} and ref ${commit}` };
    }

    const zip = zipOf(res);
    if (a.expected_sha256 && String(a.expected_sha256).toLowerCase() !== res.zipSha) {
      throw new Error(`zip SHA-256 is ${res.zipSha}, not ${a.expected_sha256} (did you pass ref = the commit ${commit}?)`);
    }
    const mo = intArg(a.manifest_offset, 0, 0, LIMITS.files, "manifest_offset");
    const ml = intArg(a.manifest_limit, 200, 0, 2000, "manifest_limit");
    const manifest = res.files.slice(mo, mo + ml).map(meta);
    const manNext = ml && mo + manifest.length < res.files.length ? mo + manifest.length : null;
    const zipInfo = { name: `${(folder || a.repo).split("/").pop()}.zip`, bytes: zip.length, sha256: res.zipSha };

    if (a.save_to) {
      const t = a.save_to;
      if (zip.length > LIMITS.saveZip) throw new Error(`zip is ${zip.length} bytes, over GitHub's 100 MB file limit; narrow the folder or fetch it in slices`);
      const r = await commitChanges(withModePreserve(gh), {
        owner: t.owner, repo: t.repo, branch: t.branch,
        message: t.message || `download_folder ${a.owner}/${a.repo}:${folder || "/"} @ ${commit.slice(0, 8)}`,
        build: async (head) => {
          if (!t.overwrite && (await pathKind(gh, t.owner, t.repo, t.path, head)) !== "none") {
            throw new Error(`${t.path} already exists in ${t.owner}/${t.repo} (pass save_to.overwrite: true); nothing written`);
          }
          return [{ path: t.path, bytes: zip }];
        },
      });
      const f = r.files[t.path] || {};
      return { ...base, zip: zipInfo, manifest_offset: mo, manifest, manifest_next_offset: manNext,
        saved: { owner: t.owner, repo: t.repo, branch: t.branch, path: t.path, commit: r.commit, git_blob_sha: f.blob_sha, bytes: zip.length,
          html_url: `https://github.com/${t.owner}/${t.repo}/blob/${encPath(t.branch)}/${encPath(t.path)}` } };
    }

    const off = intArg(a.offset, 0, 0, Number.MAX_SAFE_INTEGER, "offset");
    const want = a.length === undefined ? maxInline : intArg(a.length, 0, 0, Number.MAX_SAFE_INTEGER, "length");
    const start = Math.min(off, zip.length);
    const slice = zip.subarray(start, Math.min(zip.length, start + Math.min(want,maxInline)));
    const out = { ...base, zip: zipInfo, manifest_offset: mo, manifest, manifest_next_offset: manNext,
      slice: { offset: start, length: slice.length, sha256: sha256(slice) } };
    if (off > 0 && off >= zip.length) out.offset_note = `offset ${off} is past the end of the zip (${zip.length} bytes); nothing returned - start at 0`;
    out.content_base64 = slice.toString('base64');
    // agent review 2026-12-13: length 0 (or max_inline_bytes 0 without length) gave an empty slice with next_offset
    // unchanged, so a client following next_offset looped forever. A continuation must always move forward.
    out.next_offset = !out.content_note && slice.length > 0 && start + slice.length < zip.length ? start + slice.length : null;
    if (!slice.length && start < zip.length) out.how_to_use = `no bytes asked for (length / max_inline_bytes 0); pass a length of at least 1 to read the zip from offset ${start}`;
    else out.how_to_use = out.next_offset === null
      ? "last slice: base64-decode each slice, join the bytes in offset order, check zip.sha256"
      : `call again with offset ${out.next_offset}, ref ${commit} and expected_sha256 ${res.zipSha}`;
    return out;
  }

  return { tools: { download_folder }, stats: () => ({ ...stats, cached: cache.size, cached_bytes: bytes() }) };
}
