import test from "node:test";
import assert from "node:assert/strict";
import { gitBlobSha } from "../aggregator.mjs";
import { makeFolderTools } from "../folder-tools.mjs";
import { makeExtraTools } from "../extra-tools.mjs";
import { folderTree, mapLimit, BIG_REPO_BYTES, TREE_ROUTE } from "../big-repo.mjs";

// Audit 2026-12-09: download_folder / grep_repo on 0.5-1 GB repositories downloaded the whole archive (25-60 s) and
// then failed "archive is N bytes, over M". A folder of a big repository is now read from its git tree, file by file.

process.env.ALLOWED_OWNERS = "me";
const ok = (data, status = 200) => ({ status, data });
const COMMIT = "c".repeat(40);
const FILES = {
  "docs/a.md": ["100644", "hello foo\n"],
  "docs/sub/run.sh": ["100755", "#!/bin/sh\necho foo\n"],
  "docs/link": ["120000", "a.md"],
  "docs/bin.dat": ["100644", Buffer.from([0, 1, 2, 102, 111, 111])],
  "other/x.txt": ["100644", "foo elsewhere\n"],
  "README.md": ["100644", "readme foo\n"],
};
const sha = (p) => gitBlobSha(Buffer.from(FILES[p][1]));

// A big repository served only through git trees / blobs; any tarball request fails the test.
function bigGh({ sizeKb = 400 * 1024 } = {}) {
  const calls = [];
  const blobs = new Map(Object.keys(FILES).map((p) => [sha(p), Buffer.from(FILES[p][1])]));
  const tree = (prefix) => {
    const names = new Map();
    for (const p of Object.keys(FILES)) {
      if (prefix && !p.startsWith(`${prefix}/`)) continue;
      const rest = prefix ? p.slice(prefix.length + 1) : p;
      const [head, ...more] = rest.split("/");
      if (more.length) names.set(head, { path: head, type: "tree", mode: "040000", sha: `tree:${prefix ? `${prefix}/` : ""}${head}` });
      else names.set(head, { path: head, type: "blob", mode: FILES[p][0], sha: sha(p), size: Buffer.from(FILES[p][1]).length });
    }
    return [...names.values()];
  };
  const recursive = (prefix) => Object.keys(FILES).filter((p) => p.startsWith(`${prefix}/`))
    .map((p) => ({ path: p.slice(prefix.length + 1), type: "blob", mode: FILES[p][0], sha: sha(p), size: Buffer.from(FILES[p][1]).length }))
    .concat([{ path: "sub", type: "tree", mode: "040000", sha: "x" }]);
  const gh = async (method, url) => {
    calls.push(url);
    assert.ok(!url.includes("/tarball/"), `no archive download for a big repository (${url})`);
    if (url === "/repos/me/big") return ok({ default_branch: "main", size: sizeKb });
    if (url === "/repos/me/big/commits/main") return ok({ sha: COMMIT });
    if (url === `/repos/me/big/git/commits/${COMMIT}`) return ok({ tree: { sha: "tree:" } });
    let m = /^\/repos\/me\/big\/git\/trees\/tree:([^?]*)(\?recursive=1)?$/.exec(url);
    if (m) return ok({ tree: m[2] ? recursive(m[1]) : tree(m[1]), truncated: false });
    m = /^\/repos\/me\/big\/git\/blobs\/([0-9a-f]{40})$/.exec(url);
    if (m && blobs.has(m[1])) return ok({ content: blobs.get(m[1]).toString("base64"), encoding: "base64" });
    const e = new Error(`GitHub API 404: no route ${method} ${url}`); e.status = 404; throw e;
  };
  gh.calls = calls;
  return gh;
}

test("big repo: download_folder reads the folder file by file (modes, symlink, blob shas), no archive", async () => {
  const gh = bigGh();
  const { tools, stats } = makeFolderTools({ gh });
  const out = await tools.download_folder({ owner: "me", repo: "big", path: "docs", format: "files", max_inline_bytes: 100000 });
  assert.equal(out.route, "folder files (big repository)");
  assert.equal(out.commit, COMMIT);
  assert.deepEqual(out.files.map((f) => f.path), ["a.md", "bin.dat", "link", "sub/run.sh"]);
  const by = Object.fromEntries(out.files.map((f) => [f.path, f]));
  assert.equal(by["sub/run.sh"].mode, "100755");
  assert.equal(by.link.mode, "120000");
  assert.equal(by.link.symlink, true);
  assert.equal(by["a.md"].text, "hello foo\n");
  for (const p of ["a.md", "bin.dat", "link", "sub/run.sh"]) assert.equal(by[p].git_blob_sha, sha(`docs/${p}`));
  assert.equal(stats().archives, 0);
  // zip of the same folder comes from the cache (no second tree walk)
  const n = gh.calls.length;
  const z = await tools.download_folder({ owner: "me", repo: "big", path: "docs", ref: COMMIT, include: undefined });
  assert.equal(z.file_count, 4);
  assert.ok(z.zip.bytes > 0);
  assert.ok(gh.calls.slice(n).every((u) => !u.includes("/git/blobs/")), "cached: no blob re-reads");
});

test("big repo: include / exclude, folder not found, file given as folder, whole repo refused at once", async () => {
  const t = makeFolderTools({ gh: bigGh() }).tools;
  const sh = await t.download_folder({ owner: "me", repo: "big", path: "docs", format: "files", include: ["**/*.sh", "*.md"], exclude: ["a.md"] });
  assert.deepEqual(sh.files.map((f) => f.path), ["sub/run.sh"]);
  await assert.rejects(t.download_folder({ owner: "me", repo: "big", path: "nope" }), /folder nope not found/);
  await assert.rejects(t.download_folder({ owner: "me", repo: "big", path: "README.md" }), /is a file, not a folder/);
  const gh = bigGh({ sizeKb: 900 * 1024 });
  await assert.rejects(makeFolderTools({ gh }).tools.download_folder({ owner: "me", repo: "big", path: "" }), /too large to download whole.*Pass path = a folder/);
});

test("big repo: grep_repo with path_prefix reads that folder only; skips binary / large; without a prefix refused at once", async () => {
  const gh = bigGh();
  const t = makeExtraTools({ gh });
  const out = await t.grep_repo({ owner: "me", repo: "big", pattern: "foo", path_prefix: "docs" });
  assert.equal(out.route, "folder files (big repository)");
  assert.deepEqual(out.matches.map((m) => `${m.path}:${m.line}`), ["docs/a.md:1", "docs/sub/run.sh:2"]);
  assert.equal(out.note, undefined, "a folder with files gets no 'no files under path_prefix' note");
  assert.equal(out.skipped_binary, 1);
  assert.equal(out.archive_bytes, null);
  assert.ok(!gh.calls.some((u) => u.includes(sha("other/x.txt"))), "files outside the folder are never read");
  const small = await t.grep_repo({ owner: "me", repo: "big", pattern: "foo", path_prefix: "docs", max_file_bytes: 12, path_regex: "\\.(md|sh)$" });
  assert.deepEqual(small.matches.map((m) => m.path), ["docs/a.md"]);
  assert.equal(small.skipped_large, 1);
  const capped = await t.grep_repo({ owner: "me", repo: "big", pattern: "foo", path_prefix: "docs", max_matches: 1 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.match_count, 1);
  await assert.rejects(makeExtraTools({ gh: bigGh({ sizeKb: 900 * 1024 }) }).grep_repo({ owner: "me", repo: "big", pattern: "foo" }), /too large to search whole.*path_prefix/);
});

test("big repo: grep_repo path_prefix naming ONE file searches that file (was 'is a file, not a folder')", async () => {
  const gh = bigGh();
  const t = makeExtraTools({ gh });
  let out = await t.grep_repo({ owner: "me", repo: "big", pattern: "foo", path_prefix: "docs/a.md" });
  assert.equal(out.route, "folder files (big repository)");
  assert.deepEqual([out.files_scanned, out.matches.map((m) => `${m.path}:${m.line}`)], [1, ["docs/a.md:1"]]);
  assert.equal(out.note, undefined, "no false 'no files under path_prefix' note");
  assert.ok(!gh.calls.some((u) => u.includes(sha("docs/sub/run.sh"))), "only that one blob is read");
  out = await t.grep_repo({ owner: "me", repo: "big", pattern: "foo", path_prefix: "README.md" });
  assert.deepEqual(out.matches.map((m) => m.path), ["README.md"], "a top-level file works too");
  await assert.rejects(t.grep_repo({ owner: "me", repo: "big", pattern: "foo", path_prefix: "README.md/x" }), /README\.md\/x is a file, not a folder/, "a file mid-path stays an error");
  await assert.rejects(makeFolderTools({ gh: bigGh() }).tools.download_folder({ owner: "me", repo: "big", path: "README.md" }), /is a file, not a folder/, "download_folder unchanged");
});

test("big-repo helpers: thresholds sane, mapLimit keeps order and limits concurrency, truncated tree refused", async () => {
  assert.ok(BIG_REPO_BYTES >= 100 * 1024 * 1024 && TREE_ROUTE.files >= 1000);
  let live = 0, peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3, 0, 6], 3, async (x) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, x)); live--; return x * 2; });
  assert.deepEqual(out, [10, 2, 8, 4, 6, 0, 12]);
  assert.ok(peak <= 3);
  assert.deepEqual(await mapLimit([], 4, async () => 1), []);
  const gh = async (m, url) => (url.includes("/git/commits/") ? ok({ tree: { sha: "r" } }) : ok({ tree: [], truncated: true }));
  await assert.rejects(folderTree(gh, "me", "big", COMMIT, ""), /too many entries/);
});

test("checkRepo: owner/name in repo explains the fix", async () => {
  const { checkRepo } = await import("../aggregator.mjs");
  assert.throws(() => checkRepo("me", "me/r"), /repo must be just the repository name/);
  assert.throws(() => checkRepo("me", ""), /repo is required/);
  assert.throws(() => checkRepo("", "r"), /owner is required/);
});
