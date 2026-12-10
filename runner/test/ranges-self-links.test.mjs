// Bug hunt 2026-12-10 (live): list_files offset -5 / limit 0 were quietly changed; an issue blocking itself or being its
// own sub-issue went to GitHub (issue lookup + a 422). All are now refused up front, with no GitHub call.
import test from "node:test";
import assert from "node:assert/strict";
import { makeListFiles } from "../list-files.mjs";
import { makeExtraTools } from "../extra-tools.mjs";
import { errKindOf } from "../audit.mjs";

process.env.ALLOWED_OWNERS = "me";

function fakeGh(calls) {
  return async (m, u) => { calls.push(`${m} ${u}`); return { status: 200, data: [] }; };
}

test("list_files refuses offset < 0 and limit < 1 before any GitHub call", async () => {
  const calls = [];
  const lf = makeListFiles({ gh: fakeGh(calls) });
  await assert.rejects(lf({ owner: "me", repo: "r", offset: -5 }), /offset -5: give 0 or more/);
  await assert.rejects(lf({ owner: "me", repo: "r", limit: 0 }), /limit 0: give 1 or more/);
  await assert.rejects(lf({ owner: "me", repo: "r", limit: "-3" }), /limit -3: give 1 or more/);
  assert.deepEqual(calls, []);
});

test("an issue can't block itself or be its own sub-issue (no GitHub call)", async () => {
  const calls = [];
  const t = makeExtraTools({ gh: fakeGh(calls), sleep: async () => {} });
  await assert.rejects(t.issue_dependencies({ owner: "me", repo: "r", issue_number: 4, action: "add_blocked_by", blocking_issue_number: 4 }),
    /^Error: issue #4 can't block itself; nothing changed$/);
  await assert.rejects(t.issue_dependencies({ owner: "me", repo: "r", issue_number: 4, action: "add_blocked_by", blocking_issue_number: "4", blocking_owner: "ME", blocking_repo: "R" }),
    /can't block itself/, "owner/repo compare case-insensitively");
  await assert.rejects(t.sub_issues({ owner: "me", repo: "r", issue_number: 4, action: "add", sub_issue_number: 4 }),
    /^Error: issue #4 can't be its own sub-issue; nothing changed$/);
  assert.deepEqual(calls, []);
});

test("the same number in ANOTHER repo is a different issue (goes to GitHub)", async () => {
  const calls = [];
  const t = makeExtraTools({ gh: fakeGh(calls), sleep: async () => {} });
  await t.sub_issues({ owner: "me", repo: "r", issue_number: 4, action: "add", sub_issue_number: 4, sub_repo: "other" }).catch(() => {});
  assert.ok(calls.length > 0);
});

test("audit: the new refusals are bad_args", () => {
  const reply = (text) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text }] } });
  for (const m of ["issue_dependencies failed: issue #4 can't block itself; nothing changed",
    "sub_issues failed: issue #4 can't be its own sub-issue; nothing changed",
    "list_files failed: offset -5: give 0 or more (the next_offset of the last reply)",
    "read_file_any_size failed: lines start at 1 (got 0)",
    "read_file_any_size failed: lines 5-3 is backwards (the first line comes after the last; did you mean 3-5?)"]) {
    assert.equal(errKindOf(reply(m)), "bad_args", m);
  }
});
