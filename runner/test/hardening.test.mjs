// Regression tests for the 2026-12-01 review findings (runner side).
import test from "node:test";
import assert from "node:assert/strict";
import { makeIdempotencyStore, unclearReply, withIdempotency } from "../idempotency.mjs";
import { lockKeyFor } from "../queue.mjs";
import { withAudit } from "../audit.mjs";
import { Readable } from "node:stream";

const reply = (o) => JSON.stringify({ jsonrpc: "2.0", id: 1, ...o });

test("unclear failures are recognised; ordinary refusals are not", () => {
  assert.equal(unclearReply(reply({ result: { isError: true, content: [{ type: "text", text: "commit_files failed: The operation was aborted due to timeout" }] } })), true);
  assert.equal(unclearReply(reply({ result: { isError: true, content: [{ type: "text", text: "GitHub API 502: Bad Gateway" }] } })), true);
  assert.equal(unclearReply(reply({ result: { isError: true, content: [{ type: "text", text: "GitHub API 422: path is invalid" }] } })), false);
  assert.equal(unclearReply(reply({ result: { isError: true, content: [{ type: "text", text: "refused path" }] } })), false);
});

test("a key whose first call had an unclear outcome is never re-run", () => {
  const st = makeIdempotencyStore({ ttlMs: 60000, max: 10 });
  const b = st.begin("k1", "h");
  assert.equal(b.kind, "run");
  b.finish("", false, true);
  assert.equal(st.begin("k1", "h").kind, "unknown");
  assert.equal(st.begin("k1", "other").kind, "conflict");
  const c = st.begin("k2", "h");
  c.finish("", false, false);
  assert.equal(st.begin("k2", "h").kind, "run", "a clear failure may be retried with the same key");
});

test("in-flight keyed calls are capped", () => {
  const st = makeIdempotencyStore({ ttlMs: 60000, max: 10 });
  for (let i = 0; i < 500; i++) assert.equal(st.begin(`r${i}`, "h").kind, "run");
  assert.equal(st.begin("one-more", "h").kind, "busy");
});

function fakeReq(obj) {
  const r = Readable.from([Buffer.from(JSON.stringify(obj))]);
  r.url = "/mcp"; r.method = "POST"; r.headers = {};
  return r;
}
function fakeRes() {
  const out = { status: 0, body: "" };
  return { out, writeHead(s) { out.status = s; return this; }, setHeader() {}, write(c) { out.body += c; return true; }, end(c) { if (c) out.body += c; } };
}

test("wrapper: timeout-like failure, then the same key -> OUTCOME_UNKNOWN, handler not called again", async () => {
  let runs = 0;
  const h = async (req, res) => { runs++; res.writeHead(200, {}); res.end(reply({ result: { isError: true, content: [{ type: "text", text: "append_text failed: fetch failed" }] } })); };
  const w = withIdempotency(h, makeIdempotencyStore({ ttlMs: 60000, max: 10 }));
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "append_text", arguments: { owner: "o", repo: "r", text: "x", idempotency_key: "k-1" } } };
  let res = fakeRes(); await w(fakeReq(call), res);
  res = fakeRes(); await w(fakeReq(call), res);
  assert.match(res.out.body, /IDEMPOTENCY_OUTCOME_UNKNOWN/);
  assert.equal(runs, 1);
});

test("queue: heads/main and refs/heads/main and main share one lock", () => {
  const k = (a) => lockKeyFor({ method: "tools/call", params: { name: "update_ref", arguments: { owner: "O", repo: "R", ...a } } });
  assert.equal(k({ ref: "heads/main" }), k({ branch: "main" }));
  assert.equal(k({ ref: "refs/heads/main" }), k({ branch: "main" }));
});

test("audit: an oversized /audit batch is refused (413), never acknowledged", async () => {
  const audit = { enabled: true, add: () => 0 };
  const w = withAudit(async () => {}, audit, () => true);
  const big = Readable.from([Buffer.alloc(1048577, 0x20)]);
  big.url = "/audit"; big.method = "POST"; big.headers = {};
  const res = fakeRes();
  await w(big, res);
  assert.equal(res.out.status, 413);
});
