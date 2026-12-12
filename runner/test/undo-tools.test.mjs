// runner/undo-tools.mjs (#83 item 31): undo_commit against an in-memory git repository behind a fake GitHub API.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { makeUndoTools, planUndo, UNDO_TOOLS, UNDO_LIMITS } from "../undo-tools.mjs";
import { effectOf, DRY_RUN_TOOLS } from "../../worker/src/profiles.js";
import { makeLabeler } from "../ifc.mjs";

process.env.ALLOWED_OWNERS = "me";
const blobSha = (b) => crypto.createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
const h = (s) => crypto.createHash("sha1").update(s).digest("hex");

// In-memory repo: trees are Map(path -> {sha, mode, type:"blob"}) of files only; folders are derived when listed.
function fakeRepo() {
  const R = { blobs: new Map(), trees: new Map(), commits: new Map(), refs: { main: null }, writes: [], truncate: false, n: 0 };
  const putTree = (m) => { const sha = h(JSON.stringify([...m].sort())); R.trees.set(sha, new Map(m)); return sha; };
  R.commit = (parent, changes, message = "msg", ref = "main") => {
    const m = new Map(parent ? R.trees.get(R.commits.get(parent).tree) : []);
    for (const [p, v] of Object.entries(changes)) {
      if (v === null) { m.delete(p); continue; }
      const o = typeof v === "string" ? { text: v } : v;
      const b = Buffer.from(o.text); R.blobs.set(blobSha(b), b);
      m.set(p, { sha: blobSha(b), mode: o.mode || "100644", type: o.type || "blob" });
    }
    const sha = h(`c${++R.n}`);
    R.commits.set(sha, { tree: putTree(m), parents: parent ? [parent] : [], message });
    if (ref) R.refs[ref] = sha;
    return sha;
  };
  R.merge = (a, b) => { const sha = h(`m${++R.n}`); R.commits.set(sha, { tree: R.commits.get(a).tree, parents: [a, b], message: "merge" }); R.refs.main = sha; return sha; };
  R.files = (ref = "main") => Object.fromEntries([...R.trees.get(R.commits.get(R.refs[ref] || ref).tree)].map(([p, e]) => [p, R.blobs.get(e.sha).toString()]));
  const ancestors = (s) => { const out = new Set(); const q = [s]; while (q.length) { const x = q.pop(); if (!x || out.has(x)) continue; out.add(x); q.push(...R.commits.get(x).parents); } return out; };
  const fullTree = (m) => {
    const dirs = new Set();
    for (const p of m.keys()) { const parts = p.split("/"); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/")); }
    return [...[...dirs].map((d) => ({ path: d, type: "tree", mode: "040000", sha: h(`dir:${d}`) })), ...[...m].map(([path, e]) => ({ path, ...e }))];
  };
  R.gh = async (method, url, body, opts = {}) => {
    if (method !== "GET") R.writes.push([method, url]);
    const u = url.replace(/^\/repos\/me\/r/, "");
    let m;
    const ok = (data, status = 200) => ({ status, data });
    const no = (status = 404) => { if (opts.allow && opts.allow.includes(status)) return { status, data: null }; const e = new Error(`GitHub API ${status}`); e.status = status; throw e; };
    if (method === "GET" && u === "") return ok({ default_branch: "main" });
    if (method === "GET" && (m = /^\/commits\/([0-9a-f]+)$/.exec(u)) && opts.accept === "application/vnd.github.sha" && opts.raw) {
      // like GitHub: resolves a short sha; unknown -> 422 (raw requests throw)
      const full = [...R.commits.keys()].filter((k) => k.startsWith(m[1]));
      if (full.length !== 1) { const e = new Error("GitHub API 422"); e.status = 422; throw e; }
      R.resolved = (R.resolved || 0) + 1;
      return Buffer.from(full[0]);
    }
    if (method === "GET" && (m = /^\/git\/commits\/([0-9a-f]+)$/.exec(u))) {
      // like GitHub: the git database API takes FULL shas only
      const full = m[1].length === 40 && R.commits.has(m[1]) ? m[1] : null;
      if (!full) return no(m[1].length === 40 ? 404 : 422);
      const c = R.commits.get(full);
      return ok({ sha: full, tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })), message: c.message });
    }
    if (method === "GET" && (m = /^\/compare\/([0-9a-f]+)\.\.\.([^?]+)\?/.exec(u))) {
      const head = R.refs[decodeURIComponent(m[2])];
      if (!head) return no(404);
      return ok({ status: m[1] === head ? "identical" : ancestors(head).has(m[1]) ? "ahead" : "diverged" });
    }
    if (method === "GET" && (m = /^\/git\/trees\/([0-9a-f]+)\?recursive=1$/.exec(u))) return ok({ tree: fullTree(R.trees.get(m[1])), truncated: R.truncate });
    if (method === "GET" && (m = /^\/git\/blobs\/([0-9a-f]+)$/.exec(u))) return R.blobs.get(m[1]);
    if (method === "GET" && (m = /^\/git\/ref\/heads\/(.+)$/.exec(u))) return ok({ object: { sha: R.refs[m[1]] } });
    if (method === "GET" && (m = /^\/contents\/?([^?]*)\?ref=(.+)$/.exec(u))) {
      const p = m[1].split("/").map(decodeURIComponent).join("/");
      const tm = R.trees.get(R.commits.get(R.refs[m[2]] || m[2]).tree);
      if (tm.has(p)) { const b = R.blobs.get(tm.get(p).sha); return ok({ type: "file", sha: tm.get(p).sha, size: b.length, encoding: "base64", content: b.toString("base64") }); }
      const pre = p ? p + "/" : "";
      const kids = [...new Set([...tm.keys()].filter((k) => k.startsWith(pre)).map((k) => k.slice(pre.length).split("/")[0]))];
      if (kids.length) return ok(kids.map((name) => ({ name, type: tm.has(pre + name) ? "file" : "dir" })));
      return no(404);
    }
    if (method === "POST" && /^\/git\/blobs$/.test(u)) { const b = Buffer.from(body.content, "base64"); R.blobs.set(blobSha(b), b); return ok({ sha: blobSha(b) }, 201); }
    if (method === "POST" && /^\/git\/trees$/.test(u)) {
      const t = new Map(R.trees.get(body.base_tree));
      for (const e of body.tree) { if (e.sha === null) t.delete(e.path); else t.set(e.path, { sha: e.sha, mode: e.mode, type: "blob" }); }
      return ok({ sha: putTree(t) }, 201);
    }
    if (method === "POST" && /^\/git\/commits$/.test(u)) { const sha = h(`c${++R.n}`); R.commits.set(sha, { tree: body.tree, parents: body.parents, message: body.message }); return ok({ sha }, 201); }
    if (method === "PATCH" && (m = /^\/git\/refs\/heads\/(.+)$/.exec(u))) {
      if (R.commits.get(body.sha).parents[0] !== R.refs[m[1]]) return ok({ message: "not a fast forward" }, 422);
      R.refs[m[1]] = body.sha; return ok({});
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  return R;
}
const setup = () => {
  const R = fakeRepo();
  R.c0 = R.commit(null, { "a.txt": "a0\n", "c.txt": "c0\n", "d.txt": "d0\n", "bin/run.sh": { text: "#!/bin/sh\n", mode: "100755" } }, "init");
  R.c1 = R.commit(R.c0, { "a.txt": "a1\n", "b/new.txt": "new\n", "c.txt": null }, "change a, add b, drop c\n\nbody");
  R.c2 = R.commit(R.c1, { "d.txt": "d2\n" }, "unrelated");
  return { R, undo: makeUndoTools({ gh: R.gh }) };
};
const U = (undo, args) => undo.tools.undo_commit({ owner: "me", repo: "r", ...args });

test("schema and permissions: write; dry_run:true is a read; IFC metadata / content", async () => {
  assert.equal(UNDO_TOOLS[0].name, "undo_commit");
  assert.equal(UNDO_TOOLS[0].inputSchema.additionalProperties, false);
  assert.ok(DRY_RUN_TOOLS.has("undo_commit"));
  assert.equal(effectOf("undo_commit", {}), "write");
  assert.equal(effectOf("undo_commit", { dry_run: true }), "read");
  const l = makeLabeler({ gh: async () => ({ data: { private: true } }), env: {} });
  assert.deepEqual(await l.labelFor("undo_commit", { owner: "o", repo: "p" }, {}), { integrity: "trusted", confidentiality: "private" });
  const l2 = makeLabeler({ gh: async () => ({ data: { private: false } }), env: {} });
  assert.deepEqual(await l2.labelFor("undo_commit", { owner: "o", repo: "p", dry_run: true }, {}), { integrity: "untrusted", confidentiality: "public" });
});

test("undo: restores modified, deletes added, brings back deleted; later work kept; one commit on top", async () => {
  const { R, undo } = setup();
  const r = await U(undo, { commit: R.c1.slice(0, 7).toUpperCase() });
  assert.equal(R.resolved, 1, "short sha resolved through /commits/{ref} (git/commits takes full shas only)");
  assert.equal(r.written, true); assert.equal(r.undo_of, R.c1); assert.equal(r.branch, "main"); assert.equal(r.parent, R.c2);
  assert.deepEqual(r.undone, [{ path: "a.txt", action: "restored" }, { path: "b/new.txt", action: "deleted" }, { path: "c.txt", action: "restored" }]);
  assert.deepEqual(r.skipped, []); assert.deepEqual(r.already_undone, []);
  assert.equal(R.refs.main, r.commit);
  assert.deepEqual(R.files(), { "a.txt": "a0\n", "c.txt": "c0\n", "d.txt": "d2\n", "bin/run.sh": "#!/bin/sh\n" });
  assert.match(R.commits.get(r.commit).message, new RegExp(`^Undo ${R.c1.slice(0, 7)}: change a, add b, drop c\\n\\nPuts back the files ${R.c1}`));
  assert.deepEqual(undo.stats(), { calls: 1, undone_commits: 1, files_restored: 3, files_skipped: 0 });
  // again: everything is already back -> nothing written
  const before = R.writes.length;
  const again = await U(undo, { commit: R.c1 });
  assert.equal(again.written, false); assert.match(again.note, /already back/);
  assert.deepEqual(again.already_undone, ["a.txt", "b/new.txt", "c.txt"]);
  assert.equal(R.writes.length, before);
});

test("files changed since are skipped and reported, the rest undone; all changed -> nothing written", async () => {
  const { R, undo } = setup();
  R.commit(R.refs.main, { "a.txt": "a3\n" }, "someone edits a");
  const r = await U(undo, { commit: R.c1, message: "my undo" });
  assert.deepEqual(r.skipped, [{ path: "a.txt", reason: "changed since the commit", now: blobSha(Buffer.from("a3\n")) }]);
  assert.deepEqual(r.undone.map((u) => u.path), ["b/new.txt", "c.txt"]);
  assert.match(r.note, /NOT undone/);
  assert.equal(R.files()["a.txt"], "a3\n");
  assert.equal(R.commits.get(r.commit).message, "my undo");
  // undo again: 2 already back + 1 changed since -> the note says both (found live on 0.35.1)
  const again = await U(undo, { commit: R.c1 });
  assert.equal(again.written, false); assert.deepEqual(again.already_undone, ["b/new.txt", "c.txt"]);
  assert.match(again.note, /^nothing left to undo: 2 file\(s\) already back as before the commit; the other 1 changed again since/);
  const { R: R2, undo: u2 } = setup();
  R2.commit(R2.refs.main, { "a.txt": "x\n", "b/new.txt": "y\n", "c.txt": "z\n" }, "all changed");
  const before = R2.writes.length;
  const n = await U(u2, { commit: R2.c1 });
  assert.equal(n.written, false); assert.match(n.note, /^nothing can be undone: every changed file was changed again since/); assert.equal(n.skipped.length, 3);
  assert.equal(R2.writes.length, before);
  assert.equal(u2.stats().files_skipped, 3);
});

test("paths limits the undo; paths not in the commit are reported", async () => {
  const { R, undo } = setup();
  const r = await U(undo, { commit: R.c1, paths: ["c.txt", "d.txt"] });
  assert.deepEqual(r.undone, [{ path: "c.txt", action: "restored" }]);
  assert.deepEqual(r.not_in_commit, ["d.txt"]);
  assert.equal(R.files()["a.txt"], "a1\n");
});

test("dry_run shows the diff and writes nothing; plan applies it; stale plan refused", async () => {
  const { R, undo } = setup();
  const before = R.writes.length;
  const d = await U(undo, { commit: R.c1, dry_run: true });
  assert.equal(d.dry_run, true); assert.equal(d.written, false); assert.equal(R.writes.length, before);
  assert.deepEqual(d.summary, { create: 1, modify: 1, delete: 1, unchanged: 0, not_found: 0 });
  assert.equal(d.files.find((f) => f.path === "a.txt").diff, "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-a1\n+a0\n");
  assert.deepEqual(d.undone.map((u) => u.action), ["restored", "deleted", "restored"]);
  const w = await U(undo, { commit: R.c1, plan: d.plan });
  assert.equal(w.written, true);
  const { R: R2, undo: u2 } = setup();
  const d2 = await U(u2, { commit: R2.c1, dry_run: true });
  R2.commit(R2.refs.main, { "e.txt": "e\n" }, "moves main");
  await assert.rejects(U(u2, { commit: R2.c1, plan: d2.plan }), /stale plan/);
});

test("executable files, symlinks and workflow files are skipped with a reason", async () => {
  const R = fakeRepo();
  const c0 = R.commit(null, { "x.txt": "0" }, "init");
  const c1 = R.commit(c0, { "bin/run.sh": { text: "echo\n", mode: "100755" }, "link": { text: "x.txt", mode: "120000" }, ".github/workflows/ci.yml": "on: push\n", "x.txt": "1" }, "mixed");
  const undo = makeUndoTools({ gh: R.gh });
  const r = await U(undo, { commit: c1 });
  assert.deepEqual(r.undone, [{ path: "x.txt", action: "restored" }]);
  const reasons = Object.fromEntries(r.skipped.map((s) => [s.path, s.reason]));
  assert.match(reasons["bin/run.sh"], /executable file, symlink or submodule/);
  assert.match(reasons.link, /executable file, symlink or submodule/);
  assert.match(reasons[".github/workflows/ci.yml"], /workflow|\.github/i);
  assert.equal(R.files()[".github/workflows/ci.yml"], "on: push\n");
  // a commit that only made a file executable (same content) is seen as a change, and skipped
  const c2 = R.commit(R.refs.main, { "x.txt": { text: "0", mode: "100755" } }, "chmod +x");
  const m = await U(undo, { commit: c2 });
  assert.equal(m.written, false);
  assert.deepEqual(m.skipped.map((s) => s.path), ["x.txt"]);
});

test("paths: at most 300", async () => {
  const { R, undo } = setup();
  await assert.rejects(U(undo, { commit: R.c1, paths: Array.from({ length: 301 }, (_, i) => `f${i}`) }), /paths must list 1-300/);
  const ok = await U(undo, { commit: R.c1, paths: Array.from({ length: 300 }, (_, i) => (i ? `f${i}` : "a.txt")) });
  assert.equal(ok.undone.length, 1);
});

test("refusals: bad sha, unknown commit, root commit, merge commit, not on branch, unknown branch, truncated tree", async () => {
  const { R, undo } = setup();
  await assert.rejects(U(undo, { commit: "xyz" }), /commit must be a commit sha/);
  await assert.rejects(U(undo, { commit: "abcdef0" }), /commit abcdef0 not found/);
  await assert.rejects(U(undo, { commit: "a".repeat(40) }), /not found/);
  await assert.rejects(U(undo, { commit: R.c0 }), /first commit of the repository/);
  await assert.rejects(U(undo, { commit: R.c1, paths: [] }), /paths must list/);
  await assert.rejects(U(undo, { commit: R.c1, message: " " }), /message must be/);
  await assert.rejects(U(undo, { commit: R.c1, dry_run: true, plan: `p1.${"1".repeat(40)}.${"2".repeat(24)}` }), /not both/);
  const side = R.commit(R.c0, { "s.txt": "side\n" }, "side", "other");
  await assert.rejects(U(undo, { commit: side }), /is not on branch main/);
  await assert.rejects(U(undo, { commit: R.c1, branch: "nope" }), /branch nope not found/);
  const m = R.merge(R.c2, side);
  await assert.rejects(U(undo, { commit: m }), /merge commit/);
  const { R: R2, undo: u2 } = setup();
  R2.truncate = true;
  await assert.rejects(U(u2, { commit: R2.c1 }), /too large/);
  assert.equal(R.writes.length, 0);
});

test("planUndo: a folder now at a changed path is a conflict; submodule at head is skipped", () => {
  const e = (sha, mode = "100644", type = "blob") => ({ sha, mode, type });
  const parent = new Map([["p", e("1")]]);
  const target = new Map([["p", e("2")]]);
  assert.deepEqual(planUndo({ parent, target, head: new Map([["p", e("t", "040000", "tree")]]) }).skipped, [{ path: "p", reason: "a folder is at this path now", now: "t" }]);
  assert.match(planUndo({ parent, target, head: new Map([["p", e("s", "160000", "commit")]]) }).skipped[0].reason, /submodule/);
  assert.deepEqual(planUndo({ parent, target, head: new Map([["p", e("2")]]) }).restore, [{ path: "p", from: e("1") }]);
  assert.deepEqual(planUndo({ parent, target, head: new Map([["p", e("2", "100755")]]) }).restore, [], "mode changed since -> not the commit's state");
});

test("bug hunt 2026-12-13: the 100 MB limit is checked (sizes from the tree, else while reading); nothing written", async () => {
  const R = fakeRepo();
  const c1 = R.commit(null, { "a.txt": "a".repeat(40), "b.txt": "b".repeat(40), "keep.txt": "k" });
  const c2 = R.commit(c1, { "a.txt": null, "b.txt": null });
  const { tools } = makeUndoTools({ gh: R.gh });
  const old = UNDO_LIMITS.maxBytes;
  try {
    UNDO_LIMITS.maxBytes = 60; // two 40-byte files = 80
    const before = R.writes.length;
    await assert.rejects(tools.undo_commit({ owner: "me", repo: "r", commit: c2 }), /would put back 80 bytes or more \(limit 60\).*nothing written/);
    assert.equal(R.writes.length, before, "nothing written");
    const r = await tools.undo_commit({ owner: "me", repo: "r", commit: c2, paths: ["a.txt"] });
    assert.equal(r.written, true, "a part under the limit still works");
    assert.deepEqual(r.undone, [{ path: "a.txt", action: "restored" }]);
    UNDO_LIMITS.maxBytes = old;
  } finally { UNDO_LIMITS.maxBytes = old; }
});

test("bug hunt 2026-12-13: tree sizes refuse a too-big undo before any file is read", async () => {
  const sized = new Map([["big.bin", { sha: "1".repeat(40), mode: "100644", type: "blob", size: UNDO_LIMITS.maxBytes + 1 }]]);
  const P = "a".repeat(40), C = "c".repeat(40); // parent added big.bin, C deleted it
  let blobReads = 0;
  const gh = async (method, url, body, opts = {}) => {
    const u = url.replace(/^\/repos\/me\/r/, "");
    if (u === "") return { status: 200, data: { default_branch: "main" } };
    if (u === `/git/commits/${C}`) return { status: 200, data: { sha: C, tree: { sha: "tc" }, parents: [{ sha: P }], message: "del" } };
    if (u === `/git/commits/${P}`) return { status: 200, data: { sha: P, tree: { sha: "tp" }, parents: [], message: "add" } };
    if (u.startsWith("/compare/")) return { status: 200, data: { status: "identical" } };
    if (u.startsWith("/git/ref/heads/main")) return { status: 200, data: { object: { sha: C } } };
    if (u.startsWith("/git/trees/tp")) return { status: 200, data: { tree: [...sized].map(([path, e]) => ({ path, ...e })) } };
    if (u.startsWith("/git/trees/tc")) return { status: 200, data: { tree: [] } };
    if (u.includes("/git/blobs/")) { blobReads++; return { status: 200, data: { content: "", encoding: "base64" } }; }
    return { status: 200, data: {} };
  };
  const { tools } = makeUndoTools({ gh });
  await assert.rejects(tools.undo_commit({ owner: "me", repo: "r", commit: C }), /would put back \d+ bytes or more/);
  assert.equal(blobReads, 0, "refused from the sizes alone");
});
