import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { makeWikiTools, findPage, pageFiles, pageName, pageUrl, slug, WIKI_TOOLS } from "../wiki-tools.mjs";
import { makeGitSessions } from "../git-sessions.mjs";
import { makeLabeler } from "../ifc.mjs";
import { ARG_DEPENDENT, effectOf, reposOf, toolVisible } from "../../worker/src/profiles.js";

process.env.ALLOWED_OWNERS = "me";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "wiki-"));

// A fake git-sessions instance: "the wiki" is a folder; open copies it, push copies back (or rejects N times).
function fakeGit({ pages = {}, missing = false, rejectPushes = 0, openError = null } = {}) {
  const root = tmp();
  const remote = {};
  Object.assign(remote, pages);
  const log = [];
  let n = 0, rejects = rejectPushes;
  const sessions = new Map();
  const git = { tools: {
    async git_session_open({ owner, repo }) {
      log.push(["open", owner, repo]);
      if (openError) throw new Error(openError);
      if (missing) throw new Error("git_session_open: clone failed: remote: Repository not found.\nfatal: repository 'https://github.com/x/y.wiki.git/' not found");
      const id = `s${++n}`;
      const dir = path.join(root, id, "w");
      fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".git", "Ignored.md"), "never listed");
      for (const [f, t] of Object.entries(remote)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); }
      sessions.set(id, { dir, staged: [] });
      return { session_id: id, branch: "master", head: `h${n}` };
    },
    async git_session_write({ session_id, files }) {
      const s = sessions.get(session_id);
      for (const f of files) { log.push(["write", f.path, f.delete ? "DEL" : f.text]); s.staged.push(f); }
      return { written: files.length };
    },
    async git_run({ session_id, args }) { log.push(["run", ...args]); return { ok: true, exit_code: 0, stdout: "", stderr: "" }; },
    async git_push({ session_id, owner, repo, branch }) {
      log.push(["push", owner, repo, branch]);
      if (rejects > 0) { rejects--; remote["Other.md"] = "someone else"; throw new Error("git_push: rejected - the branch moved"); }
      for (const f of sessions.get(session_id).staged) { if (f.delete) delete remote[f.path]; else remote[f.path] = f.text; }
      return { pushed: true, commit: "c0ffee" };
    },
    async git_session_close({ session_id }) { log.push(["close", session_id]); fs.rmSync(path.join(root, session_id), { recursive: true, force: true }); sessions.delete(session_id); return { closed: true }; },
  } };
  return { git, root, remote, log };
}
const W = (opts) => { const f = fakeGit(opts); return { ...f, w: makeWikiTools({ git: f.git, root: f.root }).tools.wiki, mk: makeWikiTools({ git: f.git, root: f.root }) }; };
const PAGES = { "Home.md": "# Welcome\nStart here.\n", "Getting-Started.md": "Install it.\nThen RUN it.\n", "guides/Deep-Dive.rst": "Deep text\n", "image.png": "x" };

test("names, slugs, urls", () => {
  assert.equal(slug("  Getting   Started "), "Getting-Started");
  assert.equal(pageName("guides/Getting-Started.md"), "Getting Started");
  assert.equal(pageName("Notes.markdown"), "Notes");
  assert.equal(pageUrl("o", "r", "x/C++ Tips.md"), "https://github.com/o/r/wiki/C%2B%2B%20Tips");
  const files = ["Getting-Started.md", "Home.md", "guides/Deep-Dive.rst"];
  assert.equal(findPage(files, "getting started"), "Getting-Started.md");
  assert.equal(findPage(files, "Home.md"), "Home.md");
  assert.equal(findPage(files, "Deep-Dive.rst"), "guides/Deep-Dive.rst");
  assert.equal(findPage(files, "deep dive"), "guides/Deep-Dive.rst");
  assert.equal(findPage(files, "Missing"), null);
  assert.equal(WIKI_TOOLS[0].name, "wiki");
});

test("pageFiles: only page extensions, skips .git, sorted, nested", () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, ".git"), { recursive: true }); fs.writeFileSync(path.join(d, ".git", "X.md"), "");
  fs.mkdirSync(path.join(d, "a")); fs.writeFileSync(path.join(d, "a", "Z.md"), ""); fs.writeFileSync(path.join(d, "B.md"), ""); fs.writeFileSync(path.join(d, "pic.png"), "");
  assert.deepEqual(pageFiles(d), ["a/Z.md", "B.md"].sort((a, b) => a.localeCompare(b)));
});

test("list: pages with name, file, bytes, url; session always closed", async () => {
  const { w, log } = W({ pages: PAGES });
  const r = await w({ owner: "me", repo: "r", action: "list" });
  assert.equal(r.count, 3);
  assert.deepEqual(r.pages.map((p) => p.file), ["Getting-Started.md", "guides/Deep-Dive.rst", "Home.md"]);
  const gs = r.pages.find((p) => p.file === "Getting-Started.md");
  assert.equal(gs.name, "Getting Started"); assert.equal(gs.bytes, 25); assert.equal(gs.url, "https://github.com/me/r/wiki/Getting-Started");
  assert.equal(r.head, "h1");
  assert.deepEqual(log.at(-1), ["close", "s1"]);
});

test("read: by name or file; missing page names the count; long text cut", async () => {
  const { w, log } = W({ pages: { ...PAGES, "Big.md": "x".repeat(200005) } });
  const r = await w({ owner: "me", repo: "r", action: "read", page: "getting started" });
  assert.equal(r.text, PAGES["Getting-Started.md"]); assert.equal(r.page, "Getting Started"); assert.equal(r.bytes, 25); assert.equal(r.truncated, undefined);
  await assert.rejects(w({ owner: "me", repo: "r", action: "read", page: "Nope" }), /no page "Nope" in the wiki \(4 pages/);
  assert.deepEqual(log.at(-1)[0], "close");
  const b = await w({ owner: "me", repo: "r", action: "read", page: "Big" });
  assert.equal(b.text.length, 200000); assert.equal(b.truncated, true); assert.equal(b.bytes, 200005);
});

test("search: case-insensitive lines, page-name hits, limit and more", async () => {
  const { w } = W({ pages: PAGES });
  let r = await w({ owner: "me", repo: "r", action: "search", query: "run" });
  assert.deepEqual(r.matches, [{ page: "Getting Started", file: "Getting-Started.md", line: 2, text: "Then RUN it." }]);
  assert.equal(r.pages_searched, 3); assert.equal(r.total_matches, 1); assert.equal(r.more, undefined);
  r = await w({ owner: "me", repo: "r", action: "search", query: "deep" });
  assert.equal(r.total_matches, 1); assert.equal(r.matches[0].line, 1);
  r = await w({ owner: "me", repo: "r", action: "search", query: "home" });
  assert.deepEqual(r.matches, [{ page: "Home", file: "Home.md", line: 0, text: "(page name matches)" }]);
  r = await w({ owner: "me", repo: "r", action: "search", query: "t", limit: 2 });
  assert.equal(r.returned, 2); assert.ok(r.total_matches > 2); assert.equal(r.more, r.total_matches - 2);
});

test("write: create new page as Markdown, update existing keeps its file, unchanged commits nothing", async () => {
  const { w, log, remote } = W({ pages: PAGES });
  let r = await w({ owner: "me", repo: "r", action: "write", page: "Release Notes", text: "v1\n" });
  assert.equal(r.created, true); assert.equal(r.file, "Release-Notes.md"); assert.equal(r.commit, "c0ffee"); assert.equal(r.branch, "master"); assert.equal(r.attempts, 1);
  assert.equal(remote["Release-Notes.md"], "v1\n");
  assert.ok(log.some((l) => l[0] === "run" && l[1] === "commit" && l[3] === "Create Release Notes"));
  assert.ok(log.some((l) => l[0] === "push" && l[3] === "master"));
  r = await w({ owner: "me", repo: "r", action: "write", page: "deep dive", text: "New\n", message: "my msg" });
  assert.equal(r.created, false); assert.equal(r.file, "guides/Deep-Dive.rst"); assert.equal(remote["guides/Deep-Dive.rst"], "New\n");
  assert.ok(log.some((l) => l[0] === "run" && l[1] === "commit" && l[3] === "my msg"));
  const pushes = log.filter((l) => l[0] === "push").length;
  r = await w({ owner: "me", repo: "r", action: "write", page: "Home", text: PAGES["Home.md"] });
  assert.equal(r.changed, false);
  assert.equal(log.filter((l) => l[0] === "push").length, pushes);
  assert.equal(log.at(-1)[0], "close");
  r = await w({ owner: "me", repo: "r", action: "write", page: "Notes.textile", text: "t" });
  assert.equal(r.file, "Notes.textile");
  r = await w({ owner: "me", repo: "r", action: "write", page: "Home", text: "changed" });
  assert.ok(log.some((l) => l[0] === "run" && l[1] === "commit" && l[3] === "Update Home"));
});

test("delete: removes the file; missing page refused before any write", async () => {
  const { w, remote, log } = W({ pages: PAGES });
  const r = await w({ owner: "me", repo: "r", action: "delete", page: "Getting Started" });
  assert.equal(r.action, "delete"); assert.equal(remote["Getting-Started.md"], undefined);
  assert.ok(log.some((l) => l[0] === "run" && l[3] === "Delete Getting Started"));
  const writes = log.filter((l) => l[0] === "write").length;
  await assert.rejects(w({ owner: "me", repo: "r", action: "delete", page: "Ghost" }), /no page "Ghost".*nothing was deleted/);
  assert.equal(log.filter((l) => l[0] === "write").length, writes);
  assert.equal(log.at(-1)[0], "close");
});

test("write retries with a fresh clone when the push is rejected; gives up after 3", async () => {
  let f = W({ pages: PAGES, rejectPushes: 2 });
  const r = await f.w({ owner: "me", repo: "r", action: "write", page: "Home", text: "mine" });
  assert.equal(r.attempts, 3); assert.equal(f.remote["Home.md"], "mine"); assert.equal(f.remote["Other.md"], "someone else");
  assert.equal(f.log.filter((l) => l[0] === "open").length, 3);
  assert.equal(f.log.filter((l) => l[0] === "close").length, 3);
  f = W({ pages: PAGES, rejectPushes: 3 });
  await assert.rejects(f.w({ owner: "me", repo: "r", action: "write", page: "Home", text: "mine" }), /rejected/);
  assert.equal(f.log.filter((l) => l[0] === "open").length, 3);
  f = W({ pages: PAGES, rejectPushes: 1 });
  const st = makeWikiTools({ git: f.git, root: f.root });
  await st.tools.wiki({ owner: "me", repo: "r", action: "write", page: "Home", text: "x" });
  assert.deepEqual(st.stats(), { calls: 1, reads: 0, writes: 1, write_retries: 1 });
});

test("exact file name wins over a same-name page in another format; search limit capped at 500", async () => {
  assert.equal(findPage(["Notes.md", "Notes.rst"], "Notes.rst"), "Notes.rst");
  const { w } = W({ pages: { "Many.md": "hit\n".repeat(600) } });
  const r = await w({ owner: "me", repo: "r", action: "search", query: "hit", limit: 1000 });
  assert.equal(r.returned, 500); assert.equal(r.total_matches, 600); assert.equal(r.more, 100);
});

test("a failing commit is reported, nothing pushed", async () => {
  const f = fakeGit({ pages: PAGES });
  const run = f.git.tools.git_run;
  f.git.tools.git_run = async (a) => (a.args[0] === "commit" ? { ok: false, exit_code: 1, stdout: "", stderr: "commit broke" } : run(a));
  const w = makeWikiTools({ git: f.git, root: f.root }).tools.wiki;
  await assert.rejects(w({ owner: "me", repo: "r", action: "write", page: "Home", text: "x" }), /git commit failed: commit broke/);
  assert.equal(f.log.filter((l) => l[0] === "push").length, 0);
  assert.equal(f.log.at(-1)[0], "close");
});

test("non-rejection push errors are not retried", async () => {
  const f = fakeGit({ pages: PAGES });
  f.git.tools.git_push = async () => { throw new Error("git_push: failed: permission denied"); };
  const w = makeWikiTools({ git: f.git, root: f.root }).tools.wiki;
  await assert.rejects(w({ owner: "me", repo: "r", action: "write", page: "Home", text: "x" }), /permission denied/);
  assert.equal(f.log.filter((l) => l[0] === "open").length, 1);
});

test("missing wiki -> plain explanation; other open errors pass through", async () => {
  await assert.rejects(W({ missing: true }).w({ owner: "me", repo: "r", action: "list" }), /me\/r has no wiki yet.*first page is saved on github\.com.*has_wiki:true.*only public/s);
  await assert.rejects(W({ openError: "owner \"x\" is not allowed" }).w({ owner: "me", repo: "r", action: "list" }), /^Error: owner "x" is not allowed/);
});

test("missing REPOSITORY (not just its wiki) says so, with gh; an existing repo keeps the wiki explanation", async () => {
  const f = fakeGit({ missing: true });
  const ghGone = async () => { const e = new Error("GitHub API 404: Not Found"); e.status = 404; throw e; };
  await assert.rejects(makeWikiTools({ git: f.git, root: f.root, gh: ghGone }).tools.wiki({ owner: "me", repo: "r", action: "list" }),
    /repository me\/r not found, or this token cannot see it/);
  const ghHere = async () => ({ data: { full_name: "me/r" } });
  await assert.rejects(makeWikiTools({ git: f.git, root: f.root, gh: ghHere }).tools.wiki({ owner: "me", repo: "r", action: "list" }), /me\/r has no wiki yet/);
});

test("argument checks happen before any clone", async () => {
  const { w, log } = W({ pages: PAGES });
  const bad = [
    [{ owner: "me", repo: "r", action: "rename" }, /action must be one of list, read, search, write, delete/],
    [{ owner: "me", repo: "r", action: "read" }, /page: a page name/],
    [{ owner: "me", repo: "r", action: "read", page: "a/b" }, /page: a page name/],
    [{ owner: "me", repo: "r", action: "delete", page: "x".repeat(201) }, /page: a page name/],
    [{ owner: "me", repo: "r", action: "write", page: "P" }, /write needs text/],
    [{ owner: "me", repo: "r", action: "write", page: "P", text: "x".repeat(1048577) }, /over 1 MB/],
    [{ owner: "me", repo: "r", action: "write", page: "P", text: "x", message: " " }, /message must be/],
    [{ owner: "me", repo: "r", action: "search" }, /search needs a query/],
    [{ owner: "me", repo: "r", action: "search", query: "  " }, /search needs a query/],
    [{ owner: "../x", repo: "r", action: "list" }, /./],
  ];
  for (const [a, re] of bad) await assert.rejects(w(a), re, JSON.stringify(a).slice(0, 80));
  assert.equal(log.length, 0);
  const ok = await w({ owner: "me", repo: "r", action: "write", page: "P", text: "x".repeat(1048576) });
  assert.equal(ok.changed, true);
});

test("permissions: list/read/search read, write write, delete destructive; read-only connections see the tool", () => {
  assert.equal(effectOf("wiki", { action: "list" }), "read");
  assert.equal(effectOf("wiki", { action: "read" }), "read");
  assert.equal(effectOf("wiki", { action: "search" }), "read");
  assert.equal(effectOf("wiki", { action: "write" }), "write");
  assert.equal(effectOf("wiki", { action: "delete" }), "destructive");
  assert.equal(effectOf("wiki", {}), "write");
  assert.equal(ARG_DEPENDENT.has("wiki"), true);
  assert.equal(toolVisible({ tier: "read-only", enabled: true, allow_tools: [], deny_tools: [] }, "wiki"), true);
  assert.deepEqual(reposOf("wiki", { owner: "me", repo: "r", action: "list" }), ["me/r"]);
});

test("IFC: wiki reads are user content, writes are metadata", async () => {
  const gh = async (m, p) => ({ data: { private: p.endsWith("/priv") } });
  const l = makeLabeler({ gh, env: {} });
  assert.deepEqual(await l.labelFor("wiki", { owner: "o", repo: "pub", action: "read" }, {}), { integrity: "untrusted", confidentiality: "public" });
  assert.deepEqual(await l.labelFor("wiki", { owner: "o", repo: "pub", action: "search" }, {}), { integrity: "untrusted", confidentiality: "public" });
  assert.deepEqual(await l.labelFor("wiki", { owner: "o", repo: "pub", action: "list" }, {}), { integrity: "untrusted", confidentiality: "public" });
  assert.deepEqual(await l.labelFor("wiki", { owner: "o", repo: "pub", action: "write" }, {}), { integrity: "trusted", confidentiality: "public" });
  assert.deepEqual(await l.labelFor("wiki", { owner: "o", repo: "priv", action: "read" }, {}), { integrity: "trusted", confidentiality: "private" });
});

let hasGit = true;
try { execFileSync("git", ["--version"], { stdio: "ignore" }); } catch { hasGit = false; }
test("real git: write, list, read, search, delete against a local bare wiki repository", { skip: !hasGit && "git not installed" }, async () => {
  const dir = tmp();
  const G = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=master", "-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8" }).trim();
  const bare = path.join(dir, "me", "r.wiki.git");
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  G(dir, "init", "--bare", bare);
  const seed = path.join(dir, "seed");
  G(dir, "init", seed);
  fs.writeFileSync(path.join(seed, "Home.md"), "Welcome\n");
  G(seed, "add", "-A"); G(seed, "commit", "-m", "first"); G(seed, "push", bare, "master");
  const root = path.join(dir, "sessions");
  const env = { PATH: process.env.PATH, ALLOWED_OWNERS: "me", GIT_ALLOW_PROTOCOL_TEST: "file", GIT_AUTHOR_NAME: "bot", GIT_AUTHOR_EMAIL: "b@b", GIT_COMMITTER_NAME: "bot", GIT_COMMITTER_EMAIL: "b@b" };
  const git = makeGitSessions({ token: "t0k3n-0000000", env, root, remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.wiki.git` });
  const w = makeWikiTools({ git, root }).tools.wiki;
  const c = await w({ owner: "me", repo: "r", action: "write", page: "Getting Started", text: "Step one\n" });
  assert.equal(c.created, true);
  assert.equal(G(dir, "--git-dir", bare, "show", "master:Getting-Started.md"), "Step one");
  assert.equal(G(dir, "--git-dir", bare, "log", "-1", "--format=%s", "master"), "Create Getting Started");
  const l = await w({ owner: "me", repo: "r", action: "list" });
  assert.deepEqual(l.pages.map((p) => p.name), ["Getting Started", "Home"]);
  assert.equal((await w({ owner: "me", repo: "r", action: "read", page: "home" })).text, "Welcome\n");
  assert.equal((await w({ owner: "me", repo: "r", action: "search", query: "STEP" })).matches[0].file, "Getting-Started.md");
  await w({ owner: "me", repo: "r", action: "delete", page: "Getting Started" });
  assert.equal(G(dir, "--git-dir", bare, "ls-tree", "--name-only", "master"), "Home.md");
  await assert.rejects(makeWikiTools({ git: makeGitSessions({ token: "t0k3n-0000000", env, root: path.join(dir, "s2"), remoteUrl: (o, r) => `file://${path.join(dir, o, r)}.nowiki.git` }), root: path.join(dir, "s2") }).tools.wiki({ owner: "me", repo: "r", action: "list" }), /has no wiki yet/);
  git.closeAll();
});
