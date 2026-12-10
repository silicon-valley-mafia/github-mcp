import test from "node:test";
import assert from "node:assert/strict";
import { makeRedactor, withRedaction, EXACT_TOOLS } from "../redact.mjs";

const KEY = "AKIA" + "ABCDEFGHIJKLMNOP";

test("mode on: fetch and wiki replies keep secret-shaped text (exact content)", () => {
  const r = makeRedactor({ env: { REDACT_PATTERNS: "on" } });
  for (const tool of ["fetch", "wiki", "read_file_any_size"]) {
    assert.ok(EXACT_TOOLS.has(tool));
    assert.equal(r.redact(`x ${KEY} y`, tool), `x ${KEY} y`);
  }
  assert.equal(r.redact(`x ${KEY} y`, "list_issues"), "x [redacted: aws-key-id] y");
});

test("withRedaction hands the request on byte for byte (what a tool writes is never scrubbed)", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "commit_files", arguments: { files: [{ path: "a", text: KEY }] } } });
  let seen = null;
  const inner = async (req, res) => { const c = []; for await (const x of req) c.push(x); seen = Buffer.concat(c).toString("utf8"); res.end("{}"); };
  const h = withRedaction(inner, makeRedactor({ env: { REDACT_PATTERNS: "on" } }));
  const req = (async function* () { yield Buffer.from(body); })();
  req.headers = {}; req.method = "POST"; req.url = "/mcp";
  let out = null;
  await h(req, { end: (c) => { out = c; } });
  assert.equal(seen, body);
  assert.equal(out, "{}");
});
