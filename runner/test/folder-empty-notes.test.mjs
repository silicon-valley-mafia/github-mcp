// Bug hunt 2026-12-10: download_folder / list_files answered empty results with no word why (include that matches
// nothing, offset past the end). They now carry filter_note / offset_note; normal answers carry neither.
import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { makeFolderTools } from "../folder-tools.mjs";
import { makeListFiles } from "../list-files.mjs";

process.env.ALLOWED_OWNERS = process.env.ALLOWED_OWNERS || "me";
const OWNER = process.env.ALLOWED_OWNERS.split(",")[0].trim();
const COMMIT = "c".repeat(40);

// Minimal ustar writer: [path, content] files under a top folder, like GitHub's tarball.
function tarball(files, top = "me-r-ccccccc") {
  const blocks = [];
  const header = (name, size) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, "utf8");
    h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148); h.write("0", 156); h.write("ustar\0", 257); h.write("00", 263);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  };
  for (const [p, c] of files) {
    const data = Buffer.from(c);
    blocks.push(header(`${top}/${p}`, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}
function fakeGh(tgz) {
  return async (method, url, _b, opts = {}) => {
    if (/\/tarball\//.test(url)) return tgz;
    if (/\/commits\//.test(url)) return { status: 200, data: { sha: COMMIT } };
    if (/^\/repos\/[^/]+\/[^/]+$/.test(url)) return { status: 200, data: { size: 10, default_branch: "main" } };
    throw Object.assign(new Error(`GitHub API 404: no route ${method} ${url}`), { status: 404 });
  };
}
const TGZ = tarball([["t/a.md", "alpha\n"], ["t/b.txt", "bravo\n"], ["t/c.txt", "charlie\n"]]);

test("download_folder: include matching nothing -> filter_note names the file count", async () => {
  const t = makeFolderTools({ gh: fakeGh(TGZ) }).tools;
  const r = await t.download_folder({ owner: OWNER, repo: "r", path: "t", ref: COMMIT, format: "files", include: ["**/*.zzz"] });
  assert.equal(r.file_count, 0);
  assert.match(r.filter_note, /^include \/ exclude matched none of the 3 file\(s\) in the folder; the globs are relative to the folder/);
  const ok = await t.download_folder({ owner: OWNER, repo: "r", path: "t", ref: COMMIT, format: "files", include: ["*.md"] });
  assert.deepEqual([ok.file_count, ok.filter_note], [1, undefined]);
});

test("download_folder: offset / file_offset past the end -> offset_note; normal slices have none", async () => {
  const t = makeFolderTools({ gh: fakeGh(TGZ) }).tools;
  const z = await t.download_folder({ owner: OWNER, repo: "r", path: "t", ref: COMMIT, offset: 999999 });
  assert.match(z.offset_note, /^offset 999999 is past the end of the zip \(\d+ bytes\)/);
  const first = await t.download_folder({ owner: OWNER, repo: "r", path: "t", ref: COMMIT });
  assert.equal(first.offset_note, undefined);
  const f = await t.download_folder({ owner: OWNER, repo: "r", path: "t", ref: COMMIT, format: "files", file_offset: 50 });
  assert.match(f.offset_note, /^file_offset 50 is past the last file \(3 file\(s\)\)/);
});

test("list_files: offset past the end -> offset_note", async () => {
  const tree = [{ path: "a.md", type: "blob", mode: "100644", size: 1, sha: "1".repeat(40) }, { path: "b.md", type: "blob", mode: "100644", size: 1, sha: "2".repeat(40) }];
  const gh = async (method, url) => {
    if (/\/git\/trees\//.test(url)) return { status: 200, data: { tree, truncated: false } };
    if (/\/commits\/|\/branches\//.test(url)) return { status: 200, data: { sha: COMMIT, commit: { tree: { sha: "3".repeat(40) } } } };
    if (/^\/repos\/[^/]+\/[^/]+$/.test(url)) return { status: 200, data: { default_branch: "main" } };
    throw Object.assign(new Error(`GitHub API 404: no route ${method} ${url}`), { status: 404 });
  };
  const lf = makeListFiles({ gh });
  const r = await lf({ owner: OWNER, repo: "r", offset: 500 });
  assert.equal(r.returned, 0);
  assert.match(r.offset_note, /^offset 500 is past the last entry \(2\)/);
  const ok = await lf({ owner: OWNER, repo: "r" });
  assert.deepEqual([ok.returned, ok.offset_note], [2, undefined]);
});
