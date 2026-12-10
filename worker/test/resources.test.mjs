// #83 P2: resources/read = read_file_any_size through the normal tool path (src/resources.js).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { resourceCall, resourceResult, RESOURCE_TEMPLATES, MAX_RESOURCE_BYTES, NOT_FOUND } from "../src/resources.js";
import { discoverResult, MODERN_METHODS } from "../src/protocol.js";

const MCP_KEY = "client-key-rrrrrrrrrrrrrrrr";
const AUTH = ["Bear", "er ", MCP_KEY].join("");
const TUNNEL = "https://brave-silver-heron.trycloudflare.com";
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
let sentToRunner = [];
let runnerReply = null;
globalThis.fetch = async (url, init = {}) => {
  if (String(url) === `${TUNNEL}/mcp`) {
    const msg = JSON.parse(init.body);
    sentToRunner.push(msg);
    if (runnerReply && runnerReply.rpcError) return Response.json({ jsonrpc: "2.0", id: msg.id, error: runnerReply.rpcError });
    return Response.json({ jsonrpc: "2.0", id: msg.id, result: runnerReply });
  }
  return new Response(null, { status: 204 });
};
async function env(extra = {}) {
  _resetMemory(); sentToRunner = [];
  const e = { MCP_KEY, RUNNER_KEY: "runner-key-ssssssssssssssss", MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), PROFILES: "off", AUDIT: "off", WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", ...extra };
  await e.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "1", at: Date.now() }));
  return e;
}
const ctx = { waitUntil() {} };
const rpc = (e, method, params, headers = {}) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: AUTH, "mcp-protocol-version": "2025-06-18", ...headers },
  body: JSON.stringify({ jsonrpc: "2.0", id: 11, method, params }),
}), e, ctx);
const toolText = (o) => ({ content: [{ type: "text", text: JSON.stringify(o) }], isError: false });

test("resourceCall: uri -> read_file_any_size arguments", () => {
  let r = resourceCall({ uri: "github://o/r/docs/a%20b.md?ref=feat/x&offset=10&length=50" });
  assert.equal(r.uri, "github://o/r/docs/a%20b.md?ref=feat/x&offset=10&length=50");
  assert.deepEqual(r.params, { name: "read_file_any_size", arguments: { owner: "o", repo: "r", path: "docs/a b.md", ref: "feat/x", offset: 10, length: 50, max_inline_bytes: MAX_RESOURCE_BYTES } });
  r = resourceCall({ uri: "github://o/r/README.md" });
  assert.deepEqual(r.params.arguments, { owner: "o", repo: "r", path: "README.md", max_inline_bytes: 200000 });
});

test("resourceCall: refusals", () => {
  const msg = (uri) => resourceCall(uri === undefined ? {} : { uri }).error.message;
  assert.match(msg(), /uri is required/);
  assert.match(msg("file:///etc/passwd"), /unsupported uri/);
  assert.match(msg("github://o/r"), /unsupported uri/);
  assert.match(msg("github://o/r/a/../b"), /\.\. segments/);
  assert.match(msg("github://o/r/a//b"), /empty/);
  assert.match(msg("github://o/r/%2e%2e/x"), /\.\. segments/);
  assert.match(msg("github://o%22/r/x"), /owner \/ repo/);
  assert.match(msg("github://o/r/x?branch=main"), /unknown query parameter "branch"/);
  assert.match(msg("github://o/r/x?offset=-1"), /offset must be a whole number/);
  assert.match(msg("github://o/r/x?length=200001"), /length must be 1-200000/);
  assert.match(msg("github://o/r/x?ref="), /ref must be/);
  assert.match(msg("github://o/r/%E0%A4"), /bad %-escape/);
  assert.match(msg("github://o/r/" + "a".repeat(4000)), /longer than 4000/);
  assert.equal(resourceCall({ uri: "x" }).error.code, -32602);
});

test("resourceResult: text, blob, too big, errors", () => {
  const u = "github://o/r/a";
  let r = resourceResult(u, toolText({ text: "hi", mime: "text/markdown", size: 2, sha256: "s", git_blob_sha: "g" }));
  assert.deepEqual(r.result.contents, [{ uri: u, mimeType: "text/markdown", text: "hi" }]);
  assert.deepEqual(r.result._meta["custom-github-mcp/file"], { size: 2, sha256: "s", git_blob_sha: "g" });
  r = resourceResult(u, toolText({ content_base64: "AAE=", size: 2, next_offset: 2 }));
  assert.deepEqual(r.result.contents, [{ uri: u, mimeType: "application/octet-stream", blob: "AAE=" }]);
  assert.equal(r.result._meta["custom-github-mcp/file"].next_offset, 2);
  r = resourceResult(u, toolText({ text: "x" }));
  assert.equal(r.result.contents[0].mimeType, "text/plain");
  assert.equal(r.result._meta, undefined);
  r = resourceResult(u, toolText({ size: 900000, content_note: "slice is 900000 bytes, over max_inline_bytes 200000" }));
  assert.equal(r.error.code, -32603);
  assert.match(r.error.message, /over max_inline_bytes[\s\S]*file is 900000 bytes; read it in parts: add &offset=<byte>&length=200000/);
  r = resourceResult(u, { content: [{ type: "text", text: "read_file_any_size failed: GitHub 404 Not Found" }], isError: true });
  assert.deepEqual([r.error.code, r.error.data], [NOT_FOUND, { uri: u }]);
  r = resourceResult(u, { content: [{ type: "text", text: "PERMISSION_DENIED" }], isError: true });
  assert.equal(r.error.code, -32603);
  assert.equal(resourceResult(u, { content: [{ type: "text", text: "not json" }] }).error.code, -32603);
});

test("Worker: initialize + templates advertise resources; resources/read goes to the runner as read_file_any_size", async () => {
  const e = await env();
  let j = await (await rpc(e, "initialize", { protocolVersion: "2025-06-18" })).json();
  assert.deepEqual(j.result.capabilities.resources, { subscribe: false, listChanged: false });
  j = await (await rpc(e, "resources/templates/list", {})).json();
  assert.deepEqual(j.result.resourceTemplates, RESOURCE_TEMPLATES);
  j = await (await rpc(e, "resources/list", {})).json();
  // F4: the only listed resources are the skills' SKILL.md files (github:// files are never enumerated)
  assert.ok(j.result.resources.length >= 4 && j.result.resources.every((x) => x.uri.startsWith("skill://github-mcp/")));
  runnerReply = toolText({ text: "# hello", mime: "text/markdown", size: 7 });
  j = await (await rpc(e, "resources/read", { uri: "github://o/r/README.md?ref=main" })).json();
  assert.equal(sentToRunner.length, 1);
  assert.deepEqual([sentToRunner[0].method, sentToRunner[0].id, sentToRunner[0].params], ["tools/call", 11,
    { name: "read_file_any_size", arguments: { owner: "o", repo: "r", path: "README.md", ref: "main", max_inline_bytes: 200000 } }]);
  assert.deepEqual(j.result.contents, [{ uri: "github://o/r/README.md?ref=main", mimeType: "text/markdown", text: "# hello" }]);
  runnerReply = { content: [{ type: "text", text: "read_file_any_size failed: 404 Not Found" }], isError: true };
  j = await (await rpc(e, "resources/read", { uri: "github://o/r/nope" })).json();
  assert.equal(j.error.code, NOT_FOUND);
  runnerReply = { rpcError: { code: -32602, message: "read_file_any_size: unknown argument(s) x" } };
  j = await (await rpc(e, "resources/read", { uri: "github://o/r/README.md" })).json();
  assert.deepEqual(j.error, { code: -32602, message: "read_file_any_size: unknown argument(s) x" }, "runner JSON-RPC errors pass through unchanged");
  sentToRunner = [];
  j = await (await rpc(e, "resources/read", { uri: "github://o/r/../x" })).json();
  assert.equal(j.error.code, -32602);
  assert.equal(sentToRunner.length, 0, "bad uri never reaches the runner");
});

test("Worker: early refusals on the tool path (runner starting) reach resources/read as JSON-RPC errors", async () => {
  const e = await env();
  await e.STATE.delete("runner");
  const j = await (await rpc(e, "resources/read", { uri: "github://o/r/README.md" })).json();
  assert.equal(j.result, undefined, "not a tool result");
  assert.equal(j.error.code, -32603);
  assert.match(j.error.message, /RUNNER_STARTING/);
  assert.equal(sentToRunner.length, 0);
  // a plain tools/call in the same state still gets the tool-result form
  const t = await (await rpc(e, "tools/call", { name: "read_file_any_size", arguments: {} })).json();
  assert.equal(t.result.isError, true);
});

test("Worker: modern resources/read + discover lists resources", async () => {
  assert.ok(["resources/list", "resources/templates/list", "resources/read"].every((m) => MODERN_METHODS.has(m)));
  assert.deepEqual(discoverResult({ name: "s", version: "1" }, "i").capabilities, { tools: {}, prompts: {}, resources: {}, completions: {} });
  const e = await env();
  const uri = "github://o/r/a.txt";
  runnerReply = toolText({ text: "A" });
  const H = { "mcp-protocol-version": "2026-07-28", "mcp-method": "resources/read", "mcp-name": uri };
  const r = await rpc(e, "resources/read", { uri, _meta: META }, H);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.result.resultType, "complete");
  assert.deepEqual(j.result.contents, [{ uri, mimeType: "text/plain", text: "A" }]);
  assert.deepEqual(sentToRunner[0].params.arguments, { owner: "o", repo: "r", path: "a.txt", max_inline_bytes: 200000 });
});
