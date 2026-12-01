import test from "node:test";
import assert from "node:assert/strict";
import { CUSTOM_TOOLS } from "../aggregator.mjs";
import { addExtraTools, withBlobSha, INFO_TOOL, SERVER_VERSION } from "../server.mjs";

test("server_info is listed once, with a strict empty schema", () => {
  addExtraTools(); addExtraTools();
  const hits = CUSTOM_TOOLS.filter((t) => t.name === "server_info");
  assert.equal(hits.length, 1);
  assert.deepEqual(INFO_TOOL.inputSchema, { type: "object", properties: {}, additionalProperties: false });
  assert.match(SERVER_VERSION, /^\d+\.\d+\.\d+$/);
});

test("append_text results gain git_blob_sha + bytes; failures of the extra read never break the append", async () => {
  const calls = [];
  const gh = async (m, url) => { calls.push(url); return { status: 200, data: { sha: "b".repeat(40), size: 13 } }; };
  const base = async () => ({ written: true, commit: "c".repeat(40), path: "x/log.md", bytes_after: 13 });
  const r = await withBlobSha(gh, base)({ owner: "me", repo: "r", path: "x/log.md" });
  assert.equal(r.git_blob_sha, "b".repeat(40));
  assert.equal(r.bytes, 13);
  assert.match(calls[0], /\/repos\/me\/r\/contents\/x\/log\.md\?ref=c{40}$/);
  const failing = async () => { throw new Error("boom"); };
  const r2 = await withBlobSha(failing, base)({ owner: "me", repo: "r", path: "x/log.md" });
  assert.equal(r2.written, true);
  assert.equal(r2.git_blob_sha, undefined);
  const already = async () => ({ written: true, commit: "c".repeat(40), git_blob_sha: "a".repeat(40) });
  calls.length = 0;
  const r3 = await withBlobSha(gh, already)({ owner: "me", repo: "r", path: "y" });
  assert.equal(r3.git_blob_sha, "a".repeat(40));
  assert.equal(calls.length, 0);
});
