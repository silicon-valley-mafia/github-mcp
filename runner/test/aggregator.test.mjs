import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-up-"));
process.env.ALLOWED_OWNERS = "example-owner";
process.env.UPLOAD_MIN_FREE_MB = "0"; // free-disk floor (#79) is tested in upload-store.test.mjs
const A = await import("../aggregator.mjs");

// A tiny fake GitHub (git data API + raw contents) kept in memory.
function fakeGitHub({ files = {}, raceOnce = false } = {}) {
  const blobs = new Map(); const trees = new Map(); const commits = new Map();
  const put = (buf) => { const sha = A.gitBlobSha(buf); blobs.set(sha, buf); return sha; };
  const rootTree = {}; for (const [p, c] of Object.entries(files)) rootTree[p] = put(Buffer.from(c));
  trees.set("t0", rootTree); commits.set("c0", { tree: "t0" });
  const refs = { main: "c0" };
  let n = 0; let raced = !raceOnce; const log = [];
  const gh = async (method, url, body, opts = {}) => {
    log.push(`${method} ${url}`);
    let m;
    if (method === "GET" && (m = /git\/ref\/heads\/(.+)$/.exec(url))) {
      if (!refs[m[1]]) { const e = new Error("GitHub API 404"); e.status = 404; throw e; }
      return { status: 200, data: { object: { sha: refs[m[1]] } } };
    }
    if (method === "GET" && (m = /git\/commits\/(\w+)$/.exec(url))) return { status: 200, data: { tree: { sha: commits.get(m[1]).tree } } };
    if (method === "POST" && url.endsWith("/git/blobs")) return { status: 201, data: { sha: put(Buffer.from(body.content, "base64")) } };
    if (method === "POST" && url.endsWith("/git/trees")) {
      const t = { ...trees.get(body.base_tree) };
      for (const e of body.tree) if (e.sha === null) delete t[e.path]; // order-independent, like GitHub
      for (const e of body.tree) {
        if (e.sha === null) continue;
        const parts = e.path.split("/");
        for (let i = 1; i < parts.length; i++) if (t[parts.slice(0, i).join("/")]) { const err = new Error("GitHub API 422: GitRPC::BadObjectState"); err.status = 422; throw err; }
      }
      for (const e of body.tree) {
        if (e.sha === null) continue;
        for (const k of Object.keys(t)) if (k.startsWith(e.path + "/")) delete t[k]; // a blob over a folder replaces it, like GitHub
        t[e.path] = e.sha;
      }
      const same = (x, y) => JSON.stringify(Object.entries(x).sort()) === JSON.stringify(Object.entries(y).sort());
      if (same(t, trees.get(body.base_tree))) return { status: 201, data: { sha: body.base_tree } };
      const id = `t${++n}`; trees.set(id, t); return { status: 201, data: { sha: id } };
    }
    if (method === "POST" && url.endsWith("/git/commits")) { const id = `c${++n}`; commits.set(id, { tree: body.tree, parent: body.parents[0] }); return { status: 201, data: { sha: id } }; }
    if (method === "PATCH" && (m = /git\/refs\/heads\/(.+)$/.exec(url))) {
      assert.equal(body.force, false, "never force");
      if (!raced) { raced = true; const t = { ...trees.get(commits.get(refs.main).tree), "other.txt": put(Buffer.from("someone else")) }; trees.set("tR", t); commits.set("cR", { tree: "tR" }); refs.main = "cR"; return { status: 422, data: { message: "Update is not a fast forward" } }; }
      if (commits.get(body.sha).parent !== refs[m[1]]) return { status: 422, data: { message: "Update is not a fast forward" } };
      refs[m[1]] = body.sha; return { status: 200, data: {} };
    }
    if (method === "GET" && !opts.raw && (m = /\/contents(?:\/([^?]*))?(?:\?ref=(.+))?$/.exec(url))) {
      const ref = m[2] ? decodeURIComponent(m[2]) : "main"; const c = refs[ref] || ref; const t = trees.get(commits.get(c).tree);
      const dir = m[1] ? decodeURIComponent(m[1]) : ""; const pre = dir ? dir + "/" : "";
      const seen = new Map();
      for (const p of Object.keys(t)) {
        if (!p.startsWith(pre)) continue;
        const rest = p.slice(pre.length); const i = rest.indexOf("/");
        seen.set(i < 0 ? rest : rest.slice(0, i), i < 0 ? { type: "file", sha: t[p] } : { type: "dir" });
      }
      if (!seen.size && t[dir]) return { status: 200, data: { type: "file", name: dir.split("/").pop(), sha: t[dir] } };
      if (!seen.size) return { status: 404, data: { message: "Not Found" } };
      return { status: 200, data: [...seen].map(([name, v]) => ({ name, ...v })) };
    }
    if (method === "GET" && (m = /\/contents\/(.+?)(\?ref=(.+))?$/.exec(url)) && opts.raw) {
      const ref = m[3] ? decodeURIComponent(m[3]) : "main";
      const c = refs[ref] || ref; const t = trees.get(commits.get(c).tree); const p = decodeURIComponent(m[1]);
      if (!t[p]) { const e = new Error("GitHub API 404"); e.status = 404; throw e; }
      return blobs.get(t[p]);
    }
    if (method === "GET" && /\/repos\/[^/]+\/[^/]+$/.test(url)) return { status: 200, data: { default_branch: "main" } };
    if (method === "GET" && (m = /git\/trees\/([^?]+)/.exec(url))) {
      const [rf, sub] = decodeURIComponent(m[1]).split(/:(.*)/s); const c = refs[rf] || rf; const all = trees.get(commits.get(c).tree);
      const pre = sub ? sub + "/" : ""; const t = Object.fromEntries(Object.entries(all).filter(([q]) => q.startsWith(pre)).map(([q, v]) => [q.slice(pre.length), v]));
      if (sub && !Object.keys(t).length) return { status: 404, data: { message: "Not Found" } };
      // like GitHub's recursive listing: sub-folders come as "tree" entries too
      const dirs = new Set(); for (const q of Object.keys(t)) { const ps = q.split("/"); for (let i = 1; i < ps.length; i++) dirs.add(ps.slice(0, i).join("/")); }
      return { status: 200, data: { truncated: false, tree: [...[...dirs].map((d) => ({ path: d, type: "tree", mode: "040000", sha: "t-" + d })), ...Object.entries(t).map(([p, s]) => ({ path: p, type: "blob", mode: "100644", sha: s, size: blobs.get(s).length }))] } };
    }
    throw new Error(`fake GitHub: unhandled ${method} ${url}`);
  };
  const fileAt = (p) => { const t = trees.get(commits.get(refs.main).tree); return t[p] ? blobs.get(t[p]) : undefined; };
  return { gh, refs, fileAt, log };
}
const base = { owner: "example-owner", repo: "artifacts-1", branch: "main", message: "test" };

test("path and owner guards", () => {
  for (const bad of ["/etc/passwd", "a/../b", "a//b", ".github/workflows/x.yml", ".GITHUB/Workflows/x.yml", ".git/config", "a\\b"]) {
    assert.throws(() => A.checkWritePath(bad), undefined, bad);
  }
  A.checkWritePath("images/a.png");
  assert.throws(() => A.checkRepo("someone-else", "x"), /not allowed/);
  A.checkRepo("Example-Owner", "github-mcp");
  const saved = process.env.ALLOWED_OWNERS;
  delete process.env.ALLOWED_OWNERS;
  assert.throws(() => A.checkRepo("example-owner", "x"), /ALLOWED_OWNERS is not set/);
  process.env.ALLOWED_OWNERS = saved;
});

test("git blob sha matches git's", () => {
  assert.equal(A.gitBlobSha(Buffer.from("hello\n")), "ce013625030ba8dba906f756967f9e9ca394464a");
});

test("write_binary commits exact bytes (incl. NUL and high bytes)", async () => {
  const g = fakeGitHub();
  const tools = A.makeTools({ gh: g.gh });
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0xff, 0x00]);
  const r = await tools.write_binary({ ...base, path: "img/x.png", content_base64: bytes.toString("base64"), expected_sha256: A.sha256(bytes) });
  assert.equal(r.written, true);
  assert.equal(r.sha256_match, true);
  assert.ok(g.fileAt("img/x.png").equals(bytes));
});

test("write_binary refuses on sha256 mismatch and writes nothing", async () => {
  const g = fakeGitHub();
  const r = await A.makeTools({ gh: g.gh }).write_binary({ ...base, path: "x.bin", content_base64: "AAEC", expected_sha256: "00".repeat(32) });
  assert.equal(r.written, false);
  assert.equal(g.refs.main, "c0");
});

test("write_binary rejects bad base64 and two sources", async () => {
  const t = A.makeTools({ gh: fakeGitHub().gh });
  await assert.rejects(t.write_binary({ ...base, path: "x", content_base64: "not base64!!" }), /base64/);
  await assert.rejects(t.write_binary({ ...base, path: "x", content_base64: "AAAA", url: "https://x" }), /exactly one/);
});

test("write_binary from url", async () => {
  const g = fakeGitHub();
  const bytes = crypto.randomBytes(5000);
  const fetchImpl = async () => new Response(bytes, { headers: { "content-length": String(bytes.length) } });
  const r = await A.makeTools({ gh: g.gh, fetchImpl }).write_binary({ ...base, path: "dl/file.pdf", url: "https://example.com/f.pdf" });
  assert.equal(r.bytes, 5000);
  assert.ok(g.fileAt("dl/file.pdf").equals(bytes));
  await assert.rejects(A.makeTools({ gh: g.gh, fetchImpl }).write_binary({ ...base, path: "x", url: "http://insecure" }), /https/);
});

test("upload_chunk + write_binary reassembles in order with checks", async () => {
  const g = fakeGitHub();
  const t = A.makeTools({ gh: g.gh });
  const bytes = crypto.randomBytes(10000);
  const parts = [bytes.subarray(0, 2700), bytes.subarray(2700, 5400), bytes.subarray(5400)];
  const first = await t.upload_chunk({ seq: 0, data_base64: parts[0].toString("base64"), chunk_sha256: A.sha256(parts[0]) });
  const bad = await t.upload_chunk({ upload_id: first.upload_id, seq: 1, data_base64: parts[1].toString("base64"), chunk_sha256: "ff".repeat(32) });
  assert.equal(bad.stored, false);
  await t.upload_chunk({ upload_id: first.upload_id, seq: 2, data_base64: parts[2].toString("base64") });
  await assert.rejects(t.write_binary({ ...base, path: "big.zip", upload_id: first.upload_id }), /chunk 1 is missing/);
  await t.upload_chunk({ upload_id: first.upload_id, seq: 1, data_base64: parts[1].toString("base64") });
  const r = await t.write_binary({ ...base, path: "big.zip", upload_id: first.upload_id, expected_sha256: A.sha256(bytes) });
  assert.equal(r.written, true);
  assert.ok(g.fileAt("big.zip").equals(bytes));
});

test("commit_files: text + binary + delete in one commit, retries after a race", async () => {
  const g = fakeGitHub({ files: { "old.txt": "x" }, raceOnce: true });
  const r = await A.makeTools({ gh: g.gh }).commit_files({ ...base, files: [
    { path: "a.md", text: "hello" }, { path: "b.bin", content_base64: Buffer.from([0, 1, 2]).toString("base64") }, { path: "old.txt", delete: true },
  ] });
  assert.equal(r.attempts, 2);
  assert.equal(g.fileAt("a.md").toString(), "hello");
  assert.deepEqual([...g.fileAt("b.bin")], [0, 1, 2]);
  assert.equal(g.fileAt("old.txt"), undefined);
  assert.equal(g.fileAt("other.txt").toString(), "someone else", "the other writer's file survives");
});

test("commit_files: deleting a missing path is skipped and reported (no 422), folders refused", async () => {
  const g = fakeGitHub({ files: { "e2e/big.bin": "B", "e2e/keep.md": "k" } });
  const t = A.makeTools({ gh: g.gh });
  const r = await t.commit_files({ ...base, files: [
    { path: "e2e/note.md", text: "ok" }, { path: "e2e/big.bin", delete: true }, { path: "e2e/gone.bin", delete: true }, { path: "nodir/x", delete: true },
  ] });
  assert.equal(r.written, true);
  assert.deepEqual(r.deleted, ["e2e/big.bin"]);
  assert.deepEqual(r.not_found, ["e2e/gone.bin", "nodir/x"]);
  assert.equal(g.fileAt("e2e/big.bin"), undefined);
  assert.equal(g.fileAt("e2e/keep.md").toString(), "k");
  const only = await t.commit_files({ ...base, files: [{ path: "e2e/gone.bin", delete: true }] });
  assert.equal(only.written, false);
  assert.equal(only.commit, null);
  await assert.rejects(t.commit_files({ ...base, files: [{ path: "e2e", delete: true }] }), /is a folder/);
});

test("commit_files: the same path twice is refused before anything is written", async () => {
  const g = fakeGitHub({ files: { "a.txt": "1" } });
  const t = A.makeTools({ gh: g.gh });
  await assert.rejects(t.commit_files({ ...base, files: [{ path: "d.txt", text: "first" }, { path: "d.txt", text: "second" }] }), /given twice/);
  await assert.rejects(t.commit_files({ ...base, files: [{ path: "a.txt", text: "x" }, { path: "a.txt", delete: true }] }), /given twice/);
  assert.equal(g.fileAt("d.txt"), undefined);
  assert.equal(g.fileAt("a.txt").toString(), "1");
  assert.ok(!g.log.some((l) => l.startsWith("PATCH")), "no branch update");
});

test("commit_files: a file and a folder with one name in one call is refused (also in a dry run); delete + nested write still allowed", async () => {
  const g = fakeGitHub({ files: { "a.txt": "1" } });
  const t = A.makeTools({ gh: g.gh });
  const clash = /t\/zz is written as a file and is also the folder of t\/zz\/y\.txt in the same call.*nothing written/;
  // live 2026-12-10: the dry run listed both as "create", the real call failed with 422 GitRPC::BadObjectState
  await assert.rejects(t.commit_files({ ...base, files: [{ path: "t/zz", text: "file" }, { path: "t/zz/y.txt", text: "nested" }] }), clash);
  await assert.rejects(t.commit_files({ ...base, files: [{ path: "t/zz/y.txt", text: "nested" }, { path: "t/zz", text: "file" }] }), clash, "order does not matter");
  await assert.rejects(t.commit_files({ ...base, dry_run: true, files: [{ path: "t/zz", text: "file" }, { path: "t/zz/q/y.txt", text: "deep" }] }), /t\/zz is written as a file/);
  assert.ok(!g.log.some((l) => l.startsWith("PATCH")), "no branch update");
  // a file turning into a folder: delete "a.txt" and write "a.txt/b.txt" in one call is fine
  const ok = await t.commit_files({ ...base, files: [{ path: "a.txt", delete: true }, { path: "a.txt/b.txt", text: "now a folder" }] });
  assert.equal(ok.written, true);
  assert.equal(g.fileAt("a.txt/b.txt").toString(), "now a folder");
});

test("commit_files: content that is already there makes no commit", async () => {
  const g = fakeGitHub({ files: { "a.txt": "same", "b.txt": "2" } });
  const t = A.makeTools({ gh: g.gh });
  const before = g.refs.main;
  const r = await t.commit_files({ ...base, files: [{ path: "a.txt", text: "same" }] });
  assert.equal(r.written, false);
  assert.equal(r.commit, null);
  assert.equal(r.unchanged, true);
  assert.match(r.note, /already has this content/);
  assert.equal(g.refs.main, before, "branch not moved");
  const w = await t.commit_files({ ...base, files: [{ path: "a.txt", text: "same" }, { path: "b.txt", text: "new" }] });
  assert.equal(w.written, true);
  assert.notEqual(g.refs.main, before);
  assert.equal(g.fileAt("b.txt").toString(), "new");
});

test("append_text: empty text is refused, nothing written", async () => {
  const g = fakeGitHub({ files: { "log.md": "x" } });
  const t = A.makeTools({ gh: g.gh });
  const before = g.refs.main;
  await assert.rejects(t.append_text({ ...base, path: "log.md", text: "" }), /text is empty/);
  await assert.rejects(t.append_text({ ...base, path: "log.md" }), /text is empty/);
  assert.equal(g.refs.main, before);
});

test("a file is never written over a folder (whole folder would be replaced) - every write tool", async () => {
  const files = { "keep/a.txt": "A", "keep/sub/b.txt": "B", "log.txt": "x" };
  const g = fakeGitHub({ files });
  const t = A.makeTools({ gh: g.gh });
  const before = g.refs.main;
  await assert.rejects(t.commit_files({ ...base, files: [{ path: "keep", text: "file" }] }), /is a folder.*nothing written/);
  await assert.rejects(t.commit_files({ ...base, files: [{ path: "ok.txt", text: "1" }, { path: "keep/sub", text: "file" }] }), /keep\/sub is a folder/);
  await assert.rejects(t.write_binary({ ...base, path: "keep/sub", content_base64: "QUJD" }), /is a folder/);
  const mark = g.log.length;
  await assert.rejects(t.append_text({ ...base, path: "keep", text: "line" }), /is a folder/);
  assert.ok(!g.log.slice(mark).some((l) => /\/contents\/keep\?ref=/.test(l)), "the folder is never read as file content");
  assert.equal(g.refs.main, before, "nothing committed");
  assert.equal(g.fileAt("keep/sub/b.txt").toString(), "B");
  // a normal write next to the folder still works, and so does overwriting a file
  const ok = await t.commit_files({ ...base, files: [{ path: "keep/c.txt", text: "C" }, { path: "log.txt", text: "y" }] });
  assert.equal(ok.written, true);
  assert.equal(g.fileAt("keep/sub/b.txt").toString(), "B");
});

test("a path inside an existing FILE gets a clear error instead of GitHub's 422 BadObjectState", async () => {
  const g = fakeGitHub({ files: { "a.txt": "x", "d/f.txt": "y" } });
  const t = A.makeTools({ gh: g.gh });
  await assert.rejects(t.commit_files({ ...base, files: [{ path: "a.txt/child.txt", text: "1" }] }), /a\.txt is a file on main, so a\.txt\/child\.txt cannot be created inside it/);
  assert.ok(!g.log.some((l) => l.startsWith("POST") && l.endsWith("/git/trees")), "refused before any tree is made");
  await assert.rejects(t.commit_files({ ...base, files: [{ path: "d/f.txt/x/y.txt", text: "1" }] }), /d\/f\.txt is a file on main/);
  assert.equal(g.fileAt("a.txt").toString(), "x");
  // an unrelated 422 is passed through unchanged
  const other = Object.assign(new Error("GitHub API 422: something else"), { status: 422 });
  assert.equal(await A.explainBadTree(g.gh, base.owner, base.repo, "main", ["a.txt/q"], "main", other), other);
});

test("commit_files with expected_head_sha refuses instead of retrying", async () => {
  const g = fakeGitHub();
  await assert.rejects(A.makeTools({ gh: g.gh }).commit_files({ ...base, expected_head_sha: "zzz", files: [{ path: "a", text: "1" }] }), /not the expected/);
});

test("append_text appends server-side, adds a newline, survives a race", async () => {
  const g = fakeGitHub({ files: { "log.md": "line 1" }, raceOnce: true });
  const t = A.makeTools({ gh: g.gh });
  const r = await t.append_text({ ...base, path: "log.md", text: "line 2\n" });
  assert.equal(g.fileAt("log.md").toString(), "line 1\nline 2\n");
  assert.equal(r.bytes_before, 6);
  await t.append_text({ ...base, path: "new.md", text: "first\n" });
  assert.equal(g.fileAt("new.md").toString(), "first\n");
  await assert.rejects(t.append_text({ ...base, path: "log.md", text: "x", expected_blob_sha: "abc" }), /file changed/);
});

test("read_file_any_size: facts, slices, text vs base64, inline limit", async () => {
  const big = Buffer.alloc(1200000, 0x41);
  const g = fakeGitHub({ files: { "a.txt": "héllo", "big.txt": big.toString() } });
  const t = A.makeTools({ gh: g.gh });
  let r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "a.txt" });
  assert.equal(r.text, "héllo");
  assert.equal(r.sha256, A.sha256(Buffer.from("héllo")));
  assert.equal(r.github_blob_sha, A.gitBlobSha(Buffer.from("héllo")));
  assert.equal(r.matches_github, true);
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt" });
  assert.equal(r.size, 1200000);
  assert.equal(r.over_1mib, true);
  assert.equal(r.text, undefined);
  assert.match(r.content_note, /slices/);
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt", offset: 1199990, length: 50 });
  assert.equal(r.slice.length, 10);
  assert.equal(r.text, "AAAAAAAAAA");
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "a.txt", as: "base64" });
  assert.equal(Buffer.from(r.content_base64, "base64").toString(), "héllo");
});

test("read_file_any_size: resource links (as=link, too-big slices) + fileLink", async () => {
  const big = Buffer.alloc(450000, 0x42);
  const g = fakeGitHub({ files: { "d/a b.txt": "hi", "big.txt": big.toString(), "e.txt": "" } });
  // Resolve the moving name once; the fixture maps its immutable SHA to this snapshot.
  const pin='a'.repeat(40);
  const t = A.makeTools({gh:(m,p,...args)=>p.includes('/commits?')?{data:[{sha:pin}]}:g.gh(m,p.replace(pin,'main'),...args)});
  let r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "d/a b.txt", as: "link", ref: "main" });
  assert.equal(r.text, undefined);
  assert.match(r.content_note, /as=link/);
  assert.deepEqual(r.resource_links, [{ uri: `github://${base.owner}/${base.repo}/d/a%20b.txt?ref=${pin}&offset=0&length=2`, name: "a b.txt",
    mimeType: "text/plain", description: "d/a b.txt bytes 0-1 of 2", size: 2 }]);
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt" });
  assert.equal(r.text, undefined);
  assert.match(r.content_note, /over max_inline_bytes 30000[\s\S]*resources\/read/);
  assert.equal(r.resource_links.length, 1);
  assert.equal(r.resource_links[0].uri, `github://${base.owner}/${base.repo}/big.txt?ref=${pin}&offset=0&length=200000`);
  assert.equal(r.resource_links[0].description, "big.txt bytes 0-199999 of 450000; next part: offset=200000");
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt", offset: 400000, max_inline_bytes: 100 });
  assert.equal(r.resource_links[0].uri, `github://${base.owner}/${base.repo}/big.txt?ref=${pin}&offset=400000&length=50000`);
  assert.equal(r.resource_links[0].description, "big.txt bytes 400000-449999 of 450000");
  // negative offset = from the end (was silently read from byte 0)
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "e.txt", offset: -5 });
  assert.equal(r.slice.offset, 0, "empty file: clamps to 0");
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt", offset: -10 });
  assert.deepEqual([r.slice.offset, r.slice.length, r.text], [449990, 10, "BBBBBBBBBB"]);
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt", offset: 999999 });
  assert.deepEqual([r.slice.offset, r.slice.length, r.text], [450000, 0, ""]);
  assert.match(r.content_note, /offset 999999 is at or past the end of the file \(450000 bytes\)/);
  await assert.rejects(t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt", length: -5 }), /length -5: give 0 or more/);
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt", offset: 0, length: 10 });
  assert.equal(r.text, "BBBBBBBBBB");
  assert.equal(r.resource_links, undefined, "small slices stay inline, no link");
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt", as: "none" });
  assert.equal(r.resource_links, undefined, "as=none: facts only");
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "e.txt", as: "link" });
  assert.equal(r.resource_links, undefined);
  assert.match(r.content_note, /slice is empty/);
  assert.equal(r.read_calls, undefined, "empty slice: no calls");
  // #83 P2: every not-inlined reply also lists the exact read_file_any_size calls (clients without resources/read)
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt", ref: "main" });
  assert.equal(r.read_calls.length, 8, "capped at READ_CALLS_MAX");
  assert.equal(A.READ_CALLS_MAX, 8);
  assert.deepEqual(r.read_calls[0], { tool: "read_file_any_size", arguments: { owner: base.owner, repo: base.repo, path: "big.txt", ref: pin, offset: 0, length: 30000, max_inline_bytes: 30000 } });
  assert.deepEqual(r.read_calls[7].arguments.offset, 210000);
  assert.equal(r.read_calls_next_offset, 240000);
  let parts = [];
  for (const c of r.read_calls) { const p = await t[c.tool](c.arguments); assert.equal(p.read_calls, undefined); parts.push(p.text); }
  assert.equal(parts.join(""), "B".repeat(240000));
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt", offset: 449000, as: "link" });
  assert.deepEqual(r.read_calls, [{ tool: "read_file_any_size", arguments: { owner: base.owner, repo: base.repo, path: "big.txt", ref: pin, offset: 449000, length: 1000, max_inline_bytes: 1000 } }]);
  assert.equal(r.read_calls_next_offset, null);
  assert.match(r.content_note, /read_calls/);
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.txt", offset: 0, length: 500, max_inline_bytes: 200 });
  assert.deepEqual(r.read_calls.map((c) => c.arguments.length), [200, 200, 100], "parts follow max_inline_bytes");
  assert.deepEqual(A.readCalls("t", { a: 1 }, 5, 0, 10), { read_calls: [], read_calls_next_offset: null });
  assert.equal(A.fileLink({ owner: "o", repo: "r", path: "x", length: 0 }), null);
  assert.equal(A.fileLink({ owner: "o", repo: "r", path: "a/b c+d", ref: "feat/x", offset: 7, length: 3 }).uri, "github://o/r/a/b%20c%2Bd?ref=feat%2Fx&offset=7&length=3");
  assert.equal(A.fileLink({ owner: "o", repo: "r", path: "x", length: 5 }).mimeType, "application/octet-stream");
});

test("read_file_any_size: as=image (type by bytes, whole file, size cap) + handler image item", async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20, 1)]);
  const gif = Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.alloc(10, 2)]);
  const webp = Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4, 0), Buffer.from("WEBPVP8 ", "latin1")]);
  const huge = Buffer.concat([png.subarray(0, 8), Buffer.alloc(A.IMAGE_MAX_BYTES, 0)]);
  assert.equal(A.imageMime(png), "image/png");
  assert.equal(A.imageMime(jpg), "image/jpeg");
  assert.equal(A.imageMime(gif), "image/gif");
  assert.equal(A.imageMime(webp), "image/webp");
  assert.equal(A.imageMime(Buffer.from("<svg/>")), null);
  const g = fakeGitHub({ files: { "s.png": png, "wrong.jpg": png, "t.png": "not an image",
    "big.png": huge } });
  const t = A.makeTools({ gh: g.gh });
  let r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "s.png", as: "image" });
  const raw = r[A.IMAGE_ITEM] ? Buffer.from(r[A.IMAGE_ITEM].data, "base64") : null;
  assert.ok(raw, "image item attached");
  assert.equal(r[A.IMAGE_ITEM].type, "image");
  assert.equal(r[A.IMAGE_ITEM].mimeType, "image/png");
  assert.equal(r.image.bytes, r.size);
  assert.equal(r.content_base64, undefined, "no base64 in the JSON facts");
  assert.ok(!JSON.stringify(r).includes(r[A.IMAGE_ITEM].data), "picture not inside the JSON text");
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "wrong.jpg", as: "image" });
  assert.equal(r[A.IMAGE_ITEM] && r[A.IMAGE_ITEM].mimeType, "image/png", "type from the bytes, not the extension");
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "t.png", as: "image" });
  assert.equal(r[A.IMAGE_ITEM], undefined);
  assert.match(r.content_note, /not a PNG\/JPEG\/GIF\/WebP/);
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "s.png", as: "image", offset: 4 });
  assert.equal(r[A.IMAGE_ITEM], undefined);
  assert.match(r.content_note, /whole file/);
  r = await t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "big.png", as: "image" });
  assert.equal(r[A.IMAGE_ITEM], undefined);
  assert.match(r.content_note, /over the 1048576-byte image limit/);
  assert.ok(r.read_calls.length > 0, "a way to still get the bytes");

  const img = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
  const h = A.createHandler({
    runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x",
    tools: { read_file_any_size: async () => ({ size: 8, image: { mime: "image/png", bytes: 8 }, [A.IMAGE_ITEM]: img }) },
    callOfficialImpl: async (_u, _t, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }),
  });
  let out = "";
  const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file_any_size", arguments: {} } })); })();
  req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
  await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
  const res = JSON.parse(out).result;
  assert.equal(res.content.length, 2);
  assert.equal(res.content[0].type, "text");
  assert.equal(JSON.parse(res.content[0].text).image.mime, "image/png");
  assert.deepEqual(res.content[1], img);
});

test("handler: resource_links become resource_link content items after the JSON text", async () => {
  const link = { uri: "github://o/r/a.txt?offset=0&length=3", name: "a.txt", mimeType: "text/plain", description: "a.txt bytes 0-2 of 3", size: 3 };
  const h = A.createHandler({
    runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x",
    tools: { read_file_any_size: async () => ({ size: 3, resource_links: [link, null, { uri: 5 }] }), write_binary: async () => ({ ok: 1 }) },
    callOfficialImpl: async (_u, _t, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }),
  });
  const call = async (name) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } })); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out).result;
  };
  let r = await call("read_file_any_size");
  assert.equal(r.content.length, 2, "bad entries skipped");
  assert.equal(r.content[0].type, "text");
  assert.deepEqual(JSON.parse(r.content[0].text).resource_links[0], link, "JSON copy kept for text-only clients");
  assert.deepEqual(r.content[1], { type: "resource_link", ...link });
  r = await call("write_binary");
  assert.equal(r.content.length, 1);
});

test("list_files", async () => {
  const g = fakeGitHub({ files: { "docs/a.md": "1", "docs/b.png": "22", "x.txt": "3" } });
  const r = await A.makeTools({ gh: g.gh }).list_files({ owner: base.owner, repo: base.repo, path: "docs" });
  assert.deepEqual(r.files.map((f) => f.path).sort(), ["docs/a.md", "docs/b.png"]);
  assert.equal(r.files.find((f) => f.path === "docs/b.png").mime, "image/png");
});

test("hosted bridge: session kept, re-initialized after 404, token sent, event stream parsed", async () => {
  const seen = []; let sessions = 0; let expireNext = false;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); const h = init.headers;
    seen.push({ method: body.method, sid: h["mcp-session-id"], auth: h.authorization, toolsets: h["x-mcp-toolsets"] });
    if (body.method === "initialize") { sessions++; return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), { headers: { "content-type": "application/json", "mcp-session-id": `s${sessions}` } }); }
    if (!body.id) return new Response(null, { status: 202 });
    if (expireNext) { expireNext = false; return new Response("gone", { status: 404 }); }
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: h["mcp-session-id"] } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  };
  const r = A.makeRemote({ token: "pat-x", url: "https://hosted/mcp/", toolsets: "all", fetchImpl });
  assert.equal((await r.call({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.ok, "s1");
  expireNext = true;
  // Re-establish on the next explicit call, not by replaying the rejected one.
  assert.equal((await r.call({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result.isError, true);
  assert.equal(sessions, 1);
  assert.equal((await r.call({ jsonrpc: "2.0", id: 3, method: "tools/list" })).result.ok, "s2");
  assert.equal(sessions, 2);
  assert.ok(seen.every((s) => s.auth === "Bearer pat-x" && s.toolsets === "all"));
  assert.deepEqual(seen.slice(0, 3).map((s) => s.method), ["initialize", "notifications/initialized", "tools/list"]);
});

test("handler: hosted-only tools are added and routed to the hosted server; local wins on duplicates", async () => {
  const remoteCalls = [];
  const remote = { call: async (msg) => {
    remoteCalls.push(msg.method === "tools/call" ? msg.params.name : msg.method);
    if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "get_me" }, { name: "create_pull_request_with_copilot" }, { name: "github_support_docs_search" }, { name: "write_binary" }] } };
    return { jsonrpc: "2.0", id: msg.id, result: { from: "hosted" } };
  } };
  const h = A.createHandler({
    runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x", tools: {}, remote,
    callOfficialImpl: async (_u, _t, msg) => msg.method === "tools/list" ? { jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "get_me" }] } } : { jsonrpc: "2.0", id: msg.id, result: { from: "local" } },
  });
  const call = async (body) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify(body)); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out);
  };
  const names = (await call({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.map((t) => t.name);
  assert.equal(names.filter((n) => n === "get_me").length, 1);
  assert.equal(names.filter((n) => n === "write_binary").length, 1, "our tool, not a hosted copy");
  assert.ok(names.includes("create_pull_request_with_copilot") && names.includes("github_support_docs_search"));
  assert.equal((await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "github_support_docs_search", arguments: { query: "x" } } })).result.from, "hosted");
  assert.equal((await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_me" } })).result.from, "local");
  assert.match(h.state.remoteNote, /ok: 2 hosted-only/);
});

test("handler: hosted server down -> local tools still served", async () => {
  const h = A.createHandler({
    runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x", tools: {},
    remote: { call: async () => { throw new Error("HTTP 503"); } },
    callOfficialImpl: async (_u, _t, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "get_me" }] } }),
  });
  let out = "";
  const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })); })();
  req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
  await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
  assert.ok(JSON.parse(out).result.tools.some((t) => t.name === "get_me"));
  assert.match(h.state.remoteNote, /unavailable/);
});

test("handler: runner key required, tools merged, custom call, forward, errors", async () => {
  const official = [{ name: "get_me" }, { name: "write_binary" }];
  const forwarded = [];
  const h = A.createHandler({
    runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x",
    tools: { write_binary: async () => ({ ok: 1 }), read_file_any_size: async () => { throw new Error("boom"); } },
    callOfficialImpl: async (_u, _t, msg) => { forwarded.push(msg.method); return msg.method === "tools/list" ? { jsonrpc: "2.0", id: msg.id, result: { tools: official } } : { jsonrpc: "2.0", id: msg.id, result: { from: "official" } }; },
  });
  const call = async (body, key = "rk-123456789012345") => {
    let status, out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify(body)); })();
    req.headers = { "x-runner-key": key }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: (s) => { status = s; }, end: (b) => { out = b; } });
    return { status, body: out ? JSON.parse(out) : null };
  };
  assert.equal((await call({ jsonrpc: "2.0", id: 1, method: "ping" }, "wrong")).status, 401);
  const list = await call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = list.body.result.tools.map((t) => t.name);
  assert.equal(names.filter((n) => n === "write_binary").length, 1, "custom tool replaces a same-named official one");
  assert.ok(names.includes("get_me") && names.includes("upload_chunk"));
  assert.deepEqual((await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write_binary", arguments: {} } })).body.result.isError, false);
  const err = await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_file_any_size", arguments: {} } });
  assert.equal(err.body.result.isError, true);
  assert.match(err.body.result.content[0].text, /boom/);
  assert.equal((await call({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_me" } })).body.result.from, "official");
  assert.equal((await call({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
});

// #113: the official push_files replaced a whole folder with a file (found live 2026-12-05).
function treeGh(tree, { fail = null } = {}) {
  // tree: { "p2": [{name,type}], "p2/log.txt": {type:"file"} }  (keys are folder or file paths, "" = root)
  const calls = [];
  const gh = async (method, path, _body, opts = {}) => {
    calls.push(`${method} ${path}`);
    if (fail) { const e = new Error(fail); e.status = 403; throw e; }
    const m = /^\/repos\/[^/]+\/[^/]+\/contents(?:\/(.*?))?\?ref=/.exec(path);
    if (!m) throw new Error("unexpected " + path);
    const key = m[1] ? decodeURIComponent(m[1]) : "";
    if (!(key in tree)) {
      if ((opts.allow || []).includes(404)) return { status: 404, data: null };
      throw new Error("404");
    }
    return { status: 200, data: tree[key] };
  };
  return { gh, calls };
}
const TREE = { "": [{ name: "p2", type: "dir" }], p2: [{ name: "g", type: "dir" }, { name: "log.txt", type: "file" }], "p2/log.txt": { type: "file", name: "log.txt" }, "p2/g": [{ name: "x.txt", type: "file" }] };

test("official write guard: push_files over a folder is refused, nothing sent to GitHub's server", async () => {
  const { gh } = treeGh(TREE);
  const stats = { checked: 0, refused: 0, last: null };
  const guard = A.makeOfficialWriteGuard(gh, stats);
  const m = await guard("push_files", { owner: "o", repo: "r", branch: "b", files: [{ path: "p2/new.txt", content: "a" }, { path: "p2/g", content: "boom" }] });
  assert.match(m, /^p2\/g is a folder on b; writing a file there would replace the whole folder; nothing written$/);
  assert.equal(stats.refused, 1);
  assert.equal(await guard("push_files", { owner: "o", repo: "r", branch: "b", files: [{ path: "/p2/g/", content: "boom" }] }) !== null, true, "slashes trimmed");
  assert.match(await guard("create_or_update_file", { owner: "o", repo: "r", branch: "b", path: "p2/log.txt/child.txt", content: "c" }),
    /^p2\/log\.txt is a file on b, so p2\/log\.txt\/child\.txt cannot be created inside it; nothing written$/);
  assert.equal(await guard("push_files", { owner: "o", repo: "r", branch: "b", files: [{ path: "p2/new.txt", content: "a" }, { path: "p2/g/x.txt", content: "a" }] }), null, "ordinary writes pass");
  assert.equal(await guard("create_or_update_file", { owner: "o", repo: "r", branch: "b", path: "p2/log.txt", content: "a" }), null, "updating a file passes");
});

test("official write guard: push_files writing a file and a folder with one name is refused without any lookup (live 2026-12-10)", async () => {
  const { gh, calls } = treeGh(TREE);
  const stats = { checked: 0, refused: 0, last: null };
  const guard = A.makeOfficialWriteGuard(gh, stats);
  // live: GitHub answered a bare "422 GitRPC::BadObjectState" for exactly this call
  assert.equal(await guard("push_files", { owner: "o", repo: "r", branch: "b", files: [{ path: "t/zz", content: "file" }, { path: "t/zz/y.txt", content: "nested" }] }),
    "t/zz is written as a file and is also the folder of t/zz/y.txt in the same call; a path can't be both; nothing written");
  assert.equal(stats.refused, 1);
  assert.equal(calls.length, 0, "decided from the arguments alone");
  assert.equal(A.fileFolderClash(["a/b/c.txt", "a"]), "a is written as a file and is also the folder of a/b/c.txt in the same call; a path can't be both; nothing written");
  assert.equal(A.fileFolderClash(["a/b.txt", "a/c.txt", "ab"]), null, "a shared prefix is not a folder");
  // live 2026-12-10: the same path twice committed only the second content, silently
  assert.equal(await guard("push_files", { owner: "o", repo: "r", branch: "b", files: [{ path: "t/dup.txt", content: "first" }, { path: "/t/dup.txt", content: "second" }] }),
    "t/dup.txt is given twice; give each path once; nothing written");
  assert.equal(stats.refused, 2);
  assert.equal(calls.length, 0);
});

test("official write guard: other tools and failed lookups are never refused", async () => {
  const quiet = treeGh(TREE);
  const guard = A.makeOfficialWriteGuard(quiet.gh, { checked: 0, refused: 0, last: null });
  assert.equal(await guard("delete_file", { owner: "o", repo: "r", branch: "b", path: "p2/g" }), null);
  assert.equal(await guard("push_files", { owner: "o", repo: "r", files: [{ path: "p2/g" }] }), null, "no branch: GitHub answers");
  assert.equal(quiet.calls.length, 0, "no lookups for these");
  const broken = treeGh(TREE, { fail: "403 forbidden" });
  assert.equal(await A.makeOfficialWriteGuard(broken.gh, { checked: 0, refused: 0, last: null })("push_files", { owner: "o", repo: "r", branch: "b", files: [{ path: "p2/g" }] }), null, "fails open");
});

test("handler: an official tool's bare 404 names what is missing (live 2026-12-10); found things keep GitHub's text", async () => {
  const gh = async (m, u) => {
    if (u === "/repos/o/gone") return { status: 404, data: {} };
    if (/^\/repos\/o\/r$/.test(u)) return { status: 200, data: {} };
    if (u.includes("/commits/nope")) return { status: 404, data: {} };
    if (u.includes("/commits/")) return { status: 200, data: {} };
    if (u.endsWith("/issues/99999")) return { status: 404, data: {} };
    if (u.includes("/issues/")) return { status: 200, data: {} };
    throw new Error("no route " + u);
  };
  const h = A.createHandler({
    runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x", tools: {},
    callOfficialImpl: async (_u, _t, msg) => msg.method === "tools/list" ? { jsonrpc: "2.0", id: msg.id, result: { tools: [] } }
      : { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `failed: GET https://api.github.com/x: 404 Not Found []` }], isError: true } },
    explainNotFound: A.makeNotFoundExplainer(gh),
  });
  const call = async (name, args) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out).result.content[0].text;
  };
  assert.match(await call("merge_pull_request", { owner: "o", repo: "r", pullNumber: 99999 }), /^merge_pull_request failed: issue or pull request #99999 not found in o\/r \(GitHub: failed: GET .*404 Not Found \[\]\)$/);
  assert.match(await call("add_issue_comment", { owner: "o", repo: "r", issue_number: 99999, body: "x" }), /^add_issue_comment failed: issue or pull request #99999 not found/);
  assert.match(await call("create_branch", { owner: "o", repo: "r", branch: "new-one", from_branch: "nope" }), /^create_branch failed: branch, tag or commit "nope" not found in o\/r/);
  assert.match(await call("list_commits", { owner: "o", repo: "gone" }), /^list_commits failed: repository o\/gone not found/);
  // live 2026-12-10: list_commits names the branch in `sha`
  assert.match(await call("list_commits", { owner: "o", repo: "r", sha: "nope" }), /^list_commits failed: branch, tag or commit "nope" not found in o\/r/);
  // create_branch: the new branch name is never "missing"; with everything present GitHub's text stays
  assert.equal(await call("create_branch", { owner: "o", repo: "r", branch: "new-one" }), "failed: GET https://api.github.com/x: 404 Not Found []");
});

test("handler: a guarded official write is refused before the official server is called", async () => {
  const sent = [];
  const { gh } = treeGh(TREE);
  const h = A.createHandler({
    runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x", tools: {},
    callOfficialImpl: async (_u, _t, msg) => { sent.push(msg.method === "tools/call" ? msg.params.name : msg.method); return { jsonrpc: "2.0", id: msg.id, result: msg.method === "tools/list" ? { tools: [] } : { content: [{ type: "text", text: "done" }] } }; },
    officialWriteGuard: A.makeOfficialWriteGuard(gh, { checked: 0, refused: 0, last: null }),
  });
  const call = async (name, args) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out).result;
  };
  let r = await call("push_files", { owner: "o", repo: "r", branch: "b", message: "m", files: [{ path: "p2/g", content: "boom" }] });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /^push_files failed: p2\/g is a folder on b; .*nothing written$/);
  assert.equal(sent.includes("push_files"), false, "official server never asked to write");
  r = await call("push_files", { owner: "o", repo: "r", branch: "b", message: "m", files: [{ path: "p2/ok.txt", content: "fine" }] });
  assert.equal(r.isError, undefined);
  assert.equal(sent.filter((n) => n === "push_files").length, 1, "ordinary write goes through");
});

// #113 follow-up: the folder guard must not refuse a restructure GitHub does as a whole (live 2026-12-05: 0.42.5 refused
// "delete file g + create g/x.txt" while its own dry run approved it).
test("folder guard: file -> folder and folder -> file in one commit are allowed; a partial one is refused; dry run agrees", async () => {
  const g = fakeGitHub({ files: { "f.txt": "x", "dir/a.txt": "1", "dir/b/c.txt": "2", "other.txt": "o" } });
  const t = A.makeTools({ gh: g.gh });
  const ff = [{ path: "f.txt/new.txt", text: "n" }, { path: "f.txt", delete: true }]; // write listed first: order does not matter
  const pv = await t.commit_files({ ...base, files: ff, dry_run: true });
  assert.deepEqual([pv.summary.create, pv.summary.delete], [1, 1]);
  let r = await t.commit_files({ ...base, files: ff });
  assert.equal(r.written, true);
  assert.equal(g.fileAt("f.txt/new.txt").toString(), "n");
  assert.equal(g.fileAt("f.txt"), undefined);

  const partial = [{ path: "dir/a.txt", delete: true }, { path: "dir", text: "F" }];
  const head = g.refs.main;
  await assert.rejects(t.commit_files({ ...base, files: partial, dry_run: true }), /dir is a folder on main/);
  await assert.rejects(t.commit_files({ ...base, files: partial }), /dir is a folder on main; writing a file there would replace the whole folder/);
  assert.equal(g.refs.main, head, "nothing written");
  assert.equal(g.fileAt("dir/b/c.txt").toString(), "2", "the file nobody deleted is still there");

  const full = [{ path: "dir", text: "F" }, { path: "dir/a.txt", delete: true }, { path: "dir/b/c.txt", delete: true }];
  const pv2 = await t.commit_files({ ...base, files: full, dry_run: true });
  assert.deepEqual([pv2.summary.create, pv2.summary.delete], [1, 2]);
  r = await t.commit_files({ ...base, files: full });
  assert.equal(r.written, true);
  assert.equal(g.fileAt("dir").toString(), "F");
  assert.equal(g.fileAt("dir/a.txt"), undefined);
});

test("folder guard: dry run refuses a path inside a file like the real write does", async () => {
  const g = fakeGitHub({ files: { "other.txt": "o" } });
  const t = A.makeTools({ gh: g.gh });
  await assert.rejects(t.commit_files({ ...base, files: [{ path: "other.txt/x.txt", text: "1" }], dry_run: true }), /other\.txt is a file on main, so other\.txt\/x\.txt cannot be created inside it/);
});

test("previewChanges: a folder target is refused unless the caller says every file in it is deleted", async () => {
  const P = await import("../plan.mjs");
  const g = fakeGitHub({ files: { "dir/a.txt": "1" } });
  const args = { owner: base.owner, repo: base.repo, branch: "main", head: "c0", message: "m", files: [{ path: "dir", bytes: Buffer.from("F") }] };
  await assert.rejects(P.previewChanges(g.gh, args), /dir is a folder on main; nothing would be written/);
  const r = await P.previewChanges(g.gh, { ...args, emptied: new Set(["dir"]) });
  assert.equal(r.summary.create, 1);
});

// #114 (live 2026-12-05): CRLF files got bare "\n" from append_text, patch_text never matched "\n" in a CRLF file, and
// append_text wrote text into a binary file (patch_text already refused that).
test("eolOf: CRLF only when every line break is CRLF", () => {
  assert.equal(A.eolOf(Buffer.from("a\r\nb\r\n")), "\r\n");
  assert.equal(A.eolOf(Buffer.from("a\r\nb\n")), "\n", "mixed stays LF");
  assert.equal(A.eolOf(Buffer.from("a\nb\n")), "\n");
  assert.equal(A.eolOf(Buffer.from("no breaks")), "\n");
  assert.equal(A.eolOf(Buffer.alloc(0)), "\n");
  assert.equal(A.toEol("x\ny\r\nz", "\r\n"), "x\r\ny\r\nz", "never doubles an existing CRLF");
  assert.equal(A.toEol("x\ny", "\n"), "x\ny");
});

test("append_text keeps CRLF files CRLF, leaves LF/mixed files alone, refuses binary files", async () => {
  const bin = Buffer.from([0, 1, 2, 0x50, 0x4e, 0x47, 0x0a]).toString("latin1");
  const g = fakeGitHub({ files: { "c.txt": "a\r\nb", "l.txt": "a\nb", "m.txt": "a\r\nb\nc", "bin.dat": bin } });
  const t = A.makeTools({ gh: g.gh });
  await t.append_text({ ...base, path: "c.txt", text: "x\ny" });
  assert.equal(g.fileAt("c.txt").toString(), "a\r\nb\r\nx\r\ny");
  await t.append_text({ ...base, path: "c.txt", text: "z\n" });
  assert.equal(g.fileAt("c.txt").toString(), "a\r\nb\r\nx\r\ny\r\nz\r\n");
  await t.append_text({ ...base, path: "l.txt", text: "x\ny" });
  assert.equal(g.fileAt("l.txt").toString(), "a\nb\nx\ny");
  await t.append_text({ ...base, path: "m.txt", text: "x" });
  assert.equal(g.fileAt("m.txt").toString(), "a\r\nb\nc\nx");
  await t.append_text({ ...base, path: "new.txt", text: "n\nm" });
  assert.equal(g.fileAt("new.txt").toString(), "n\nm");
  const head = g.refs.main;
  await assert.rejects(t.append_text({ ...base, path: "bin.dat", text: "oops" }), /bin\.dat is not UTF-8 text; appending text would corrupt it/);
  assert.equal(g.refs.main, head, "nothing written");
});

test("patch_text matches and writes CRLF in a CRLF file; LF files unchanged behaviour", async () => {
  const X = await import("../extra-tools.mjs");
  // #118 added kind + at (place report) to every edit report; these checks look at the original keys only
  const core = (es) => es.map(({ edit, replaced, line_endings }) => ({ edit, replaced, ...(line_endings ? { line_endings } : {}) }));
  const g = fakeGitHub({ files: { "c.txt": "alpha\r\nbeta\r\ngamma\r\n", "l.txt": "alpha\nbeta\n" } });
  const x = X.makeExtraTools({ gh: g.gh, sleep: async () => {} });
  const r = await x.patch_text({ ...base, path: "c.txt", edits: [{ old: "alpha\nbeta", new: "alpha\nBETA\nmid" }, { old: "gamma", new: "GAMMA" }] });
  assert.equal(g.fileAt("c.txt").toString(), "alpha\r\nBETA\r\nmid\r\nGAMMA\r\n");
  assert.deepEqual(core(r.edits), [{ edit: 1, replaced: 1, line_endings: "crlf" }, { edit: 2, replaced: 1 }]);
  const r1 = await x.patch_text({ ...base, path: "c.txt", edits: [{ old: "GAMMA", new: "g1\ng2" }] });
  assert.deepEqual(core(r1.edits), [{ edit: 1, replaced: 1, line_endings: "crlf" }], "converting only new is reported too");
  assert.equal(g.fileAt("c.txt").toString(), "alpha\r\nBETA\r\nmid\r\ng1\r\ng2\r\n", "new text with breaks gets CRLF too");
  await x.patch_text({ ...base, path: "l.txt", edits: [{ old: "alpha\nbeta", new: "A\nB" }] });
  assert.equal(g.fileAt("l.txt").toString(), "A\nB\n");
  await assert.rejects(x.patch_text({ ...base, path: "l.txt", edits: [{ old: "A\r\nB", new: "x" }] }), /found 0 time/, "an LF file is never converted");
  const r2 = await x.patch_text({ ...base, path: "c.txt", edits: [{ old: "\r\n", new: "\n", count: 0 }] });
  assert.equal(g.fileAt("c.txt").toString(), "alpha\nBETA\nmid\ng1\ng2\n", "explicit CRLF -> LF still works");
  assert.deepEqual(core(r2.edits), [{ edit: 1, replaced: 5 }]);
  const g2 = fakeGitHub({ files: { "w.txt": "a\r\nb\r\n" } });
  await X.makeExtraTools({ gh: g2.gh, sleep: async () => {} }).patch_text({ ...base, path: "w.txt", edits: [{ old: "a\nb", new: "A\r\nB" }] });
  assert.equal(g2.fileAt("w.txt").toString(), "A\r\nB\r\n", "old with \\n still matches when only new spells CRLF");
});

test("patch_text #118: line range + regex + insert in ONE commit; a failing edit writes nothing", async () => {
  const X = await import("../extra-tools.mjs");
  const g = fakeGitHub({ files: { "s.md": "# T\nv: 1\nold line\nend\n" } });
  const x = X.makeExtraTools({ gh: g.gh, sleep: async () => {} });
  const r = await x.patch_text({ ...base, path: "s.md", edits: [
    { lines: "3", expect: "old line", new: "new line" },
    { regex: "v: (\\d+)", new: "v: $1.1" },
    { after: "# T\n", new: "intro\n" },
  ] });
  assert.equal(g.fileAt("s.md").toString(), "# T\nintro\nv: 1.1\nnew line\nend\n");
  assert.deepEqual(r.edits.map((e) => [e.kind, Array.isArray(e.at) ? e.at[0].line : e.at.line]), [["lines", 3], ["regex", 2], ["after", 2]]);
  const before = g.fileAt("s.md").toString();
  await assert.rejects(x.patch_text({ ...base, path: "s.md", edits: [{ at_line: 1, new: "x" }, { lines: "2", expect: "stale", new: "y" }] }), /do not hold the expected text/);
  assert.equal(g.fileAt("s.md").toString(), before, "nothing written");
});

test("patch_text files[]: several files, one commit; any failure writes nothing; arguments checked up front", async () => {
  const X = await import("../extra-tools.mjs");
  const g = fakeGitHub({ files: { "a.md": "<!-- s -->\nold\n<!-- e -->\n", "b.txt": "x\nx\nx\n", "c.txt": "keep\n" } });
  const x = X.makeExtraTools({ gh: g.gh, sleep: async () => {} });
  const head0 = g.refs.main;
  const r = await x.patch_text({ ...base, files: [
    { path: "a.md", edits: [{ between: ["<!-- s -->\n", "<!-- e -->"], new: "new\n" }] },
    { path: "b.txt", edits: [{ old: "x", new: "Y", nth: -1 }, { lines: [1], new: "first" }] },
  ] });
  assert.equal(g.fileAt("a.md").toString(), "<!-- s -->\nnew\n<!-- e -->\n");
  assert.equal(g.fileAt("b.txt").toString(), "first\nx\nY\n");
  assert.equal(r.written, true);
  assert.deepEqual(r.files.map((f) => [f.path, f.edits.length]), [["a.md", 1], ["b.txt", 2]]);
  assert.equal(r.files[1].git_blob_sha, A.gitBlobSha(g.fileAt("b.txt")));
  assert.notEqual(g.refs.main, head0);
  const one = g.refs.main;
  // second file fails -> first file not written either; the error names the file
  await assert.rejects(x.patch_text({ ...base, files: [
    { path: "c.txt", edits: [{ old: "keep", new: "changed" }] },
    { path: "b.txt", edits: [{ old: "nope", new: "z" }] },
  ] }), /^Error: b\.txt: edit 1: old text found 0 time/);
  assert.equal(g.refs.main, one, "nothing written");
  assert.equal(g.fileAt("c.txt").toString(), "keep\n");
  await assert.rejects(x.patch_text({ ...base, files: [{ path: "b.txt", edits: [{ old: "x", new: "1", nth: 1 }] }, { path: "b.txt", edits: [{ old: "x", new: "2", nth: 1 }] }] }), /b\.txt given twice/);
  await assert.rejects(x.patch_text({ ...base, path: "b.txt", files: [{ path: "c.txt", edits: [{ old: "k", new: "K" }] }] }), /not both/);
  await assert.rejects(x.patch_text({ ...base, files: [{ path: "c.txt", edits: [{ old: "k", new: "K" }], branch: "x" }] }), /files\[0\]: unknown field\(s\) branch/);
  await assert.rejects(x.patch_text({ ...base, files: [{ path: "c.txt", edits: [{ old: "k", nw: "K" }] }] }), /files\[0\]: edit 1: unknown field\(s\) nw/);
  await assert.rejects(x.patch_text({ ...base, files: [{ path: ".github/workflows/w.yml", edits: [{ old: "k", new: "K" }] }] }), /refused|workflow/);
  await assert.rejects(x.patch_text({ ...base, edits: [{ old: "k", new: "K" }] }), /path is required/);
  await assert.rejects(x.patch_text({ ...base, files: [] }), /files must have 1 to 20 items/);
  const many = Array.from({ length: 5 }, (_, n) => ({ path: `f${n}.txt`, edits: Array.from({ length: 41 }, () => ({ old: "a", new: "b" })) }));
  await assert.rejects(x.patch_text({ ...base, files: many }), /205 edits in all; at most 200/);
  // dry run: per-file reports, nothing written
  const d = await x.patch_text({ ...base, dry_run: true, files: [{ path: "c.txt", edits: [{ old: "keep", new: "kept" }] }] });
  assert.deepEqual(Object.keys(d.edits), ["c.txt"]);
  assert.equal(g.fileAt("c.txt").toString(), "keep\n");
});

test("lineRange + read_file_any_size lines / numbered", async () => {
  const B = Buffer.from("one\ntwo\nthree\nfour\n");
  assert.deepEqual(A.lineRange(B, "2-3"), { from: 2, to: 3, total: 4, offset: 4, length: 10 });
  assert.deepEqual(A.lineRange(B, 4), { from: 4, to: 4, total: 4, offset: 14, length: 5 });
  assert.deepEqual(A.lineRange(B, "3-"), { from: 3, to: 4, total: 4, offset: 8, length: 11 });
  assert.deepEqual(A.lineRange(B, [2, 99]), { from: 2, to: 4, total: 4, offset: 4, length: 15 }, "end cut to the last line");
  assert.deepEqual(A.lineRange(Buffer.from("a\nb"), "2"), { from: 2, to: 2, total: 2, offset: 2, length: 1 }, "last line without a break");
  assert.throws(() => A.lineRange(B, "5"), /lines start at 5 but the file has 4 line\(s\)/);
  assert.throws(() => A.lineRange(B, "3-2"), /^Error: lines 3-2 is backwards \(the first line comes after the last; did you mean 2-3\?\)$/);
  assert.throws(() => A.lineRange(B, "0"), /^Error: lines start at 1 \(got 0\)$/);
  assert.throws(() => A.lineRange(B, "x"), /lines must be/);
  const g = fakeGitHub({ files: { "f.txt": "one\ntwo\nthree\nfour\n" } });
  const t = A.makeTools({ gh: g.gh });
  const q = { owner: base.owner, repo: base.repo, path: "f.txt", ref: "main" };
  let r = await t.read_file_any_size({ ...q, lines: "2-3" });
  assert.equal(r.text, "two\nthree\n");
  assert.deepEqual(r.lines, { from: 2, to: 3, total: 4 });
  assert.deepEqual(r.slice.offset, 4);
  r = await t.read_file_any_size({ ...q, lines: "3-", numbered: true });
  assert.equal(r.text, "3\tthree\n4\tfour");
  assert.equal(r.numbered, true);
  assert.equal(r.slice.sha256, A.sha256(Buffer.from("three\nfour\n")), "sha of the raw lines, not the numbered text");
  r = await t.read_file_any_size({ ...q, lines: "2", numbered: false });
  assert.equal(r.text, "two\n");
  await assert.rejects(t.read_file_any_size({ ...q, lines: "2", offset: 0 }), /lines or offset\/length, not both/);
  await assert.rejects(t.read_file_any_size({ ...q, numbered: true }), /numbered only with lines/);
});

// #114: a 404 names what is missing - the repository, the branch/tag/commit, or the path.
test("explain404: repository, ref or path - whichever is missing", async () => {
  const stub = (repoOk, refOk) => async (method, url) => {
    if (/\/commits\//.test(url)) return { status: refOk ? 200 : 422, data: {} };
    if (/^\/repos\/[^/]+\/[^/]+$/.test(url)) return { status: repoOk ? 200 : 404, data: {} };
    throw new Error("unexpected " + url);
  };
  const e404 = Object.assign(new Error("GitHub API 404: Not Found"), { status: 404 });
  assert.match((await A.explain404(stub(false, true), "o", "r", "b", "p.txt", e404)).message, /^repository o\/r not found \(or the token cannot see it\)$/);
  assert.match((await A.explain404(stub(true, false), "o", "r", "nope", "p.txt", e404)).message, /^branch, tag or commit "nope" not found in o\/r$/);
  assert.match((await A.explain404(stub(true, true), "o", "r", "b", "p.txt", e404)).message, /^p\.txt not found at b in o\/r$/);
  assert.match((await A.explain404(stub(true, true), "o", "r", undefined, "p.txt", e404)).message, /^p\.txt not found at the default branch in o\/r$/);
  assert.equal(await A.explain404(stub(true, true), "o", "r", "b", null, e404), e404, "nothing more to say: original error");
  const e500 = Object.assign(new Error("boom"), { status: 500 });
  assert.equal(await A.explain404(stub(false, false), "o", "r", "b", "p", e500), e500, "only 404s are explained");
  const urls = [];
  const rec = async (m, url) => { urls.push(url); return /\/commits\//.test(url) ? { status: 200, data: {} } : { status: 200, data: {} }; };
  await A.explain404(rec, "o", "r", "probe/daily-1205", "p.txt", e404);
  assert.ok(urls.includes("/repos/o/r/commits/probe/daily-1205"), "a branch with / is asked as-is (GitHub refuses %2F)");
  const broken = async () => { throw new Error("network"); };
  assert.equal(await A.explain404(broken, "o", "r", "b", "p", e404), e404, "a failing lookup keeps the original error");
});

test("read_file_any_size and list_files name the missing ref / path", async () => {
  const gh = async (method, url, _b, opts = {}) => {
    if (/\/commits\/main$/.test(url)) return { status: 200, data: {} };
    if (/\/commits\//.test(url)) return { status: 422, data: {} };
    if (/^\/repos\/[^/]+\/[^/]+$/.test(url)) return { status: 200, data: { default_branch: "main" } };
    if (/\/contents(\/|\?)/.test(url) && (opts.allow || []).includes(404)) return { status: 404, data: null };
    const e = new Error("GitHub API 404: Not Found"); e.status = 404; throw e;
  };
  const t = A.makeTools({ gh });
  await assert.rejects(t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "d/missing.txt", ref: "main" }), /^Error: d\/missing\.txt not found at main in /);
  await assert.rejects(t.read_file_any_size({ owner: base.owner, repo: base.repo, path: "d/missing.txt", ref: "mian" }), /branch, tag or commit "mian" not found/);
  const L = await import("../list-files.mjs");
  await assert.rejects(L.makeListFiles({ gh })({ owner: base.owner, repo: base.repo, ref: "mian" }), /branch, tag or commit "mian" not found/);
});

test("hosted bridge: a modern client's per-request protocol _meta is not forwarded (header/body version clash)", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); sent.push(body);
    if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), { headers: { "content-type": "application/json" } });
    if (!body.id) return new Response(null, { status: 202 });
    const v = body.params && body.params._meta && body.params._meta["io.modelcontextprotocol/protocolVersion"];
    if (v && v !== init.headers["mcp-protocol-version"]) return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32001, message: `MCP-Protocol-Version header "${init.headers["mcp-protocol-version"]}" does not match request io.modelcontextprotocol/protocolVersion "${v}"` } }), { status: 400, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: 1 } }), { headers: { "content-type": "application/json" } });
  };
  const r = A.makeRemote({ token: "t", url: "https://hosted/mcp/", fetchImpl });
  const msg = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_job_logs", arguments: { job_id: 1 },
    _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, progressToken: "p1" } } };
  const out = await r.call(msg);
  assert.equal(out.result && out.result.ok, 1, JSON.stringify(out));
  const call = sent.find((b) => b.method === "tools/call");
  assert.deepEqual(call.params._meta, { progressToken: "p1" });
  assert.equal(msg.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28", "caller's message untouched");
  assert.deepEqual(A.stripProtocolMeta({ params: { _meta: { "io.modelcontextprotocol/protocolVersion": "x" } } }), { params: {} });
  const plain = { params: { name: "a" } };
  assert.equal(A.stripProtocolMeta(plain), plain);
});
