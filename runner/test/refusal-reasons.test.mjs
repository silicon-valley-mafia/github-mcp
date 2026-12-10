// Bug hunt 2026-12-10 (live): append_text to "t/zz/" said only `refused path "t/zz/"`, and update_ref "tags/" said
// "bad branch name". The refusals now say why; the prefixes ("refused path", "bad branch name") are unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { checkWritePath } from "../aggregator.mjs";
import { makeExtraTools, refWhy } from "../extra-tools.mjs";
import { makeFileTools } from "../file-tools.mjs";

process.env.ALLOWED_OWNERS = "me";

test("checkWritePath names the reason", () => {
  assert.throws(() => checkWritePath("t/zz/"), /^Error: refused path "t\/zz\/" \(a file path can't end with \/\)$/);
  assert.throws(() => checkWritePath("a//b.txt"), /refused path "a\/\/b\.txt" \(empty folder name \(\/\/\)\)/);
  assert.throws(() => checkWritePath("a/../b"), /refused path .*"\." and "\.\." are not allowed/);
  assert.throws(() => checkWritePath("/etc/x"), /refused path "\/etc\/x" \(must be relative: no leading \/\)/);
  assert.throws(() => checkWritePath("a\\b"), /refused path .*use \/ between folders, not a backslash/);
  assert.throws(() => checkWritePath(""), /^Error: bad path: give a file path/);
  assert.throws(() => checkWritePath("x".repeat(1001)), /^Error: bad path: 1001 characters, at most 1000$/);
  assert.throws(() => checkWritePath(".git/config"), /\.git is off limits/);
  checkWritePath("docs/ok.md"); // fine
});

test("refWhy names the broken git rule", () => {
  assert.equal(refWhy("a b"), "no spaces");
  assert.equal(refWhy("a:b"), "none of ~ ^ : ? * [ or backslash");
  assert.equal(refWhy("a..b"), "no \"..\"");
  assert.equal(refWhy("a@{b"), "no \"@{\"");
  assert.equal(refWhy("a/"), "no leading, trailing or double /");
  assert.equal(refWhy("x.lock"), "can't end with \".lock\"");
  assert.equal(refWhy("-x"), "can't start with \"-\"");
});

test("update_ref says tag for a tag, and why; no GitHub call", async () => {
  const calls = [];
  const t = makeExtraTools({ gh: async (m, u) => { calls.push(`${m} ${u}`); return { status: 200, data: {} }; } });
  const sha = "a".repeat(40);
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "tags/", sha }), /^Error: bad tag name: it is empty$/);
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "tags/v 1", sha }), /^Error: bad tag name "v 1": no spaces$/);
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "heads/x..y", sha }), /^Error: bad branch name "x\.\.y": no "\.\."$/);
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "feature~1", sha }), /^Error: bad branch name "feature~1": none of/);
  assert.deepEqual(calls, []);
});

test("copy_path branch refusal says why", async () => {
  const t = makeFileTools({ gh: async () => { throw new Error("no call expected"); } });
  await assert.rejects(t.copy_path({ owner: "me", repo: "r", branch: "bad branch", message: "m", items: [{ from: "a", to: "b" }] }),
    /^Error: bad branch name "bad branch": no spaces$/);
});
