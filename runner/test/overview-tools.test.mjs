import test from "node:test";
import assert from "node:assert/strict";
import { OV_TOOLS, makeOverviewTools, outline, keyFiles, summarisePackage } from "../overview-tools.mjs";
import { baseEffect } from "../../worker/src/profiles.js";
import { selfOverviewArgs } from "../e2e-overview.mjs";

process.env.ALLOWED_OWNERS = "zq-owner-7731";
const O = "zq-owner-7731", R = "r";
const blob = (path, size = 10) => ({ path, type: "blob", size });
const dir = (path) => ({ path, type: "tree" });
const TREE = [
  blob("README.md", 100), blob("LICENSE", 50), blob("package.json", 40), blob("Dockerfile", 30), dir(".github"), dir(".github/workflows"),
  blob(".github/workflows/ci.yml", 20), dir("src"), blob("src/a.js", 200), blob("src/b.js", 300), dir("src/lib"), blob("src/lib/c.ts", 400),
  dir("docs"), blob("docs/README.md", 5), blob("docs/x.md", 7), { path: "vendor/sub", type: "commit" }, blob("AGENTS.md", 9),
];
const REPO = {
  full_name: `${O}/${R}`, description: "d", html_url: "https://x", private: true, visibility: "private", default_branch: "main",
  topics: ["mcp"], license: { spdx_id: "MIT" }, size: 12, stargazers_count: 1, forks_count: 0, open_issues_count: 3,
  has_issues: true, has_wiki: false, created_at: "c", pushed_at: "p",
};

function err(status) { const e = new Error(`GitHub API ${status}: x`); e.status = status; return e; }
function rig({ repo = REPO, tree = TREE, truncated = false, readme = "# Title\nhello", pkg = JSON.stringify({ name: "n", version: "1.0.0", scripts: { test: "x", build: "y" }, dependencies: { a: "1" }, devDependencies: { b: "1", c: "2" } }), release = { tag_name: "v1", name: "One", published_at: "t", assets: [{}, {}] }, fail = {} } = {}) {
  const calls = [];
  const gh = async (method, url, body, opts = {}) => {
    calls.push({ url, opts });
    for (const [k, v] of Object.entries(fail)) if (url.includes(k)) throw err(v);
    if (url.endsWith("/languages")) return { data: { JavaScript: 750, TypeScript: 250 } };
    if (url.includes("/commits?")) return { data: [{ sha: "c".repeat(40), author: { login: "alice" }, commit: { message: "fix: thing\n\nbody", committer: { date: "2026-12-03" } } }] };
    if (url.endsWith("/releases/latest")) return release ? { status: 200, data: release } : { status: 404, data: { message: "Not Found" } };
    if (url.includes("/git/trees/")) return { data: { sha: "t", tree, truncated } };
    if (url.includes("/readme?")) { if (readme === null) throw err(404); return Buffer.from(readme); }
    if (url.includes("/contents/package.json")) { if (pkg === null) throw err(404); return Buffer.from(pkg); }
    if (url === `/repos/${O}/${R}`) { if (!repo) throw err(404); return { data: repo }; }
    throw new Error("unexpected " + url);
  };
  const t = makeOverviewTools({ gh });
  return { call: t.tools.repo_overview, stats: t.stats, calls };
}

test("schema: read-only, owner+repo required, no extra args", () => {
  const s = OV_TOOLS[0];
  assert.equal(s.name, "repo_overview");
  assert.deepEqual(s.inputSchema.required, ["owner", "repo"]);
  assert.equal(s.inputSchema.additionalProperties, false);
  assert.equal(baseEffect("repo_overview"), "read");
});

test("full overview: facts, languages %, commit, release, outline, key files, readme, package.json", async () => {
  const r = rig();
  const o = await r.call({ owner: O, repo: R });
  assert.equal(o.repository.default_branch, "main"); assert.equal(o.repository.ref, "main");
  assert.equal(o.repository.license, "MIT"); assert.equal(o.repository.visibility, "private"); assert.deepEqual(o.repository.topics, ["mcp"]);
  assert.equal(o.repository.open_issues_and_prs, 3);
  assert.deepEqual(o.languages, { JavaScript: 75, TypeScript: 25 });
  assert.deepEqual(o.last_commit, { sha: "c".repeat(40), message: "fix: thing", author: "alice", date: "2026-12-03" });
  assert.deepEqual(o.latest_release, { tag: "v1", name: "One", published_at: "t", assets: 2 });
  assert.equal(o.tree.files, 11); // blobs only: dirs and the submodule are not files
  assert.equal(o.tree.bytes, 1161);
  assert.equal(o.readme, "# Title\nhello"); assert.equal(o.readme_truncated, undefined);
  assert.deepEqual(o.package_json, { name: "n", version: "1.0.0", type: null, private: false, scripts: ["test", "build"], dependencies: ["a"], dev_dependencies: 2 });
  assert.deepEqual(o.key_files.ci, [".github/workflows/ci.yml"]);
  assert.deepEqual(o.key_files.readme, ["README.md"]);
  assert.deepEqual(o.key_files.agent_instructions, ["AGENTS.md"]);
  assert.equal(o.errors, undefined);
  assert.equal(r.stats().calls, 1);
});

test("ref is used for every part and URL-encoded", async () => {
  const r = rig();
  const o = await r.call({ owner: O, repo: R, ref: "feat/x y" });
  assert.equal(o.repository.ref, "feat/x y");
  assert.ok(r.calls.some((c) => c.url.includes("/git/trees/feat/x%20y?recursive=1")));
  assert.ok(r.calls.some((c) => c.url.includes("/commits?sha=feat%2Fx%20y&per_page=1")));
  assert.ok(r.calls.some((c) => c.url.includes("/readme?ref=feat%2Fx%20y")));
  assert.ok(r.calls.some((c) => c.url.includes("/contents/package.json?ref=feat%2Fx%20y")));
  const raw = r.calls.filter((c) => c.opts.raw);
  assert.equal(raw.length, 2);
  assert.ok(raw.every((c) => c.opts.accept === "application/vnd.github.raw"));
});

test('E2E self-overview: runner/test/ beyond the default sorted prefix (run 50720273625)', async () => {
  const ref = 'c'.repeat(40);
  // Match the observed ranks, then allow for further growth after #545.
  for (const rank of [143, 144, 145]) {
    const tree = [dir('docs'), ...Array.from({ length: 39 }, (_, i) => blob(`docs/f${i}`)),
      dir('runner'), ...Array.from({ length: rank - 42 }, (_, i) => blob(`runner/a${i}.mjs`)),
      dir('runner/test'), blob('runner/test/example.test.mjs')];
    const { call } = rig({ tree });
    const old = await call({ owner: O, repo: R, ref, depth: 2, readme_chars: 200 });
    assert.equal(old.tree.entries.length, 100);
    assert.equal(old.tree.entries_truncated, rank - 100);
    assert.ok(old.tree.entries.some(e => e.path === 'runner/'));
    // A: the original default request must now keep the directory too.
    assert.ok(old.tree.entries.some(e => e.path === 'runner/test/')); 
    const result = await call(selfOverviewArgs(O, R, ref));
    assert.equal(result.tree.files, old.tree.files);
    assert.equal(result.tree.entries[rank - 1].path, 'runner/test/');
    assert.equal(result.tree.entries[rank - 1].type, 'dir');
    assert.equal(result.tree.entries[rank - 1].files, 1);
    assert.equal(result.tree.entries.length, rank);
  }
});

test('bounded outline selects navigation first, then round-robins files, with exact omission counts', () => {
  const tree = [dir('a'), ...Array.from({length:150}, (_,i)=>blob(`a/f${i}`)), dir('runner'),
    dir('runner/test'), dir('runner/test/sub'), blob('runner/test/x'), blob('runner/y'), {type:'commit',path:'sub'}];
  for (const depth of [1,2,3]) {
    const all = outline(tree,depth,300), cut = outline(tree,depth,2);
    assert.deepEqual(cut.entries.map(e=>e.path), ['a/','runner/']);
    assert.equal(cut.directories_omitted,depth);
    assert.equal(cut.files_omitted,all.entries.filter(e=>e.type==='file').length);
    assert.deepEqual(cut,outline([...tree].reverse(),depth,2));
    assert.equal(cut.files,all.files); assert.equal(cut.bytes,all.bytes);
    assert.deepEqual(cut.by_extension,all.by_extension);
    assert.equal(all.entries_truncated,undefined);
  }
  assert.deepEqual(outline(tree,2,6).entries.map(e=>e.path),['a/','a/f0','runner/','runner/test/','runner/y','sub']);
});

test("outline depth 1: top-level only, folder totals cover everything below", () => {
  const t = outline(TREE, 1, 100);
  const src = t.entries.find((e) => e.path === "src/");
  assert.deepEqual(src, { path: "src/", type: "dir", files: 3, bytes: 900 });
  assert.ok(!t.entries.some((e) => e.path.startsWith("src/lib")));
  assert.ok(t.entries.some((e) => e.path === "README.md" && e.type === "file" && e.bytes === 100));
  assert.ok(!t.entries.some((e) => e.type === "submodule")); // vendor/sub is at depth 2
});

test("outline depth 2: sub-folders, submodules, sorted; max_entries cut is reported", () => {
  const t = outline(TREE, 2, 100);
  assert.deepEqual(t.entries.find((e) => e.path === "src/lib/"), { path: "src/lib/", type: "dir", files: 1, bytes: 400 });
  assert.ok(t.entries.some((e) => e.path === "vendor/sub" && e.type === "submodule"));
  const paths = t.entries.map((e) => e.path);
  assert.deepEqual(paths, [...paths].sort());
  const cut = outline(TREE, 2, 3);
  assert.equal(cut.entries.length, 3); assert.equal(cut.entries_truncated, t.entries.length - 3);
});

test("by_extension: counts, most first, no-extension files and dotfiles", () => {
  const t = outline([blob("a.js"), blob("b.js"), blob("c.md"), blob("Makefile"), blob(".env")], 1, 10);
  assert.deepEqual(t.by_extension, { "(none)": 2, js: 2, md: 1 });
  assert.equal(Object.keys(outline(Array.from({ length: 20 }, (_, i) => blob(`f.e${i}`)), 1, 1).by_extension).length, 15);
});

test("keyFiles: top-level matches only (docs/README.md is not the README), first match wins", () => {
  const k = keyFiles(TREE);
  assert.deepEqual(k.readme, ["README.md"]);
  assert.deepEqual(k.license, ["LICENSE"]);
  assert.deepEqual(k.node, ["package.json"]);
  assert.deepEqual(k.container, ["Dockerfile"]);
  assert.equal(k.truncated, undefined);
  const many = keyFiles(Array.from({ length: 70 }, (_, i) => blob(`.github/workflows/w${i}.yml`)));
  assert.equal(many.ci.length, 60); assert.equal(many.truncated, true);
});

test("readme_chars trims and 0 skips the README call; missing README = null", async () => {
  let r = rig({ readme: "x".repeat(50) });
  let o = await r.call({ owner: O, repo: R, readme_chars: 10 });
  assert.equal(o.readme.length, 10); assert.equal(o.readme_truncated, 40);
  r = rig();
  o = await r.call({ owner: O, repo: R, readme_chars: 0 });
  assert.equal("readme" in o, false); assert.ok(!r.calls.some((c) => c.url.includes("/readme")));
  r = rig({ readme: null });
  o = await r.call({ owner: O, repo: R });
  assert.equal(o.readme, null); assert.equal(o.errors, undefined);
});

test("no release and no package.json are normal (null / absent), not errors", async () => {
  const r = rig({ release: null, pkg: null });
  const o = await r.call({ owner: O, repo: R });
  assert.equal(o.latest_release, null);
  assert.equal("package_json" in o, false);
  assert.equal(o.errors, undefined);
});

test("a failing part goes to errors, the rest still returns", async () => {
  const r = rig({ fail: { "/languages": 500, "/git/trees/": 409, "/readme": 502 } });
  const o = await r.call({ owner: O, repo: R });
  assert.match(o.errors.languages, /500/); assert.match(o.errors.tree, /409/); assert.match(o.errors.readme, /502/);
  assert.equal(o.languages, undefined); assert.equal(o.tree, undefined); assert.equal(o.key_files, undefined);
  assert.equal(o.repository.full_name, `${O}/${R}`); assert.equal(o.last_commit.message, "fix: thing");
});

test("missing repository fails the whole call", async () => {
  const r = rig({ repo: null });
  await assert.rejects(r.call({ owner: O, repo: R }), /404/);
});

test("GitHub's truncated tree is flagged", async () => {
  const o = await rig({ truncated: true }).call({ owner: O, repo: R });
  assert.equal(o.tree.github_truncated, true);
});

test("depth (max 3) and max_entries (max 300) are clamped", async () => {
  const r = rig();
  const o = await r.call({ owner: O, repo: R, depth: 9, max_entries: 9999 });
  assert.ok(o.tree.entries.length <= 300);
  assert.ok(o.tree.entries.some((e) => e.path === "src/lib/c.ts")); // depth clamped to 3
});

test("validation: foreign owner and bad ref make no GitHub call", async () => {
  const r = rig();
  await assert.rejects(r.call({ owner: "someone-else", repo: R }));
  await assert.rejects(r.call({ owner: O, repo: R, ref: "" }), /ref/);
  await assert.rejects(r.call({ owner: O, repo: R, ref: 5 }), /ref/);
  assert.equal(r.calls.length, 0); assert.equal(r.stats().calls, 0);
});

test("summarisePackage: bad JSON, workspaces, engines", () => {
  assert.match(summarisePackage("{").error, /not valid JSON/);
  assert.match(summarisePackage("3").error, /not an object/);
  const s = summarisePackage(JSON.stringify({ private: true, type: "module", engines: { node: ">=20" }, workspaces: ["a", "b"] }));
  assert.deepEqual(s, { name: null, version: null, type: "module", private: true, engines: { node: ">=20" }, scripts: [], dependencies: [], dev_dependencies: 0, workspaces: ["a", "b"] });
  assert.deepEqual(summarisePackage(JSON.stringify({ workspaces: { packages: ["x"] } })).workspaces, ["packages"]);
});

test("keyFiles: manifests one folder down count (monorepos); README/license/CI/git there do not; two down do not", () => {
  const k = keyFiles([
    blob("worker/package.json"), blob("worker/wrangler.toml"), blob("api/go.mod"), blob("web/Dockerfile"), blob("tools/AGENTS.md"),
    blob("docs/README.md"), blob("sub/LICENSE"), blob("sub/.gitignore"), blob("x/ci.yml"), blob("a/b/package.json"),
  ]);
  assert.deepEqual(k, {
    node: ["worker/package.json"], cloud: ["worker/wrangler.toml"], go: ["api/go.mod"], container: ["web/Dockerfile"],
    agent_instructions: ["tools/AGENTS.md"],
  });
});

test("keyFiles: folders never count as key files, even with a key-file name", () => {
  const k = keyFiles([dir("README"), dir("Makefile"), blob("x.txt")]);
  assert.deepEqual(k, {});
});

test("depth is clamped to 3 (a level-4 path stays out) and max_entries to 300", async () => {
  const deep = [dir("a"), dir("a/b"), dir("a/b/c"), dir("a/b/c/d"), blob("a/b/c/d/e.txt")];
  let o = await rig({ tree: deep }).call({ owner: O, repo: R, depth: 9 });
  assert.ok(o.tree.entries.some((e) => e.path === "a/b/c/"));
  assert.ok(!o.tree.entries.some((e) => e.path.startsWith("a/b/c/d")));
  const wide = Array.from({ length: 400 }, (_, i) => blob(`f${String(i).padStart(3, "0")}.txt`));
  o = await rig({ tree: wide }).call({ owner: O, repo: R, max_entries: 9999 });
  assert.equal(o.tree.entries.length, 300); assert.equal(o.tree.entries_truncated, 100);
});
