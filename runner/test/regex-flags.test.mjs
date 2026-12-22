// Leading inline flags (?i) / (?s) / (?m) - the PCRE / Python habit agents bring - become JavaScript flags
// (live 2026-12-15: grep_repo "(?i)encrypt.{0,20}(default|preference|setting)" failed with "Invalid group").
import test from "node:test";
import assert from "node:assert/strict";
import { leadingFlags } from "../regex-flags.mjs";
import { searchLog } from "../ci-tools.mjs";
import { applyEdits } from "../text-edits.mjs";

test("leadingFlags: leading i / m / s group -> flags; everything else unchanged", () => {
  assert.deepEqual(leadingFlags("(?i)encrypt.{0,20}(default|setting)"), { pattern: "encrypt.{0,20}(default|setting)", flags: "i", inline: "(?i)" });
  assert.deepEqual(leadingFlags("(?is)a.b", "i"), { pattern: "a.b", flags: "is", inline: "(?is)" }, "no duplicate flag");
  assert.deepEqual(leadingFlags("(?m)^x", "u"), { pattern: "^x", flags: "um", inline: "(?m)" });
  // left alone: plain patterns, real groups, flags JavaScript has no leading form for, groups not at the start
  for (const p of ["abc", "(?:a|b)", "(?<name>x)", "(?=a)", "(?!a)", "(?x)a b", "a(?i)b", "(?i:a)b", "((?i)a)"]) {
    assert.deepEqual(leadingFlags(p, "u"), { pattern: p, flags: "u" }, p);
  }
  assert.throws(() => leadingFlags("(?i)"), /has only the flag group \(\?i\)/);
  assert.deepEqual(leadingFlags(undefined), { pattern: "", flags: "" });
});

test("the converted pattern means the same: (?i)X behaves like /X/i", () => {
  const { pattern, flags } = leadingFlags("(?i)encrypt.{0,20}(default|preference|setting)");
  const re = new RegExp(pattern, flags);
  assert.equal(re.test("ENCRYPT by Default"), true);
  assert.equal(re.test("encryption preference"), true);
  assert.equal(re.test("decrypt only"), false);
});

test("search_job_log: (?i) pattern works instead of 'bad pattern: Invalid group'", async () => {
  const r = await searchLog("line one\nERROR: Boom happened\nok", { pattern: "(?i)error: boom" });
  assert.equal(r.matches, 1);
  await assert.rejects(() => searchLog("x", { pattern: "a(?i)b" }), /bad pattern/, "a group later in the pattern still reports the RegExp error");
});

test("patch_text regex edit: (?i) works and merges with flags; (?i) alone is a clear error", () => {
  assert.equal(applyEdits("Hello World", [{ regex: "(?i)hello", new: "Bye" }], "\n").text, "Bye World");
  assert.equal(applyEdits("A\nb", [{ regex: "(?s)a.B", flags: "i", new: "x" }], "\n").text, "x");
  assert.throws(() => applyEdits("abc", [{ regex: "(?i)", new: "x" }], "\n"), /edit 1: pattern "\(\?i\)" has only the flag group/);
});
