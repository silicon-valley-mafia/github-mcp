import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { gitBlobSha, CUSTOM_TOOLS } from "../aggregator.mjs";
import { FILE_TOOLS, makeFileTools, lookupPath } from "../file-tools.mjs";
import { EXTRA_TOOLS } from "../extra-tools.mjs";
import { addExtraTools } from "../server.mjs";

process.env.ALLOWED_OWNERS = "me";
const ok = (data, status = 200) => ({ status, data });

// A tiny in-memory repository per "owner/repo": blobs by sha, trees by id, one branch "main".
function fakeRepo(files) {
  const blobs = new Map();
  const trees = new Map();
  let n = 0;
  const mk = (entries) => { const id = `tree${++n}`.padEnd(40, "0"); trees.set(id, entries); return id; };
  const build = (prefix) => {
    const names = new Set();
    for (const p of Object.keys(files)) if (p.startsWith(prefix)) names.add(p.slice(prefix.length).split("/")[0]);
    const entries = [];
    for (const name of names) {
      const full = prefix + name;
      if (full in files) {
        const [data, mode = "100644"] = Array.isArray(files[full]) ? files[full] : [files[full]];
        const buf = Buffer.from(data);
        const sha = gitBlobSha(buf);
        blobs.set(sha, buf);
        entries.push({ path: name, type: "blob", mode, sha, size: buf.length });
      } else entries.push({ path: name, type: "tree", mode: "040000", sha: build(full + "/") });
    }
    return mk(entries);
  };
  return { blobs, trees, root: build("") };
}

function fakeGh(repos, { failPatchOnce = false, dropPatch = null, branches = ["main"] } = {}) {
  const calls = [];
  let head = "h".repeat(40);
  const posted = { trees: [], blobs: [] };
  let patchFails = failPatchOnce ? 1 : 0;
  const gh = async (method, url, body, opts = {}) => {
    calls.push({ method, url, body });
    const m = /^\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(url);
    const R = repos[`${m[1]}/${m[2]}`];
    const rest = m[3];
    if (!R) { const e = new Error("404"); e.status = 404; throw e; }
    if (method === "GET" && rest === "") return ok({ default_branch: "main" });
    if (method === "GET" && /^\/git\/ref\/heads\//.test(rest) && branches.includes(rest.slice("/git/ref/heads/".length))) return ok({ object: { sha: head } });
    if (method === "GET" && /^\/git\/ref\/heads\//.test(rest)) return { status: 404, data: {} };
    if (method === "GET" && /^\/git\/commits\//.test(rest)) return ok({ tree: { sha: R.root } });
    if (method === "GET" && /^\/git\/trees\//.test(rest)) return ok({ tree: R.trees.get(rest.split('?')[0].split('/').pop()) || [] });
    if (method === "GET" && /^\/git\/blobs\//.test(rest)) return R.blobs.get(rest.split("/").pop());
    if (method === "GET" && /^\/contents(\/|\?|$)/.test(rest)) {
      // Like GitHub: a folder (or the root) lists its entries; a file is raw bytes (raw accept) or JSON metadata.
      const p = decodeURIComponent(rest.slice(9).split("?")[0].replace(/^\//, ""));
      const e = p ? await lookupPath(gh, m[1], m[2], R.root, p) : { type: "tree", sha: R.root };
      if (!e) {
        if ((opts.allow || []).includes(404)) return { status: 404, data: { message: "Not Found" } };
        const err = new Error("GitHub API 404: Not Found"); err.status = 404; throw err;
      }
      if (e.type === "tree") {
        return ok(R.trees.get(e.sha).map((x) => ({ name: x.path, path: p ? `${p}/${x.path}` : x.path, sha: x.sha, size: x.size || 0, type: x.type === "tree" ? "dir" : "file" })));
      }
      if (opts.raw) return R.blobs.get(e.sha);
      return ok({ type: "file", name: p.split("/").pop(), path: p, sha: e.sha, size: e.size });
    }
    if (method === "POST" && rest === "/git/blobs") { const buf = Buffer.from(body.content, "base64"); posted.blobs.push(buf); return ok({ sha: gitBlobSha(buf) }); }
    if (method === "POST" && rest === "/git/trees") { posted.trees.push(body); return ok({ sha: "n".repeat(40) }); }
    if (method === "POST" && rest === "/git/commits") return ok({ sha: "c".repeat(40) });
    if (method === "GET" && /^\/compare\//.test(rest)) {
      // base...head: "ahead" when head contains base (only the "someone committed on top of ours" commit d does here).
      const [b, h] = rest.slice("/compare/".length).split("...");
      return ok({ status: b === h ? "identical" : h === "d".repeat(40) ? "ahead" : "behind" });
    }
    if (method === "PATCH" && dropPatch) {
      // Transport failure (no HTTP status). "applied": GitHub moved the branch anyway; "lost": it did not.
      if (dropPatch === "applied") head = body.sha;
      if (dropPatch === "applied-then-moved") head = "d".repeat(40); // ours landed, then someone committed on top
      throw new Error("fetch failed: socket hang up");
    }
    if (method === "PATCH") { if (patchFails-- > 0) return { status: 422, data: { message: "not a fast forward" } }; return ok({}); }
    throw new Error(`no route ${method} ${url}`);
  };
  gh.calls = calls; gh.posted = posted;
  return gh;
}

test("file tools: unique names, schemas, implementations, no clash with base or extra tools", () => {
  const impl = makeFileTools({ gh: async () => ({}) });
  const base = CUSTOM_TOOLS.filter((t) => !FILE_TOOLS.includes(t) && !EXTRA_TOOLS.includes(t)).map((t) => t.name);
  const names = FILE_TOOLS.map((t) => t.name);
  assert.deepEqual(names, ["copy_path", "concat_parts", "read_file_padded"]);
  for (const t of FILE_TOOLS) {
    assert.equal(typeof impl[t.name], "function", t.name);
    assert.equal(t.inputSchema.type, "object");
    assert.ok(!base.includes(t.name) && !EXTRA_TOOLS.some((e) => e.name === t.name), t.name);
  }
  const all = addExtraTools();
  for (const n of names) assert.ok(all.includes(n), n);
});

test("copy_path inside one repo re-uses blobs: no bytes uploaded, mode kept, move deletes the source", async () => {
  const repos = { "me/r": fakeRepo({ "a/b.txt": "hello", "run.sh": ["#!/bin/sh\n", "100755"] }) };
  const gh = fakeGh(repos);
  const t = makeFileTools({ gh });
  const r = await t.copy_path({ owner: "me", repo: "r", branch: "main", message: "m", delete_source: true,
    items: [{ from: "a/b.txt", to: "c/b.txt" }, { from: "run.sh", to: "bin/run.sh" }] });
  assert.equal(r.written, true); assert.equal(r.moved, true);
  assert.equal(gh.posted.blobs.length, 0);
  const tree = gh.posted.trees[0].tree;
  assert.deepEqual(tree.find((e) => e.path === "c/b.txt").sha, gitBlobSha(Buffer.from("hello")));
  assert.equal(tree.find((e) => e.path === "bin/run.sh").mode, "100755");
  assert.equal(tree.find((e) => e.path === "a/b.txt").sha, null);
  assert.equal(tree.find((e) => e.path === "run.sh").sha, null);
});

test("copy_path move: a swap keeps both files (a source that is also a destination is not deleted)", async () => {
  const repos = { "me/r": fakeRepo({ "a.txt": "AAA", "b.txt": "BB", "c.txt": "C" }) };
  const gh = fakeGh(repos);
  const t = makeFileTools({ gh });
  await t.copy_path({ owner: "me", repo: "r", branch: "main", message: "m", delete_source: true, overwrite: true,
    items: [{ from: "a.txt", to: "b.txt" }, { from: "b.txt", to: "a.txt" }, { from: "c.txt", to: "d.txt" }] });
  const tree = gh.posted.trees[0].tree;
  // GitHub applies entries in order: the last entry per path is the result.
  const last = new Map(); for (const e of tree) last.set(e.path, e.sha);
  assert.equal(last.get("a.txt"), gitBlobSha(Buffer.from("BB")));
  assert.equal(last.get("b.txt"), gitBlobSha(Buffer.from("AAA")));
  assert.equal(last.get("d.txt"), gitBlobSha(Buffer.from("C")));
  assert.equal(last.get("c.txt"), null, "a plain move still deletes its source");
  assert.ok(!tree.some((e) => (e.path === "a.txt" || e.path === "b.txt") && e.sha === null), "no delete entry for a written path");
});

test("copy_path never replaces a folder with a file (even with overwrite)", async () => {
  const repos = { "me/r": fakeRepo({ "log.txt": "L", "dir/x.txt": "X", "dir/sub/y.txt": "Y" }) };
  const gh = fakeGh(repos);
  const t = makeFileTools({ gh });
  await assert.rejects(t.copy_path({ owner: "me", repo: "r", branch: "main", message: "m", overwrite: true, items: [{ from: "log.txt", to: "dir" }] }), /dir is a folder/);
  await assert.rejects(t.copy_path({ owner: "me", repo: "r", branch: "main", message: "m", overwrite: true, items: [{ from: "log.txt", to: "dir/sub" }] }), /dir\/sub is a folder/);
  assert.equal(gh.posted.trees.length, 0, "no tree written");
});

test("copy_path refuses overwrite, missing source, workflows, and moves across repos", async () => {
  const repos = { "me/r": fakeRepo({ "a.txt": "1", "b.txt": "2" }), "me/s": fakeRepo({ "z.bin": "zz" }) };
  const t = makeFileTools({ gh: fakeGh(repos) });
  const base = { owner: "me", repo: "r", branch: "main", message: "m" };
  await assert.rejects(t.copy_path({ ...base, items: [{ from: "a.txt", to: "b.txt" }] }), /already exists/);
  await assert.rejects(t.copy_path({ ...base, items: [{ from: "nope.txt", to: "c.txt" }] }), /not a file/);
  await assert.rejects(t.copy_path({ ...base, items: [{ from: "a.txt", to: ".github/workflows/x.yml" }] }), /refused/);
  await assert.rejects(t.copy_path({ ...base, source_repo: "s", delete_source: true, items: [{ from: "z.bin", to: "z.bin" }] }), /one repository/);
  const ow = await t.copy_path({ ...base, overwrite: true, items: [{ from: "a.txt", to: "b.txt" }] });
  assert.equal(ow.written, true);
});

test("copy_path from another branch: same path allowed; delete_source refused before anything is read or written", async () => {
  const gh = fakeGh({ "me/r": fakeRepo({ "a.txt": "1" }) }, { branches: ["main", "dev"] });
  const t = makeFileTools({ gh });
  const base = { owner: "me", repo: "r", branch: "main", message: "m", source_branch: "dev", overwrite: true };
  // 2026-12-10: refused as "from and to are the same" although it is another branch
  const r = await t.copy_path({ ...base, items: [{ from: "a.txt", to: "a.txt" }] });
  assert.equal(r.written, true);
  assert.deepEqual(gh.posted.trees[0].tree.map((e) => [e.path, e.sha === null]), [["a.txt", false]], "no delete entry");
  const before = gh.calls.length;
  // 2026-12-10: deleted a.txt on main (the destination) while dev kept its copy
  await assert.rejects(t.copy_path({ ...base, delete_source: true, items: [{ from: "a.txt", to: "b.txt" }] }),
    /delete_source works only inside one branch: the files are read from dev but the commit goes to main.*nothing written/);
  assert.equal(gh.calls.length, before, "no GitHub call at all");
  // same branch named explicitly still works as before
  await assert.rejects(t.copy_path({ ...base, source_branch: "main", items: [{ from: "a.txt", to: "a.txt" }] }), /from and to are the same/);
});

test("copy_path names a missing repository or branch, not just 'branch not found'", async () => {
  const t = makeFileTools({ gh: fakeGh({ "me/r": fakeRepo({ "a.txt": "1" }) }) });
  await assert.rejects(t.copy_path({ owner: "me", repo: "gone", branch: "main", message: "m", items: [{ from: "a.txt", to: "b.txt" }] }),
    /^Error: repository me\/gone not found \(or the token cannot see it\); nothing written$/);
  await assert.rejects(t.copy_path({ owner: "me", repo: "r", branch: "dev", message: "m", items: [{ from: "a.txt", to: "b.txt" }] }),
    /branch dev not found in me\/r; nothing written/);
});

test("copy_path across repos: the runner copies the bytes and checks the blob sha", async () => {
  const repos = { "me/r": fakeRepo({ "a.txt": "1" }), "me/s": fakeRepo({ "d/z.bin": Buffer.from([0, 1, 2, 255]) }) };
  const gh = fakeGh(repos);
  const r = await makeFileTools({ gh }).copy_path({ owner: "me", repo: "r", branch: "main", message: "m", source_repo: "s",
    items: [{ from: "d/z.bin", to: "z.bin" }] });
  assert.equal(r.cross_repo, true);
  assert.deepEqual(gh.posted.blobs[0], Buffer.from([0, 1, 2, 255]));
});

test("copy_path retries when the branch moved, unless expected_head_sha is given", async () => {
  const mk = () => ({ "me/r": fakeRepo({ "a.txt": "1" }) });
  const r = await makeFileTools({ gh: fakeGh(mk(), { failPatchOnce: true }) }).copy_path({ owner: "me", repo: "r", branch: "main", message: "m", items: [{ from: "a.txt", to: "b.txt" }] });
  assert.equal(r.attempts, 2);
  await assert.rejects(makeFileTools({ gh: fakeGh(mk(), { failPatchOnce: true }) }).copy_path({ owner: "me", repo: "r", branch: "main", message: "m",
    expected_head_sha: "h".repeat(40), items: [{ from: "a.txt", to: "b.txt" }] }), /moved/);
});

test("copy_path: after a dropped connection, reports what really happened and never commits twice", async () => {
  const mk = () => ({ "me/r": fakeRepo({ "a.txt": "1" }) });
  const args = { owner: "me", repo: "r", branch: "main", message: "m", items: [{ from: "a.txt", to: "b.txt" }] };
  const g1 = fakeGh(mk(), { dropPatch: "applied" });
  const r = await makeFileTools({ gh: g1 }).copy_path(args);
  assert.equal(r.written, true);
  assert.match(r.note, /connection dropped/);
  assert.equal(g1.calls.filter((c) => c.method === "POST" && c.url.endsWith("/git/commits")).length, 1);
  const g2 = fakeGh(mk(), { dropPatch: "lost" });
  await assert.rejects(makeFileTools({ gh: g2 }).copy_path(args), /not written.*Safe to retry/);
  assert.equal(g2.calls.filter((c) => c.method === "PATCH").length, 1, "no blind retry");
});

// agent review 2026-12-13: the copy landed, then someone committed on top before we re-read the branch. That is
// "written", not "Safe to retry" (a retry with overwrite: true could undo their edit).
test("copy_path: dropped connection, our commit already built upon -> written, not 'safe to retry'", async () => {
  const g = fakeGh({ "me/r": fakeRepo({ "a.txt": "1" }) }, { dropPatch: "applied-then-moved" });
  const r = await makeFileTools({ gh: g }).copy_path({ owner: "me", repo: "r", branch: "main", message: "m", overwrite: true, items: [{ from: "a.txt", to: "b.txt" }] });
  assert.equal(r.written, true);
  assert.match(r.note, /written \(the branch has moved on/);
  assert.equal(g.calls.filter((c) => c.method === "PATCH").length, 1, "no retry");
});

test("concat_parts joins in order, checks SHA-256, can delete the parts", async () => {
  const p1 = Buffer.from([1, 2, 3]), p2 = Buffer.from("tail\0");
  const whole = Buffer.concat([p1, p2]);
  for (const existing of [false,true]) {
    const client=fakeGh({'me/r':fakeRepo({'p1':p1,'p2':p2,...(existing?{'out':['old','100755']}:{})})});
    await makeFileTools({gh:client}).concat_parts({owner:'me',repo:'r',branch:'main',message:'mode',parts:['p1','p2'],target:'out',overwrite:true});
    assert.equal(client.posted.trees.at(-1).tree[0].mode,existing?'100755':'100644');
  }
  const want = crypto.createHash("sha256").update(whole).digest("hex");
  const repos = { "me/r": fakeRepo({ "x.001": p1, "x.002": p2 }) };
  const gh = fakeGh(repos);
  const waits = [];
  const t = makeFileTools({ gh, sleep: async (ms) => { waits.push(ms); } });
  const base = { owner: "me", repo: "r", branch: "main", message: "m", parts: ["x.001", "x.002"], target: "x.zip" };
  await assert.rejects(t.concat_parts({ ...base, expected_sha256: "0".repeat(64) }), /not 0000/);
  const r = await t.concat_parts({ ...base, expected_sha256: want, delete_parts: true });
  assert.equal(r.bytes, 8); assert.equal(r.sha256, want); assert.equal(r.git_blob_sha, gitBlobSha(whole));
  assert.deepEqual(gh.posted.blobs.at(-1), whole);
  const tree = gh.posted.trees.at(-1).tree;
  assert.equal(tree.find((e) => e.path === "x.001").sha, null);
  assert.deepEqual(waits, [], "no retry when every part is there or the SHA is wrong");
  await assert.rejects(t.concat_parts({ ...base, parts: ["x.001", "missing"] }), /not found/);
  assert.deepEqual(waits, [1500, 3000], "a missing part is re-read twice (read-after-write lag), then fails");
});

test("concat_parts: a part listed twice is joined twice but deleted once", async () => {
  const p1 = Buffer.from("ab"), p2 = Buffer.from("c");
  const gh = fakeGh({ "me/r": fakeRepo({ "x.001": p1, "x.002": p2 }) });
  const t = makeFileTools({ gh, sleep: async () => {} });
  const r = await t.concat_parts({ owner: "me", repo: "r", branch: "main", message: "m",
    parts: ["x.001", "x.002", "x.001"], target: "x.bin", delete_parts: true });
  assert.equal(r.bytes, 5);
  assert.deepEqual(gh.posted.blobs.at(-1), Buffer.from("abcab"));
  const tree = gh.posted.trees.at(-1).tree;
  assert.equal(tree.filter((e) => e.path === "x.001").length, 1, "x.001 deleted once");
  assert.equal(tree.filter((e) => e.path === "x.002").length, 1);
});

test("read_file_padded: base64 + checks, padded past min_output_bytes, by path or blob sha", async () => {
  const data = Buffer.from([137, 80, 78, 71, 0, 1]);
  const repos = { "me/r": fakeRepo({ "img/v.png": data }) };
  const t = makeFileTools({ gh: fakeGh(repos) });
  const r = await t.read_file_padded({ owner: "me", repo: "r", path: "img/v.png" });
  assert.deepEqual(Buffer.from(r.content_base64, "base64"), data);
  assert.equal(r.git_blob_sha, gitBlobSha(data)); assert.equal(r.size, 6);
  assert.ok(Buffer.byteLength(JSON.stringify(r)) >= 65536 - 32);
  const b = await t.read_file_padded({ owner: "me", repo: "r", blob_sha: gitBlobSha(data), min_output_bytes: 0 });
  assert.equal(b.padding, ""); assert.equal(b.sha256, r.sha256);
  await assert.rejects(t.read_file_padded({ owner: "me", repo: "r" }), /path or blob_sha/);
});

// read_file_padded slices + gzip (2026-12-11, VLSI coach: pull 3-100 MB binaries in few calls).
import { gunzipSync } from "node:zlib";
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

test("read_file_padded: a file over length comes back in slices that join to file_sha256", async () => {
  const data = Buffer.alloc(2500);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7) & 255;
  const t = makeFileTools({ gh: fakeGh({ "me/r": fakeRepo({ "big.bin": data }) }) });
  const parts = [];
  let off = 0, calls = 0;
  while (off !== null) {
    const r = await t.read_file_padded({ owner: "me", repo: "r", path: "big.bin", offset: off, length: 1000, min_output_bytes: 0 });
    const b = Buffer.from(r.content_base64, "base64");
    assert.equal(b.length, r.size); assert.equal(sha(b), r.sha256);
    assert.equal(r.file_size, 2500); assert.equal(r.file_sha256, sha(data)); assert.equal(r.offset, off);
    parts.push(b); off = r.next_offset; calls++;
  }
  assert.equal(calls, 3);
  assert.equal(sha(Buffer.concat(parts)), sha(data));
});

test("read_file_padded: whole small file keeps the old fields; gzip round-trips", async () => {
  const data = Buffer.from("hello hello hello hello hello hello hello\n".repeat(200));
  const t = makeFileTools({ gh: fakeGh({ "me/r": fakeRepo({ "a.txt": data }) }) });
  const r = await t.read_file_padded({ owner: "me", repo: "r", path: "a.txt", min_output_bytes: 0 });
  assert.equal(r.size, data.length); assert.equal(r.sha256, sha(data)); assert.equal(r.next_offset, null);
  assert.equal(r.compression, "none"); assert.equal(r.padding, "");
  const z = await t.read_file_padded({ owner: "me", repo: "r", path: "a.txt", compression: "gzip", min_output_bytes: 0 });
  const raw = Buffer.from(z.content_base64, "base64");
  assert.equal(raw.length, z.compressed_size); assert.equal(sha(raw), z.compressed_sha256);
  assert.ok(z.compressed_size < data.length / 10, "compressible text shrinks");
  assert.deepEqual(gunzipSync(raw), data); assert.equal(z.sha256, sha(data));
});

test("read_file_padded: bad offset / length / compression refused", async () => {
  const t = makeFileTools({ gh: fakeGh({ "me/r": fakeRepo({ "a.bin": Buffer.alloc(10) }) }) });
  const a = { owner: "me", repo: "r", path: "a.bin" };
  await assert.rejects(t.read_file_padded({ ...a, offset: 10 }), /past the end/);
  await assert.rejects(t.read_file_padded({ ...a, offset: -1 }), /offset must be/);
  await assert.rejects(t.read_file_padded({ ...a, length: 0 }), /length must be/);
  await assert.rejects(t.read_file_padded({ ...a, compression: "xz" }), /none or gzip/);
});

test("copy_path move: one source to two destinations is deleted once (bug hunt 2026-12-13)", async () => {
  const gh = fakeGh({ "me/r": fakeRepo({ "a.txt": "A" }) });
  const t = makeFileTools({ gh });
  await t.copy_path({ owner: "me", repo: "r", branch: "main", message: "m", delete_source: true,
    items: [{ from: "a.txt", to: "b.txt" }, { from: "a.txt", to: "c.txt" }] });
  const tree = gh.posted.trees[0].tree;
  assert.equal(tree.filter((e) => e.path === "a.txt").length, 1, "a.txt deleted once");
  assert.deepEqual(tree.filter((e) => e.sha !== null).map((e) => e.path), ["b.txt", "c.txt"]);
});
