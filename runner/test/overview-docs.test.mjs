import test from "node:test";
import assert from "node:assert/strict";
import { makeOverviewTools, docFiles, docTitle } from "../overview-tools.mjs";

process.env.ALLOWED_OWNERS = "me";
const blob = (path, size = 10) => ({ path, type: "blob", size });
const TREE = [
  blob("README.md", 100), blob("CHANGELOG.md", 50), blob("llms.txt", 5), blob("notes.txt", 5), blob("src/a.js"), blob("src/README.md"),
  { path: "docs", type: "tree" }, blob("docs/guide.md", 300), blob("docs/api/ref.rst", 200), blob("docs/big.md", 300000),
  blob("docs/img.png"), blob("doc/x.adoc"), blob("wiki/Home.md"), blob("guides/start.mdx"),
];
const FILES = {
  "README.md": "# My Project\ntext", "CHANGELOG.md": "Changelog\n=========\n", "llms.txt": "no heading",
  "docs/guide.md": "---\ntitle: \"User guide\"\nlayout: x\n---\n# Other", "docs/api/ref.rst": "API reference\n-------------\n",
  "doc/x.adoc": "= AsciiDoc Title\n", "wiki/Home.md": "\n\n## Wiki home ##\n", "guides/start.mdx": "import X from 'y'\n\n# Start here",
};
function fake() {
  const calls = [];
  const err = (s) => Object.assign(new Error(`GitHub ${s}`), { status: s });
  const gh = async (method, url, body, opts = {}) => {
    calls.push({ url, opts });
    if (url === "/repos/me/r") return { status: 200, data: { full_name: "me/r", default_branch: "main" } };
    if (url.endsWith("/languages")) return { status: 200, data: {} };
    if (url.includes("/commits?")) return { status: 200, data: [] };
    if (url.includes("/releases/latest")) return { status: 404, data: {} };
    if (url.includes("/git/trees/")) return { status: 200, data: { tree: TREE } };
    if (url.includes("/readme?")) return Buffer.from(FILES["README.md"]);
    if (url.includes("/contents/package.json")) throw err(404);
    const m = /\/contents\/(.+)\?ref=/.exec(url);
    if (m) { const p = decodeURIComponent(m[1]); if (p in FILES) return Buffer.from(FILES[p]); throw err(404); }
    throw err(404);
  };
  return { gh, calls, t: makeOverviewTools({ gh }).tools.repo_overview };
}
const docReads = (calls) => calls.filter((c) => c.opts.raw && /\/contents\//.test(c.url) && !/package\.json/.test(c.url));

test("docFiles: doc folders + top-level docs + llms.txt; shallow first; no code, images or nested READMEs", () => {
  assert.deepEqual(docFiles(TREE).map((d) => d.path), [
    "CHANGELOG.md", "README.md", "llms.txt",
    "doc/x.adoc", "docs/big.md", "docs/guide.md", "guides/start.mdx", "wiki/Home.md",
    "docs/api/ref.rst",
  ]);
});

test("repo_overview docs_max: list capped, the rest counted; only listed files are read", async () => {
  const f = fake();
  const out = await f.t({ owner: "me", repo: "r", docs: true, docs_max: 4, readme_chars: 0 });
  assert.equal(out.docs.files, 9);
  assert.equal(out.docs.entries.length, 4);
  assert.equal(out.docs.entries_truncated, 5);
  assert.equal(docReads(f.calls).length, 4);
  const d = fake();
  const def = await d.t({ owner: "me", repo: "r", docs: true });
  assert.equal(def.docs.entries.length, 9, "default 60 shows all 9");
  assert.equal(def.docs.entries_truncated, undefined);
});

test("docTitle: ATX, front matter, Setext / RST, AsciiDoc, none", () => {
  assert.equal(docTitle("# Hello  \nx"), "Hello");
  assert.equal(docTitle("---\ntitle: 'T1'\n---\n# H"), "T1");
  assert.equal(docTitle("---\nlayout: x\n---\n\n## After FM ##"), "After FM");
  assert.equal(docTitle("Title\n====="), "Title");
  assert.equal(docTitle("= Doc"), "Doc");
  assert.equal(docTitle("\uFEFF# BOM"), "BOM");
  assert.equal(docTitle("just text\nmore"), null);
  assert.equal(docTitle(""), null);
});

test("repo_overview without docs: no docs part, no extra reads", async () => {
  const f = fake();
  const out = await f.t({ owner: "me", repo: "r" });
  assert.equal(out.docs, undefined);
  assert.equal(docReads(f.calls).length, 0);
});

test("repo_overview docs: list + titles of the first N (big files skipped)", async () => {
  const f = fake();
  const out = await f.t({ owner: "me", repo: "r", docs: true, readme_chars: 0 });
  assert.equal(out.docs.files, 9);
  assert.equal(out.docs.titles_read, 8, "docs/big.md (300 KB) is not read");
  const byPath = Object.fromEntries(out.docs.entries.map((d) => [d.path, d.title]));
  assert.deepEqual(byPath, {
    "CHANGELOG.md": "Changelog", "README.md": "My Project", "llms.txt": undefined, "doc/x.adoc": "AsciiDoc Title",
    "docs/api/ref.rst": "API reference", "docs/big.md": undefined, "docs/guide.md": "User guide",
    "guides/start.mdx": "Start here", "wiki/Home.md": "Wiki home",
  });
  assert.equal(docReads(f.calls).length, 8);
});

test("repo_overview doc_titles: 0 = list only; 2 = only the first two read", async () => {
  let f = fake();
  let out = await f.t({ owner: "me", repo: "r", docs: true, doc_titles: 0 });
  assert.equal(out.docs.titles_read, 0);
  assert.equal(docReads(f.calls).length, 0);
  f = fake();
  out = await f.t({ owner: "me", repo: "r", docs: true, doc_titles: 2 });
  assert.equal(docReads(f.calls).length, 2);
  assert.deepEqual(out.docs.entries.filter((d) => d.title).map((d) => d.path), ["CHANGELOG.md", "README.md"]);
});

test("repo_overview docs: bad arguments refused before any GitHub call", async () => {
  for (const [args, re] of [
    [{ docs: "yes" }, /^Error: docs must be true or false/],
    [{ doc_titles: 3 }, /^Error: doc_titles works with docs: true/],
    [{ docs: true, doc_titles: -1 }, /doc_titles/],
    [{ docs_max: 5 }, /^Error: docs_max works with docs: true/],
    [{ docs: true, docs_max: 0 }, /docs_max/],
  ]) {
    const f = fake();
    await assert.rejects(f.t({ owner: "me", repo: "r", ...args }), re);
    assert.equal(f.calls.length, 0);
  }
});
