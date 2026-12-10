// Bug hunt 2026-12-10: write_binary with a wrong expected_sha256 wrote nothing but answered isError: false.
// Refusals (refused: true) now carry isError: true with the same JSON body; real no-ops stay isError: false.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "../aggregator.mjs";
import { errKindOf } from "../audit.mjs";

process.env.ALLOWED_OWNERS = process.env.ALLOWED_OWNERS || "me";

function handler(reply) {
  const h = A.createHandler({ runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x",
    tools: { read_file_any_size: async () => reply },
    callOfficialImpl: async (_u, _t, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) });
  return async () => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file_any_size", arguments: {} } })); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out).result;
  };
}

test("handler: refused: true -> isError true, body unchanged; plain no-ops stay isError false", async () => {
  const refused = { written: false, refused: true, reason: "sha256 mismatch, nothing written" };
  let r = await handler(refused)();
  assert.equal(r.isError, true);
  assert.deepEqual(JSON.parse(r.content[0].text), refused);
  assert.equal(errKindOf(JSON.stringify({ jsonrpc: "2.0", id: 1, result: r })), "refused", "audit names it refused");
  r = await handler({ dry_run: true, written: false })();
  assert.equal(r.isError, false, "dry run is not a refusal");
  r = await handler({ written: false, note: "nothing to undo" })();
  assert.equal(r.isError, false);
  r = await handler({ exit_code: 1, failed: true, stderr: "HTTP 404" })();
  assert.equal(r.isError, true, "gh_run failed: true -> isError");
  r = await handler({ refused: "yes" })();
  assert.equal(r.isError, false, "only the boolean true counts");
});

test("write_binary: sha256 mismatch reply is marked refused (nothing read from GitHub)", async () => {
  const gh = async () => { throw new Error("no GitHub call expected"); };
  const r = await A.makeTools({ gh }).write_binary({ owner: process.env.ALLOWED_OWNERS.split(",")[0].trim(), repo: "r", branch: "main", path: "x.bin", message: "m", content_base64: "aGVsbG8=", expected_sha256: "00".repeat(32) });
  assert.equal(r.written, false);
  assert.equal(r.refused, true);
  assert.equal(r.actual_sha256, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
});
