import test from "node:test";
import assert from "node:assert/strict";
import { makeListFiles, useListFilesV2, LIST_FILES_TOOL } from "../list-files.mjs";
import { shapeObject } from "../shaping.mjs";

process.env.ALLOWED_OWNERS = process.env.ALLOWED_OWNERS || "o";

// A fake GitHub with REAL nested git trees: a non-recursive tree lists one level (folders as type "tree").
function fakeRepo(paths) {
  const trees = new Map(); let n = 0;
  const build = (prefix) => {
    const level = new Map();
    for (const p of paths) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length); const seg = rest.split("/")[0];
      level.set(seg, rest.includes("/") ? "tree" : "blob");
    }
    const id = `t${n++}`;
    const entries = [...level].sort(([a], [b]) => (a < b ? -1 : 1)).map(([seg, type]) => (type === "tree"
      ? { path: seg, type: "tree", mode: "040000", sha: build(prefix + seg + "/") }
      : { path: seg, type: "blob", mode: "100644", sha: `b-${prefix}${seg}`, size: 10 }));
    trees.set(id, entries);
    return id;
  };
  const root = build("");
  const calls = [];
  const flat = (id, pre) => trees.get(id).flatMap((e) => (e.type === "tree"
    ? [{ ...e, path: pre + e.path }, ...flat(e.sha, pre + e.path + "/")] : [{ ...e, path: pre + e.path }]));
  const gh = async (method, url) => {
    calls.push(url);
    let m;
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) return { status: 200, data: { default_branch: "main" } };
    if ((m = /git\/trees\/([^?]+)(\?recursive=1)?$/.exec(url))) {
      const id = decodeURIComponent(m[1]) === "main" ? root : decodeURIComponent(m[1]);
      if (!trees.has(id)) { const e = new Error("GitHub API 404: Not Found"); e.status = 404; throw e; }
      return { status: 200, data: { truncated: false, tree: m[2] ? flat(id, "") : trees.get(id) } };
    }
    throw new Error(`unhandled ${url}`);
  };
  return { gh, calls };
}
const repo = { owner: "o", repo: "r" };
const many = Array.from({ length: 25 }, (_, i) => `big/f${String(i).padStart(2, "0")}.txt`);
const paths = ["README.md", "docs/a.md", "docs/deep/x/y.txt", "docs/deep/z.txt", "src/main.js", ...many];

test("recursive listing of a nested folder: only that sub-tree, full paths", async () => {
  const { gh, calls } = fakeRepo(paths);
  const r = await makeListFiles({ gh })({ ...repo, path: "docs" });
  assert.deepEqual(r.files.map((f) => f.path), ["docs/a.md", "docs/deep", "docs/deep/x", "docs/deep/x/y.txt", "docs/deep/z.txt"]);
  assert.equal(r.count, 5);
  assert.equal(r.next_offset, null);
  assert.ok(!calls.some((u) => /trees\/main\?recursive=1/.test(u)), "never fetches the whole repo tree for a folder");
});

test("TODO #88: recursive:false works for a folder below the top level", async () => {
  const { gh } = fakeRepo(paths);
  const r = await makeListFiles({ gh })({ ...repo, path: "docs/deep", recursive: false });
  assert.deepEqual(r.files.map((f) => [f.path, f.type]), [["docs/deep/x", "folder"], ["docs/deep/z.txt", "file"]]);
});

test("missing folder and file-as-folder give clear errors", async () => {
  const { gh } = fakeRepo(paths);
  const lf = makeListFiles({ gh });
  await assert.rejects(lf({ ...repo, path: "docs/nope" }), /folder docs\/nope not found at main/);
  await assert.rejects(lf({ ...repo, path: "README.md/x" }), /README\.md is a file, not a folder/, "a file mid-path stays an error");
});

test("#171: a path naming a file returns that one file; '.', './x' and 'a//b' are normalised", async () => {
  const { gh } = fakeRepo(paths);
  const lf = makeListFiles({ gh });
  const f = await lf({ ...repo, path: "docs/deep/z.txt" });
  assert.equal(f.path_is_file, true);
  assert.deepEqual(f.files, [{ path: "docs/deep/z.txt", type: "file", size: 10, git_blob_sha: "b-docs/deep/z.txt", mime: "text/plain", over_1mib: false }]);
  assert.equal(f.count, 1); assert.equal(f.next_offset, null);
  assert.match(f.note, /read_file_any_size/);
  const top = await lf({ ...repo, path: "README.md" });
  assert.equal(top.files[0].path, "README.md");
  const root = await lf({ ...repo, path: ".", recursive: false });
  assert.equal(root.path, "/");
  assert.ok(root.files.some((x) => x.path === "README.md"));
  assert.deepEqual((await lf({ ...repo, path: "./docs//deep/", recursive: false })).files.map((x) => x.path), ["docs/deep/x", "docs/deep/z.txt"]);
});

test("offset paging walks every entry exactly once", async () => {
  const { gh } = fakeRepo(paths);
  const lf = makeListFiles({ gh });
  const seen = []; let offset = 0; let pages = 0;
  for (;;) {
    const r = await lf({ ...repo, path: "big", limit: 10, offset });
    assert.equal(r.offset, offset);
    seen.push(...r.files.map((f) => f.path)); pages++;
    if (r.next_offset === null) { assert.equal(r.truncated_by_limit, false); break; }
    assert.equal(r.truncated_by_limit, true);
    offset = r.next_offset;
  }
  assert.equal(pages, 3);
  assert.deepEqual(seen, many);
});

test("offset past the end: empty page, next_offset null; bad numbers refused", async () => {
  const { gh } = fakeRepo(paths);
  const lf = makeListFiles({ gh });
  const r = await lf({ ...repo, path: "big", offset: 999 });
  assert.equal(r.returned, 0); assert.equal(r.next_offset, null);
  await assert.rejects(lf({ ...repo, offset: "abc" }), /must be numbers/);
  const s = await lf({ ...repo, path: "big", limit: "5", offset: "20" }); // numeric strings accepted
  assert.equal(s.returned, 5); assert.equal(s.next_offset, null);
});

test("root listing without a path still works", async () => {
  const { gh } = fakeRepo(paths);
  const r = await makeListFiles({ gh })({ ...repo, recursive: false });
  assert.deepEqual(r.files.map((f) => f.path), ["README.md", "big", "docs", "src"]);
});

test("schema: offset advertised, replaces the old definition in place", () => {
  const tools = [{ name: "a" }, { name: "list_files", inputSchema: {} }, { name: "b" }];
  useListFilesV2(tools);
  assert.equal(tools[1], LIST_FILES_TOOL);
  assert.ok(LIST_FILES_TOOL.inputSchema.properties.offset);
  assert.equal(tools.length, 3);
});

test("reply budget cut keeps next_offset exact (shaping + paging together)", async () => {
  const big = Array.from({ length: 3000 }, (_, i) => `z/${"n".repeat(40)}${i}.txt`);
  const { gh } = fakeRepo(big);
  const r = await makeListFiles({ gh })({ ...repo, path: "z", limit: 2000, offset: 100 });
  assert.equal(r.next_offset, 2100);
  const s = shapeObject(r, "list_files", { enabled: true, maxChars: 20000 }, null);
  assert.ok(s._output_trimmed);
  assert.equal(s.returned, s.files.length);
  assert.equal(s.next_offset, 100 + s.files.length);
  assert.equal(s.files[0].path, r.files[0].path);
  // continuing from next_offset gives the very next entry
  const t = await makeListFiles({ gh })({ ...repo, path: "z", limit: 1, offset: s.next_offset });
  assert.equal(t.files[0].path, r.files[s.files.length].path);
});
