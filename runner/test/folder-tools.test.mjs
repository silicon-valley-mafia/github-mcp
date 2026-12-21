import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { gitBlobSha, pathKind } from "../aggregator.mjs";
import { FOLDER_TOOLS, makeFolderTools, untarEntries, globToRe, buildZip, crc32, LIMITS } from "../folder-tools.mjs";

process.env.ALLOWED_OWNERS = "me";
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const ok = (data, status = 200) => ({ status, data });
const COMMIT = "a".repeat(40);

// ---- tar writer: [path, content, {mode, type, link}] -> gzip, like GitHub's tarball (top folder me-r-<sha>/) ----
function header(name, size, mode, type, link = "") {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, "utf8");
  h.write(mode.toString(8).padStart(7, "0") + "\0", 100);
  h.write("0000000\0", 108); h.write("0000000\0", 116);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write(link, 157);
  h.write("ustar\0" + "00", 257);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}
const pad = (b) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
function tarball(entries, top = "me-r-aaaaaaa") {
  const parts = [header("pax_global_header", 0, 0o666, "g")];
  for (const [p, content, o = {}] of entries) {
    const full = `${top}/${p}`;
    const data = Buffer.from(content ?? "");
    const type = o.type || "0";
    if (Buffer.byteLength(full) > 100) {
      const rec = ` path=${full}\n`;
      let len = rec.length + 1; // "LEN path=...\n", LEN counts its own digits
      while (String(len).length + rec.length !== len) len = String(len).length + rec.length;
      const body = Buffer.from(`${len}${rec}`);
      parts.push(header("PaxHeader", body.length, 0o644, "x"), pad(body));
    }
    const size = type === "0" ? data.length : 0;
    parts.push(header(full.slice(0, 100), size, o.mode ?? (type === "5" ? 0o775 : 0o664), type, o.link || ""));
    if (size) parts.push(pad(data));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

// ---- tiny zip reader for checks ----
function readZip(buf) {
  const e = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const n = buf.readUInt16LE(e + 10), cdOff = buf.readUInt32LE(e + 16);
  const out = [];
  let p = cdOff;
  for (let i = 0; i < n; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const attr = buf.readUInt32LE(p + 38), loff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString("utf8");
    const lnlen = buf.readUInt16LE(loff + 26), lelen = buf.readUInt16LE(loff + 28);
    const body = buf.subarray(loff + 30 + lnlen + lelen, loff + 30 + lnlen + lelen + csize);
    const data = method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body);
    assert.equal(data.length, usize); assert.equal(crc32(data), crc);
    out.push({ name, data, mode: attr >>> 16 });
    p += 46 + nlen + elen + clen;
  }
  return out;
}

const BIN = crypto.randomBytes(5000);
const LONG = `docs/${"deep-folder-name/".repeat(6)}file.txt`;
const ENTRIES = [
  ["README.md", "root readme"],
  ["docs", null, { type: "5" }],
  ["docs/a.md", "alpha\n"],
  ["docs/sub", null, { type: "5" }],
  ["docs/sub/b.txt", "bravo ".repeat(200)],
  ["docs/sub/deeper/c.bin", BIN],
  ["docs/sub/deeper/run.sh", "#!/bin/sh\necho hi\n", { mode: 0o775 }],
  ["docs/link", null, { type: "2", link: "a.md" }],
  ["docs/big.lfs", "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n"],
  [LONG, "long name"],
  ["docsX/not-mine.txt", "no"],
];

function fakeGh(tgz, { onWrite } = {}) {
  const calls = [];
  const repoFiles = new Map(); // written paths in target repo
  let head = "h".repeat(40);
  const gh = async (method, url, body, opts = {}) => {
    calls.push({ method, url });
    if (method === "GET" && url === "/repos/me/r") return ok({ default_branch: "main" });
    if (method === "GET" && url === "/repos/me/r/commits/main") return ok({ sha: COMMIT });
    if (method === "GET" && /^\/repos\/me\/r\/commits\//.test(url)) { const e = new Error("GitHub API 404: No commit found"); e.status = 404; throw e; }
    if (method === "GET" && /^\/repos\/me\/r\/tarball\//.test(url)) { assert.ok(opts.raw); return tgz; }
    // target repo for save_to
    if (method === "GET" && /^\/repos\/me\/t\/git\/ref\/heads\//.test(url)) return ok({ object: { sha: head } });
    if (method==='GET' && url.includes('/git/trees/')) return ok({tree:[{type:'blob',mode:'100755',path:'dl/docs.zip'}]});
    if (method === "GET" && /^\/repos\/me\/t\/git\/commits\//.test(url)) return ok({ tree: { sha: "t".repeat(40) } });
    if (method === "GET" && /^\/repos\/me\/t\/contents/.test(url)) {
      const dir = decodeURIComponent(url.split("?")[0].replace("/repos/me/t/contents", "").replace(/^\//, ""));
      const list = [...repoFiles.keys()].filter((p) => (dir ? p.startsWith(dir + "/") : true)).map((p) => ({ name: p.slice(dir ? dir.length + 1 : 0).split("/")[0], type: "file" }));
      return list.length ? ok(list) : { status: 404, data: {} };
    }
    if (method === "POST" && url === "/repos/me/t/git/blobs") { const b = Buffer.from(body.content, "base64"); return ok({ sha: gitBlobSha(b) }); }
    if (method === "POST" && url === "/repos/me/t/git/trees") { gh.lastTree=body.tree; for (const t of body.tree) repoFiles.set(t.path, t.sha); return ok({ sha: "n".repeat(40) }); }
    if (method === "POST" && url === "/repos/me/t/git/commits") return ok({ sha: "c".repeat(40) });
    if (method === "PATCH" && /^\/repos\/me\/t\/git\/refs\/heads\//.test(url)) { head = body.sha; onWrite && onWrite(); return ok({}); }
    throw new Error(`unexpected ${method} ${url}`);
  };
  gh.calls = calls;
  gh.repoFiles = repoFiles;
  return gh;
}

test("download_folder: tool definition", () => {
  assert.deepEqual(FOLDER_TOOLS.map((t) => t.name), ["download_folder"]);
  assert.deepEqual(FOLDER_TOOLS[0].inputSchema.required, ["owner", "repo", "path"]);
});

test("untarEntries: modes, symlinks, dirs, pax long names", () => {
  const got = [...untarEntries(zlib.gunzipSync(tarball(ENTRIES)))];
  const by = Object.fromEntries(got.map((e) => [e.path.split("/").slice(1).join("/"), e]));
  assert.equal(by["docs/sub/deeper/run.sh"].mode & 0o111, 0o111);
  assert.equal(by["docs/a.md"].mode & 0o111, 0);
  assert.equal(by["docs/link"].type, "symlink");
  assert.equal(by["docs/link"].data.toString(), "a.md");
  assert.equal(by["docs/sub"].type, "dir");
  assert.equal(by[LONG].data.toString(), "long name");
  assert.ok(by["docs/sub/deeper/c.bin"].data.equals(BIN));
});

test("globToRe: ** any depth, * one name, ? one char", () => {
  assert.ok(globToRe("**/*.md").test("a.md"));
  assert.ok(globToRe("**/*.md").test("x/y/a.md"));
  assert.ok(!globToRe("*.md").test("x/a.md"));
  assert.ok(globToRe("sub/**").test("sub/deeper/c.bin"));
  assert.ok(globToRe("?.md").test("a.md"));
  assert.ok(!globToRe("a.md").test("aXmd"), "dot is literal");
});

test("buildZip: deterministic, readable, crc ok", () => {
  const e = [{ name: "a.txt", data: Buffer.from("hello hello hello hello"), unixMode: 0o100644 }, { name: "e", data: Buffer.alloc(0), unixMode: 0o100755 }];
  const z1 = buildZip(e), z2 = buildZip(e);
  assert.ok(z1.equals(z2));
  const r = readZip(z1);
  assert.equal(r[0].data.toString(), "hello hello hello hello");
  assert.equal(r[1].mode, 0o100755);
});

test("zip: whole folder in >= 2 slices, same SHA-256, every blob sha matches, one archive download", async () => {
  const gh = fakeGh(tarball(ENTRIES));
  const { tools, stats } = makeFolderTools({ gh });
  const first = await tools.download_folder({ owner: "me", repo: "r", path: "docs/", max_inline_bytes: 1000 });
  assert.equal(stats().cached_bytes, first.zip.bytes + first.manifest.reduce((n,f)=>n+f.bytes,0), 'T-19: include retained ZIP');
  assert.equal(first.commit, COMMIT);
  assert.equal(first.file_count, 7);
  assert.ok(first.next_offset > 0);
  const parts = [Buffer.from(first.content_base64, "base64")];
  let off = first.next_offset, n = 1;
  while (off !== null) {
    const r = await tools.download_folder({ owner: "me", repo: "r", path: "docs", ref: first.commit, offset: off, max_inline_bytes: 1000, expected_sha256: first.zip.sha256, manifest_limit: 0 });
    assert.equal(r.slice.offset, off);
    assert.deepEqual(r.manifest, []);
    parts.push(Buffer.from(r.content_base64, "base64"));
    off = r.next_offset; n++;
  }
  assert.ok(n >= 2);
  const zip = Buffer.concat(parts);
  assert.equal(zip.length, first.zip.bytes);
  assert.equal(sha256(zip), first.zip.sha256);
  const files = readZip(zip);
  assert.deepEqual(files.map((f) => f.name), first.manifest.map((m) => m.path));
  for (const f of files) {
    const m = first.manifest.find((x) => x.path === f.name);
    assert.equal(gitBlobSha(f.data), m.git_blob_sha, f.name);
  }
  const src = Object.fromEntries(ENTRIES.map(([p, c]) => [p, c]));
  for (const f of files) if (src[`docs/${f.name}`] !== undefined && src[`docs/${f.name}`] !== null) assert.ok(f.data.equals(Buffer.from(src[`docs/${f.name}`])), f.name);
  assert.equal(files.find((f) => f.name === "sub/deeper/run.sh").mode, 0o100755);
  assert.equal(files.find((f) => f.name === "a.md").mode, 0o100644);
  assert.equal(files.find((f) => f.name === "link").mode, 0o120777);
  assert.equal(first.manifest.find((m) => m.path === "link").symlink, true);
  assert.ok(!files.some((f) => f.name.includes("not-mine")), "docsX/ is not docs/");
  assert.equal(first.lfs_pointers, 1);
  assert.equal(first.manifest.find((m) => m.path === "big.lfs").lfs_pointer, true);
  assert.equal(gh.calls.filter((c) => c.url.includes("/tarball/")).length, 1, "archive downloaded once");
  assert.equal(gh.calls.filter((c) => c.url.includes("/commits/")).length, 1, "commit sha passed later: no lookup");
  assert.equal(stats().archives, 1);
  // a fresh runner (no cache) builds the very same zip
  const again = await makeFolderTools({ gh: fakeGh(tarball(ENTRIES)) }).tools.download_folder({ owner: "me", repo: "r", path: "docs", ref: COMMIT });
  assert.equal(again.zip.sha256, first.zip.sha256);
});

test("zip: whole repository, include / exclude, expected_sha256 mismatch refused", async () => {
  const t = makeFolderTools({ gh: fakeGh(tarball(ENTRIES)) }).tools;
  const all = await t.download_folder({ owner: "me", repo: "r", path: "" });
  assert.equal(all.file_count, 9);
  const md = await t.download_folder({ owner: "me", repo: "r", path: "docs", include: ["**/*.md", "**/*.txt"], exclude: ["deep-folder-name/**"] });
  assert.deepEqual(md.manifest.map((m) => m.path), ["a.md", "sub/b.txt"]);
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "docs", expected_sha256: "0".repeat(64) }), /zip SHA-256 is/);
});

test("files: every file exactly once across pages, budget respected", async () => {
  const t = makeFolderTools({ gh: fakeGh(tarball(ENTRIES)) }).tools;
  const seen = [];
  let fo = 0, pages = 0;
  while (fo !== null) {
    const r = await t.download_folder({ owner: "me", repo: "r", path: "docs", format: "files", file_offset: fo, file_limit: 3, max_inline_bytes: 2000 });
    let inline = 0;
    for (const f of r.files) {
      seen.push(f.path);
      if (f.text !== undefined) { inline += Buffer.byteLength(f.text); assert.equal(gitBlobSha(Buffer.from(f.text)), f.git_blob_sha); }
      if (f.content_base64 !== undefined) inline += Buffer.from(f.content_base64, "base64").length;
    }
    assert.ok(inline <= 2000);
    fo = r.next_file_offset; pages++;
  }
  assert.equal(pages, 3);
  assert.equal(seen.length, 7);
  assert.equal(new Set(seen).size, 7);
  const big = await t.download_folder({ owner: "me", repo: "r", path: "docs/sub/deeper", format: "files", max_inline_bytes: 100 });
  const c = big.files.find((f) => f.path === "c.bin");
  assert.match(c.content_note, /not inline .*run the read_calls in order/);
  // #83 P2: exact follow-up calls, pinned to the listed commit, parts of max_inline_bytes covering the whole file
  assert.ok(c.read_calls.length >= 1);
  assert.deepEqual(c.read_calls[0], { tool: "read_file_any_size", arguments: { owner: "me", repo: "r", path: "docs/sub/deeper/c.bin", ref: big.commit, offset: 0, length: Math.min(100, c.bytes), max_inline_bytes: Math.min(100,c.bytes) } });
  assert.match(big.commit, /^a{40}$/);
  const covered = c.read_calls.reduce((n, k) => n + k.arguments.length, 0);
  assert.equal(c.read_calls_next_offset === null ? covered : c.read_calls_next_offset, c.read_calls_next_offset === null ? c.bytes : covered);
  assert.equal(big.files.find((f) => f.path === "run.sh").read_calls, undefined, "inline files carry no calls");
  assert.equal(big.files.find((f) => f.path === "run.sh").text, "#!/bin/sh\necho hi\n");
  // the budget is shared by the page: b.txt (1200 B) uses it up, so run.sh (18 B) no longer fits in 1210
  const sub = await t.download_folder({ owner: "me", repo: "r", path: "docs/sub", format: "files", max_inline_bytes: 1210 });
  assert.deepEqual(sub.files.map((f) => f.path), ["b.txt", "deeper/c.bin", "deeper/run.sh"]);
  assert.equal(sub.files[0].text.length, 1200);
  assert.match(sub.files[2].content_note, /budget left 10/);
});

test("zip: same bytes whatever order the archive lists files in (sorted, deterministic)", async () => {
  const a = await makeFolderTools({ gh: fakeGh(tarball(ENTRIES)) }).tools.download_folder({ owner: "me", repo: "r", path: "docs" });
  const b = await makeFolderTools({ gh: fakeGh(tarball(ENTRIES.slice().reverse())) }).tools.download_folder({ owner: "me", repo: "r", path: "docs" });
  const names = a.manifest.map((m) => m.path);
  assert.deepEqual(names, names.slice().sort());
  assert.equal(b.zip.sha256, a.zip.sha256);
});

test("limits: exactly LIMITS.files files is allowed, one more is refused", async () => {
  const keep = LIMITS.files;
  try {
    LIMITS.files = 7;
    const r = await makeFolderTools({ gh: fakeGh(tarball(ENTRIES)) }).tools.download_folder({ owner: "me", repo: "r", path: "docs" });
    assert.equal(r.file_count, 7);
    LIMITS.files = 6;
    await assert.rejects(makeFolderTools({ gh: fakeGh(tarball(ENTRIES)) }).tools.download_folder({ owner: "me", repo: "r", path: "docs" }), /more than 6 files/);
  } finally { LIMITS.files = keep; }
});

test("errors: file path, missing folder, foreign owner, bad args, limits", async () => {
  const gh = fakeGh(tarball(ENTRIES));
  const t = makeFolderTools({ gh }).tools;
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "docs/a.md" }), /is a file/);
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "nope" }), /not found/);
  await assert.rejects(t.download_folder({ owner: "octocat", repo: "r", path: "" }), /not allowed/);
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "../x" }), /bad path/);
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "docs", format: "tar" }), /format/);
  await assert.rejects(t.download_folder({ owner: "me", repo: "r" }), /path is required/);
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "docs", ref: "nope" }), /404/);
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "docs", file_limit: 5000, format: "files" }), /file_limit/);
  const keep = LIMITS.files;
  LIMITS.files = 3;
  try {
    await assert.rejects(makeFolderTools({ gh }).tools.download_folder({ owner: "me", repo: "r", path: "docs" }), /more than 3 files/);
  } finally { LIMITS.files = keep; }
  const keepF = LIMITS.folder;
  LIMITS.folder = 1000;
  try {
    await assert.rejects(makeFolderTools({ gh }).tools.download_folder({ owner: "me", repo: "r", path: "docs" }), /over 1000 bytes/);
  } finally { LIMITS.folder = keepF; }
});

test("save_to: commits the zip, refuses overwrite, write-path rules", async () => {
  const gh = fakeGh(tarball(ENTRIES));
  const t = makeFolderTools({ gh }).tools;
  const r = await t.download_folder({ owner: "me", repo: "r", path: "docs", save_to: { owner: "me", repo: "t", branch: "main", path: "dl/docs.zip" } });
  assert.equal(r.saved.commit, "c".repeat(40));
  assert.equal(r.saved.bytes, r.zip.bytes);
  assert.equal(r.content_base64, undefined, "no inline content with save_to");
  assert.ok(gh.repoFiles.has("dl/docs.zip"));
  assert.equal(r.saved.git_blob_sha, gh.repoFiles.get("dl/docs.zip"));
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "docs", save_to: { owner: "me", repo: "t", branch: "main", path: "dl/docs.zip" } }), /already exists/);
  const r2 = await t.download_folder({ owner: "me", repo: "r", path: "docs", save_to: { owner: "me", repo: "t", branch: "main", path: "dl/docs.zip", overwrite: true } });
  assert.equal(gh.lastTree[0].mode,'100755','T-15 overwrite keeps executable');
  assert.equal(r2.saved.path, "dl/docs.zip");
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "docs", save_to: { owner: "me", repo: "t", branch: "main", path: ".github/workflows/x.zip" } }), /refused path/);
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "docs", save_to: { owner: "octocat", repo: "t", branch: "main", path: "x.zip" } }), /not allowed/);
  await assert.rejects(t.download_folder({ owner: "me", repo: "r", path: "docs", format: "files", save_to: { owner: "me", repo: "t", branch: "main", path: "x.zip" } }), /format zip/);
});

// Bug hunt 2026-12-13: a backtracking glob froze the whole runner; globs now test under a time limit (safe-regex.mjs).
import { setRegexBudget } from "../safe-regex.mjs";
test("download_folder: a runaway include glob fails fast instead of freezing the runner", async () => {
  setRegexBudget(150);
  try {
    const name = "a".repeat(60);
    const { tools } = makeFolderTools({ gh: fakeGh(tarball([[`docs/${name}`, "x"], ["docs/b.md", "y"]])) });
    const t0 = Date.now();
    await assert.rejects(tools.download_folder({ owner: "me", repo: "r", path: "docs", include: ["*a".repeat(12) + "*b"] }), /ran for more than/);
    assert.ok(Date.now() - t0 < 5000);
    const r = await tools.download_folder({ owner: "me", repo: "r", path: "docs", include: ["*.md"], format: "files" });
    assert.deepEqual(r.files.map((f) => f.path), ["b.md"], "ordinary globs still work");
  } finally { setRegexBudget(); }
});

// agent review 2026-12-13: (1) a zero-byte request must not hand back a next_offset that does not move (endless loop);
// (2) with 1,000+ entries in the folder (GitHub's listing cap) the exact path decides, not a guess of "file".
test("zip: length 0 / max_inline_bytes 0 never returns a next_offset that does not advance", async () => {

  const gh = fakeGh(tarball(ENTRIES));
  const { tools } = makeFolderTools({ gh });
  for (const extra of [{ length: 0 }, { max_inline_bytes: 0 }]) {
    const r = await tools.download_folder({ owner: "me", repo: "r", path: "docs", offset: 5, ...extra });
    assert.ok(r.next_offset === null || r.next_offset > 5, JSON.stringify(extra));
  }
});

test("pathKind: listing capped at 1,000 entries -> asks for the exact path (absent and present)", async () => {
  const many = Array.from({ length: 1000 }, (_, i) => ({ name: `f${i}`, type: "file" }));
  const gh = async (method, url) => {
    if (/\/contents\/dl\?/.test(url)) return ok(many);
    if (/\/contents\/dl\/there\.zip\?/.test(url)) return ok({ type: "file" });
    if (/\/contents\/dl\/sub\?/.test(url)) return ok([]);
    return { status: 404, data: {} };
  };
  assert.equal(await pathKind(gh, "me", "t", "dl/absent.zip", "main"), "none");
  assert.equal(await pathKind(gh, "me", "t", "dl/there.zip", "main"), "file");
  assert.equal(await pathKind(gh, "me", "t", "dl/sub", "main"), "dir");
});

test('T-10/T-11: oversized ZIP budgets advance, all folder calls yield data',async()=>{
  const {makeTools}=await import('../aggregator.mjs');
  const body=Buffer.alloc(120001,65);
  const t=makeFolderTools({gh:fakeGh(tarball([['docs/big.txt',body]]))}).tools;
  const args={owner:'me',repo:'r',path:'docs'};
  const z=await t.download_folder({...args,length:10,max_inline_bytes:5,manifest_limit:0});
  assert.equal(z.next_offset,5);assert.equal(Buffer.from(z.content_base64,'base64').length,5);
  const result=await t.download_folder({...args,format:'files',max_inline_bytes:50000});
  const read=makeTools({gh:async(m,p,b,o)=>o?.raw?body:{data:[]}});
  const chunks=[];
  for(const c of result.files[0].read_calls){
    assert.equal(c.arguments.ref,result.commit);assert.ok(c.arguments.max_inline_bytes>=c.arguments.length);
    const reply=await read[c.tool](c.arguments);assert.equal(reply.read_calls,undefined);chunks.push(Buffer.from(reply.text));
  }
  assert.deepEqual(Buffer.concat(chunks),body);
});

test('T-19: one archive serves several slices even when files plus ZIP exceed the cache budget', async () => {
  // Scale down the real eviction threshold to avoid a 300 MB allocation in every CI job.
  const cap = 4096;
  const gh = fakeGh(tarball([['docs/data', crypto.randomBytes(3072)], ['other/x', 'other']]));
  const {tools, stats} = makeFolderTools({gh, cacheMaxBytes: cap});
  const args = {owner:'me',repo:'r',path:'docs',ref:COMMIT,max_inline_bytes:512};
  let offset = 0;
  const chunks = [];
  do {
    const r = await tools.download_folder({...args, offset});
    chunks.push(Buffer.from(r.content_base64, 'base64'));
    assert.equal(stats().cached, 1);
    assert.ok(stats().cached_bytes > cap);
    assert.ok(r.next_offset === null || r.next_offset > offset);
    offset = r.next_offset;
    if (offset === null) assert.equal(sha256(Buffer.concat(chunks)), r.zip.sha256);
  } while (offset !== null);
  assert.ok(chunks.length > 2);
  assert.equal(gh.calls.filter(c=>c.url.includes('/tarball/')).length, 1);
  // Materialize a ZIP on the oldest files-mode hit; evict the other entry.
  const second = makeFolderTools({gh,cacheMaxBytes:cap});
  for (const path of ['docs','other']) await second.tools.download_folder({...args,path,format:'files'});
  assert.equal(second.stats().cached,2);
  await second.tools.download_folder(args);
  assert.equal(second.stats().cached,1);
  await second.tools.download_folder({...args,offset:512});
  assert.equal(second.stats().archives,2);
});

test('download_folder through keyed MCP: plain read is harmless, identical saves publish exactly once', async t => {
  const {Readable} = await import('node:stream');
  const {createHandler,CUSTOM_TOOLS} = await import('../aggregator.mjs');
  const {makeIdempotencyStore,withIdempotency} = await import('../idempotency.mjs');
  const schema = FOLDER_TOOLS.find(x=>x.name==='download_folder');
  if (!CUSTOM_TOOLS.some(x=>x.name===schema.name)) {
    CUSTOM_TOOLS.push(schema);
    t.after(()=>CUSTOM_TOOLS.splice(CUSTOM_TOOLS.indexOf(schema),1));
  }
  let writes = 0;
  const gh = fakeGh(tarball(ENTRIES), {onWrite:()=>writes++});
  const runnerKey = 'fixture-only-key-123456';
  const handler = createHandler({runnerKey, tools:makeFolderTools({gh}).tools});
  const request = withIdempotency(handler.http,makeIdempotencyStore());
  async function call(args,id) {
    const message = {jsonrpc:'2.0',method:'tools/call',id,params:{name:'download_folder',arguments:args}};
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(message))]),{method:'POST',url:'/mcp',headers:{'x-runner-key':runnerKey}});
    let body=''; await request(req,{writeHead(){},end(s){body+=s;}});
    const reply=JSON.parse(body);assert.equal(reply.id,id);assert.equal(reply.result.isError,false,reply.result.content[0].text);
    return reply.result;
  }
  const args = {owner:'me',repo:'r',path:'docs',ref:COMMIT,idempotency_key:'folder-test'};
  const read = await call(args,1);
  assert.ok(JSON.parse(read.content[0].text).content_base64);assert.equal(writes,0);
  const save = {...args,save_to:{owner:'me',repo:'t',branch:'main',path:'dl/docs.zip'}};
  const first = await call(save,2), replay = await call(save,3);
  assert.ok(JSON.parse(first.content[0].text).saved.commit);
  assert.deepEqual(replay.content,first.content);assert.equal(replay._meta.idempotent_replay,true);
  assert.equal(writes,1);assert.equal(gh.calls.filter(c=>c.method==='POST' && c.url.endsWith('/git/commits')).length,1);
});
