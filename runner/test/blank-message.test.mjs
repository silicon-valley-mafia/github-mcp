// Bug hunt 2026-12-10 (live): commit_files with message "   " passed the dry run. Now refused everywhere, before any GitHub call.
import test from "node:test";
import assert from "node:assert/strict";
import { checkMessage, makeOfficialWriteGuard } from "../aggregator.mjs";
import { makeFileTools } from "../file-tools.mjs";
import { errKindOf } from "../audit.mjs";

process.env.ALLOWED_OWNERS = "me";

test("checkMessage: missing, empty, only spaces, not a string", () => {
  assert.throws(() => checkMessage(undefined), /^Error: message is required: give a commit message$/);
  assert.throws(() => checkMessage(""), /^Error: message is required: give a commit message$/);
  assert.throws(() => checkMessage("   \n\t"), /^Error: message is required: give a commit message \(it is only spaces\)$/);
  assert.throws(() => checkMessage(42), /message is required/);
  checkMessage("ok");
});

test("copy_path refuses a blank message before any GitHub call", async () => {
  const calls = [];
  const t = makeFileTools({ gh: async (m, u) => { calls.push(`${m} ${u}`); return { status: 200, data: {} }; } });
  await assert.rejects(t.copy_path({ owner: "me", repo: "r", branch: "main", message: "  ", items: [{ from: "a", to: "b" }] }), /only spaces/);
  assert.deepEqual(calls, []);
});

test("official write guard refuses a blank message for push_files / create_or_update_file", async () => {
  const calls = [];
  const stats = { checked: 0, refused: 0, last: null };
  const guard = makeOfficialWriteGuard(async (m, u) => { calls.push(`${m} ${u}`); return { status: 404, data: {} }; }, stats);
  assert.match(await guard("push_files", { owner: "o", repo: "r", branch: "b", message: "   ", files: [{ path: "a.txt", content: "x" }] }), /^message is required: .*only spaces/);
  assert.match(await guard("create_or_update_file", { owner: "o", repo: "r", branch: "b", message: " ", path: "a.txt", content: "x" }), /only spaces/);
  assert.equal(stats.refused, 2);
  assert.equal(calls.length, 0);
});

test("audit: the refusal is bad_args", () => {
  const reply = (text) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text }] } });
  assert.equal(errKindOf(reply("commit_files failed: message is required: give a commit message (it is only spaces)")), "bad_args");
});
