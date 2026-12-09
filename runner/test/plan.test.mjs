// runner/plan.mjs (#83 item 30): dry_run + plan tokens for commit_files / patch_text / append_text.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { diffOps, unifiedDiff, makePlan, parsePlan, planArgs, planDigest, planMismatch, previewChanges, DIFF_LIMITS, PLAN_RE } from "../plan.mjs";
import { makeTools, commitChanges } from "../aggregator.mjs";
import { makeExtraTools } from "../extra-tools.mjs";
import { makeLabeler } from "../ifc.mjs";
import { effectOf, toolVisible, checkCall, DRY_RUN_TOOLS } from "../../worker/src/profiles.js";

process.env.ALLOWED_OWNERS = "me";
const blobSha = (b) => crypto.createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
const H1 = "1".repeat(40), H2 = "2".repeat(40);

// A fake GitHub with one branch "main": files map, head moves on every commit; records every write call.
function fakeGh(files = {}) {
  const st = { head: H1, files: { ...files }, writes: [], n: 0, moveOnRead: null, parents: {} };
  const enc = (p) => p.split("/").map(decodeURIComponent).join("/");
  const gh = async (method, url, body, opts = {}) => {
    if (method !== "GET") st.writes.push([method, url]);
    let m;
    if (method === "GET" && /\/git\/ref\/heads\/main$/.test(url)) {
      const h = st.head;
      if (st.moveOnRead) { st.head = st.moveOnRead; st.moveOnRead = null; }
      return { status: 200, data: { object: { sha: h } } };
    }
    if (method === "GET" && (m = /\/git\/commits\/([0-9a-f]+)$/.exec(url))) return { status: 200, data: { tree: { sha: "t" + m[1].slice(0, 5) } } };
    if (method === "GET" && (m = /\/contents\/([^?]*)\?ref=/.exec(url))) {
      const p = enc(m[1]);
      if (opts.raw) { if (!(p in st.files)) { const e = new Error("404"); e.status = 404; throw e; } return Buffer.from(st.files[p]); }
      if (p in st.files) { const b = Buffer.from(st.files[p]); return { status: 200, data: { type: "file", sha: blobSha(b), size: b.length, encoding: "base64", content: b.toString("base64") } }; }
      if (Object.keys(st.files).some((f) => f.startsWith(p + "/"))) return { status: 200, data: [{ name: "x", type: "file" }] };
      return { status: 404, data: null };
    }
    if (method === "GET" && (m = /\/contents\/?([^?]*)\?ref=/.exec(url))) return { status: 200, data: [] };
    if (method === "POST" && /\/git\/blobs$/.test(url)) return { status: 201, data: { sha: blobSha(Buffer.from(body.content, "base64")) } };
    if (method === "POST" && /\/git\/trees$/.test(url)) { st.pendingTree = body.tree; return { status: 201, data: { sha: "tree" } }; }
    if (method === "POST" && /\/git\/commits$/.test(url)) {
      const sha = (++st.n).toString(16).padStart(40, "c");
      st.parents[sha] = body.parents[0];
      return { status: 201, data: { sha } };
    }
    if (method === "PATCH" && /\/git\/refs\/heads\/main$/.test(url)) {
      if (st.parents[body.sha] !== st.head) return { status: 422, data: { message: "Update is not a fast forward" } };
      st.head = body.sha;
      for (const e of st.pendingTree) if (e.sha === null) delete st.files[e.path];
      return { status: 200, data: {} };
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  return { gh, st };
}

test("plan tokens: format, digest over message + exact changes (order-free), parse", () => {
  const f1 = [{ path: "b", bytes: Buffer.from("x") }, { path: "a", delete: true }];
  const f2 = [{ path: "a", delete: true }, { path: "b", bytes: Buffer.from("x") }];
  const p = makePlan(H1, "msg", f1);
  assert.match(p, PLAN_RE);
  assert.equal(p, makePlan(H1, "msg", f2));
  assert.notEqual(planDigest("msg", f1), planDigest("other", f1));
  assert.notEqual(planDigest("msg", f1), planDigest("msg", [{ path: "b", bytes: Buffer.from("y") }, { path: "a", delete: true }]));
  assert.notEqual(planDigest("msg", f1), planDigest("msg", [{ path: "b", bytes: Buffer.from("x") }]));
  assert.match(p, /^p2\.[0-9a-f]{40}\.[0-9a-f]{24}\.[0-9a-f]{8}\.[0-9a-f]{8}$/);
  const [, , dg, mh, sh] = p.split(".");
  assert.deepEqual(parsePlan(` ${p} `), { head: H1, digest: dg, msg: mh, set: sh });
  // p1 tokens (made before 2026-12-10) are still accepted; mixed shapes are not
  assert.deepEqual(parsePlan(`p1.${H1}.${dg}`), { head: H1, digest: dg });
  assert.throws(() => parsePlan(`p1.${H1}.${dg}.${mh}.${sh}`), /plan must be the token/);
  assert.throws(() => parsePlan(`p2.${H1}.${dg}`), /plan must be the token/);
  assert.throws(() => parsePlan("p1.abc.def"), /plan must be the token/);
  assert.throws(() => parsePlan(null), /plan must be the token/);
});

test("planMismatch names what differs (p2), stays generic for p1 tokens", () => {
  const f = [{ path: "a.txt", bytes: Buffer.from("one") }, { path: "old.txt", delete: true }];
  const planned = parsePlan(makePlan(H1, "msg", f));
  assert.equal(planMismatch(planned, "msg", [...f].reverse()), null, "same changes, any order");
  assert.match(planMismatch(planned, "other", f), /differ from the plan: the commit message is not the one in the dry run; nothing written - run dry_run again$/);
  assert.match(planMismatch(planned, "msg", [{ path: "a.txt", bytes: Buffer.from("two") }, { path: "old.txt", delete: true }]),
    /the new content of at least one file is not the one in the dry run/);
  const m = planMismatch(planned, "msg", [{ path: "a.txt", bytes: Buffer.from("one") }, { path: "b.txt", bytes: Buffer.from("x") }]);
  assert.match(m, /the files written or deleted are not the ones in the dry run \(this call: a\.txt, b\.txt\)/);
  assert.doesNotMatch(m, /commit message/);
  const both = planMismatch(planned, "other", [{ path: "z", bytes: Buffer.from("") }]);
  assert.match(both, /commit message is not.*; the files written or deleted are not/);
  const many = Array.from({ length: 13 }, (_, i) => ({ path: `f${String(i).padStart(2, "0")}`, bytes: Buffer.from("") }));
  assert.match(planMismatch(planned, "msg", many), /f09, \+3 more\)/);
  const old = { head: H1, digest: planned.digest };
  assert.match(planMismatch(old, "other", f), /differ from the plan \(other arguments, message or upload content\)/);
});

test("planArgs: types and the one-of rule", () => {
  assert.deepEqual(planArgs({}), { dryRun: false, plan: null });
  assert.deepEqual(planArgs({ dry_run: true }), { dryRun: true, plan: null });
  assert.deepEqual(planArgs({ dry_run: false }), { dryRun: false, plan: null });
  assert.throws(() => planArgs({ dry_run: "yes" }), /dry_run must be true or false/);
  assert.throws(() => planArgs({ plan: 5 }), /plan must be a string/);
  assert.throws(() => planArgs({ plan: "nope" }), /plan must be the token/);
  assert.throws(() => planArgs({ dry_run: true, plan: makePlan(H1, "m", []) }), /not both/);
});

test("diff: LCS keeps common lines, hunks with context and correct ranges", () => {
  assert.deepEqual(diffOps(["a", "b", "c"], ["a", "x", "c"]), [[" ", "a"], ["-", "b"], ["+", "x"], [" ", "c"]]);
  assert.deepEqual(diffOps(["a", "b", "c", "d"], ["b", "c", "e"]), [["-", "a"], [" ", "b"], [" ", "c"], ["-", "d"], ["+", "e"]]);
  assert.deepEqual(diffOps(["a", "b", "c"], ["b", "x", "c"], 1), [["-", "a"], ["-", "b"], ["+", "b"], ["+", "x"], [" ", "c"]], "over the cell limit: replace the middle");
  assert.deepEqual(diffOps(["a", "b", "c"], ["b", "x", "c"]), [["-", "a"], [" ", "b"], ["+", "x"], [" ", "c"]]);
  // a big file with a one-line change stays a small diff (common prefix / suffix are trimmed before the LCS)
  const big = Array.from({ length: 5000 }, (_, i) => `row ${i}`);
  const big2 = big.slice(); big2[2500] = "CHANGED";
  assert.equal(diffOps(big, big2).filter((o) => o[0] !== " ").length, 2);
  const old = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n") + "\n";
  const neu = old.replace("l3\n", "L3\n").replace("l18\n", "");
  assert.equal(unifiedDiff(old, neu, "f.txt"),
    "--- a/f.txt\n+++ b/f.txt\n@@ -1,6 +1,6 @@\n l1\n l2\n-l3\n+L3\n l4\n l5\n l6\n@@ -15,6 +15,5 @@\n l15\n l16\n l17\n-l18\n l19\n l20\n");
  assert.equal(unifiedDiff("", "new\n", "n.md"), "--- a/n.md\n+++ b/n.md\n@@ -0,0 +1,1 @@\n+new\n");
  assert.equal(unifiedDiff("a\nb\n", "a\n", "d"), "--- a/d\n+++ b/d\n@@ -1,2 +1,1 @@\n a\n-b\n");
  assert.equal(unifiedDiff("same\n", "same\n", "s"), "");
  assert.equal(unifiedDiff("a", "a\n", "e"), "--- a/e\n+++ b/e\n@@ -1,1 +1,1 @@\n-a\n\\ No newline at end of file\n+a\n", "newline-only change is shown");
  // nearby changes merge into one hunk
  const near = unifiedDiff("1\n2\n3\n4\n5\n6\n7\n8\n9\n", "1\nX\n3\n4\n5\n6\n7\nY\n9\n", "m");
  assert.equal((near.match(/^@@/gm) || []).length, 1);
});

test("previewChanges: create / modify / delete / unchanged / not_found, diffs, binary, folder", async () => {
  const { gh, st } = fakeGh({ "a.txt": "one\ntwo\n", "keep.txt": "same", "bin.dat": "\0\x01", "dir/x.txt": "x" });
  const r = await previewChanges(gh, { owner: "me", repo: "r", branch: "main", head: H1, message: "m", files: [
    { path: "a.txt", bytes: Buffer.from("one\nTWO\n") },
    { path: "new.md", bytes: Buffer.from("hi\n") },
    { path: "keep.txt", bytes: Buffer.from("same") },
    { path: "bin.dat", bytes: Buffer.from("\0\x02") },
    { path: "a.txt.old", delete: true },
    { path: "keep.txt", delete: true },
  ] });
  assert.equal(r.dry_run, true); assert.equal(r.written, false); assert.equal(r.head, H1);
  assert.deepEqual(r.summary, { create: 1, modify: 2, delete: 1, unchanged: 1, not_found: 1 });
  const by = (p, c) => r.files.find((f) => f.path === p && f.change === c);
  assert.equal(by("a.txt", "modify").diff, "--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n");
  assert.equal(by("a.txt", "modify").blob_before, blobSha(Buffer.from("one\ntwo\n")));
  assert.equal(by("a.txt", "modify").blob_after, blobSha(Buffer.from("one\nTWO\n")));
  assert.equal(by("new.md", "create").diff, "--- a/new.md\n+++ b/new.md\n@@ -0,0 +1,1 @@\n+hi\n");
  assert.equal(by("new.md", "create").bytes_before, undefined);
  assert.equal(by("keep.txt", "unchanged").diff, undefined);
  assert.match(by("bin.dat", "modify").diff_note, /binary/);
  assert.equal(by("keep.txt", "delete").bytes_before, 4);
  assert.ok(by("a.txt.old", "not_found"));
  assert.equal(r.plan, makePlan(H1, "m", [
    { path: "a.txt", bytes: Buffer.from("one\nTWO\n") }, { path: "new.md", bytes: Buffer.from("hi\n") }, { path: "keep.txt", bytes: Buffer.from("same") },
    { path: "bin.dat", bytes: Buffer.from("\0\x02") }, { path: "a.txt.old", delete: true }, { path: "keep.txt", delete: true }]));
  assert.match(r.next, /plan/);
  assert.equal(st.writes.length, 0, "a preview never writes");
  await assert.rejects(previewChanges(gh, { owner: "me", repo: "r", branch: "main", head: H1, message: "m", files: [{ path: "dir", bytes: Buffer.from("x") }] }), /dir is a folder/);
  const none = await previewChanges(gh, { owner: "me", repo: "r", branch: "main", head: H1, message: "m", files: [{ path: "keep.txt", bytes: Buffer.from("same") }] });
  assert.match(none.next, /would change no file/);
});

test("previewChanges: size limits, per-file cap and reply budget", async () => {
  const big = "x".repeat(DIFF_LIMITS.fileBytes + 1);
  const many = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n") + "\n";
  const { gh } = fakeGh({ "big.txt": "a", "m1.txt": "", "m2.txt": "", "m3.txt": "", "m4.txt": "" });
  const r = await previewChanges(gh, { owner: "me", repo: "r", branch: "main", head: H1, message: "m", files: [
    { path: "big.txt", bytes: Buffer.from(big) },
    ...[1, 2, 3, 4].map((i) => ({ path: `m${i}.txt`, bytes: Buffer.from(many) })),
  ] });
  assert.match(r.files[0].diff_note, /over 512 KB/);
  assert.equal(r.files[1].diff.length, DIFF_LIMITS.fileChars); assert.equal(r.files[1].diff_truncated, true);
  assert.equal(r.files[3].diff.length, DIFF_LIMITS.fileChars);
  assert.match(r.files[4].diff_note, /budget/);
  // old version over 1 MB: GitHub's contents API returns no content
  const g2 = async () => ({ status: 200, data: { type: "file", sha: "f".repeat(40), size: 2000000, encoding: "none", content: "" } });
  const r2 = await previewChanges(g2, { owner: "me", repo: "r", branch: "main", head: H1, message: "m", files: [{ path: "huge", bytes: Buffer.from("x") }] });
  assert.match(r2.files[0].diff_note, /over 1 MB/); assert.equal(r2.files[0].bytes_before, 2000000);
  // content that does not hash to the reported blob sha is not trusted for a diff
  const g3 = async () => ({ status: 200, data: { type: "file", sha: "e".repeat(40), size: 3, encoding: "base64", content: Buffer.from("abc").toString("base64") } });
  const r3 = await previewChanges(g3, { owner: "me", repo: "r", branch: "main", head: H1, message: "m", files: [{ path: "f", bytes: Buffer.from("x") }] });
  assert.equal(r3.files[0].diff, undefined); assert.ok(r3.files[0].diff_note);
});

test("commit_files: dry_run writes nothing, plan writes exactly that, stale / changed plans refused", async () => {
  const { gh, st } = fakeGh({ "a.txt": "one\n" });
  const t = makeTools({ gh });
  const args = { owner: "me", repo: "r", branch: "main", message: "m", files: [{ path: "a.txt", text: "two\n" }, { path: "b.txt", text: "b\n" }] };
  const d = await t.commit_files({ ...args, dry_run: true });
  assert.equal(d.written, false); assert.deepEqual(d.summary, { create: 1, modify: 1, delete: 0, unchanged: 0, not_found: 0 });
  assert.equal(st.writes.length, 0, "dry run: no blob, tree, commit or ref write");
  assert.equal(d.plan.split(".")[1], H1);
  // different content than planned -> refused
  await assert.rejects(t.commit_files({ ...args, files: [{ path: "a.txt", text: "three\n" }], plan: d.plan }), /differ from the plan.*dry_run again/);
  await assert.rejects(t.commit_files({ ...args, message: "other", plan: d.plan }), /differ from the plan: the commit message is not the one in the dry run/);
  assert.equal(st.writes.length, 0);
  // expected_head_sha that disagrees with the plan
  await assert.rejects(t.commit_files({ ...args, plan: d.plan, expected_head_sha: H2 }), /differs from the plan's head/);
  const w = await t.commit_files({ ...args, plan: d.plan });
  assert.equal(w.written, true); assert.equal(w.parent, H1);
  // the branch moved since: the same plan is now stale
  await assert.rejects(t.commit_files({ ...args, plan: d.plan }), /stale plan: branch main moved to .* after the plan was made at 1{40}.*dry_run again/);
  await assert.rejects(t.commit_files({ ...args, dry_run: true, plan: d.plan }), /not both/);
});

test("a plan never retries onto a moved branch (ref update conflict -> refused)", async () => {
  const { gh, st } = fakeGh({ "a.txt": "one\n" });
  const t = makeTools({ gh });
  const args = { owner: "me", repo: "r", branch: "main", message: "m", files: [{ path: "a.txt", text: "two\n" }] };
  const d = await t.commit_files({ ...args, dry_run: true });
  st.moveOnRead = H2; // the branch moves right after our head read
  await assert.rejects(t.commit_files({ ...args, plan: d.plan }), /stale plan|moved/);
});

test("append_text and patch_text: dry run shows the diff; plan applies it", async () => {
  const { gh, st } = fakeGh({ "log.md": "line 1" });
  const t = makeTools({ gh });
  const x = makeExtraTools({ gh });
  const ap = { owner: "me", repo: "r", branch: "main", path: "log.md", message: "m", text: "line 2" };
  const d = await t.append_text({ ...ap, dry_run: true });
  assert.equal(d.files[0].diff, "--- a/log.md\n+++ b/log.md\n@@ -1,1 +1,2 @@\n-line 1\n\\ No newline at end of file\n+line 1\n+line 2\n\\ No newline at end of file\n");
  assert.equal(st.writes.length, 0);
  const w = await t.append_text({ ...ap, plan: d.plan });
  assert.equal(w.written, true); assert.equal(w.bytes_after, 13);
  const pt = { owner: "me", repo: "r", branch: "main", path: "log.md", message: "p", edits: [{ old: "line 2", new: "line two" }] };
  st.files["log.md"] = "line 1\nline 2";
  const pd = await x.patch_text({ ...pt, dry_run: true });
  assert.equal(pd.written, false); assert.deepEqual(pd.edits.map(({ edit, replaced }) => ({ edit, replaced })), [{ edit: 1, replaced: 1 }]);
  assert.equal(pd.files[0].diff, "--- a/log.md\n+++ b/log.md\n@@ -1,2 +1,2 @@\n line 1\n-line 2\n\\ No newline at end of file\n+line two\n\\ No newline at end of file\n");
  const before = st.writes.length;
  await assert.rejects(x.patch_text({ ...pt, edits: [{ old: "nope", new: "x" }], dry_run: true }), /found 0 time/);
  assert.equal(st.writes.length, before);
  const pw = await x.patch_text({ ...pt, plan: pd.plan });
  assert.equal(pw.written, true);
});

test("dry run checks write paths too", async () => {
  const { gh } = fakeGh({});
  await assert.rejects(commitChanges(gh, { owner: "me", repo: "r", branch: "main", message: "m", dryRun: true,
    build: async () => [{ path: ".github/workflows/x.yml", bytes: Buffer.from("x") }] }), /workflow|\.github/i);
});

test("permissions: dry_run:true is a read, else the normal class; read-only may preview but not write", () => {
  for (const t of DRY_RUN_TOOLS) {
    assert.equal(effectOf(t, { dry_run: true }), "read");
    assert.equal(effectOf(t, {}), "write");
    assert.equal(effectOf(t, { dry_run: false }), "write");
    assert.equal(effectOf(t, { dry_run: "true" }), "write");
    const ro = { tier: "read-only", enabled: true, allow_tools: [], deny_tools: [], api_rules: [], repos: [], write_branches: [] };
    assert.equal(toolVisible(ro, t), false, "tool lists unchanged: read-only does not list write tools");
    assert.equal(checkCall(ro, t, { owner: "me", repo: "r", branch: "main", dry_run: true }).ok, true, "but may run a dry run");
    assert.equal(checkCall(ro, t, { owner: "me", repo: "r", branch: "main" }).code, "tier_too_low");
  }
  assert.equal(effectOf("commit_files", { dry_run: true, files: [{ path: "a", delete: true }] }), "read");
  assert.equal(effectOf("commit_files", { files: [{ path: "a", delete: true }] }), "destructive");
});

test("IFC: dry runs are content (they show file text), real writes metadata", async () => {
  const l = makeLabeler({ gh: async () => ({ data: { private: false } }), env: {} });
  assert.deepEqual(await l.labelFor("patch_text", { owner: "o", repo: "pub", dry_run: true }, {}), { integrity: "untrusted", confidentiality: "public" });
  assert.deepEqual(await l.labelFor("patch_text", { owner: "o", repo: "pub" }, {}), { integrity: "trusted", confidentiality: "public" });
});
