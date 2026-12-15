// server.mjs wrappers from the 2026-12-01 review (runs in CI: server.mjs imports the real aggregator).
import test from "node:test";
import assert from "node:assert/strict";
import { makeSafeFetch, makeCallOfficial } from "../server.mjs";

test("safe fetch: http, private hosts and http redirects are refused; size cap enforced", async () => {
  const calls = [];
  const f = makeSafeFetch(async (url) => {
    calls.push(url);
    if (url === "https://good.example/redir") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
    if (url === "https://good.example/redir2") return new Response(null, { status: 302, headers: { location: "https://good.example/ok" } });
    if (url === "https://good.example/big") return new Response(Buffer.alloc(2048));
    return new Response("ok");
  }, 1024);
  await assert.rejects(f("http://good.example/x"), /https/);
  await assert.rejects(f("https://127.0.0.1/x"), /private/);
  await assert.rejects(f("https://localhost/x"), /private/);
  await assert.rejects(f("https://good.example/redir"), /https/);
  await assert.rejects(f("https://good.example/big"), /over 1024/);
  assert.equal(await (await f("https://good.example/ok")).text(), "ok");
  assert.equal(await (await f("https://good.example/redir2")).text(), "ok", "https redirects still work");
  assert.ok(!calls.some((u) => u.includes("169.254")), "never fetched the metadata address");
});

test("official tools/list error throws (never an empty cached list); normal replies pass", async () => {
  const bad = makeCallOfficial(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: "list", error: { code: -1, message: "boom" } }), { headers: { "content-type": "application/json" } }));
  await assert.rejects(bad("http://x", "t", { jsonrpc: "2.0", id: "list", method: "tools/list", params: {} }), /tools\/list failed: boom/);
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"a"}]}}\n\n';
  const ok = makeCallOfficial(async () => new Response(sse, { headers: { "content-type": "text/event-stream" } }));
  assert.equal((await ok("http://x", "t", { jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.length, 1);
  const callErr = makeCallOfficial(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "x" } }), { headers: { "content-type": "application/json" } }));
  assert.equal((await callErr("http://x", "t", { jsonrpc: "2.0", id: 2, method: "tools/call" })).error.code, -32602, "tool-call errors pass through unchanged");
});

// ChatGPT (2026-07-28 client) official-tool calls: the per-request protocol _meta must not reach the official server
test("official tool call: io.modelcontextprotocol/* _meta stripped before the official server (ChatGPT fix)", async () => {
  let seen = null;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    seen = body;
    const v = body.params && body.params._meta && body.params._meta["io.modelcontextprotocol/protocolVersion"];
    if (v && v !== init.headers["mcp-protocol-version"]) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32001, message: "MCP-Protocol-Version header does not match request" } }), { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } }), { headers: { "content-type": "application/json" } });
  };
  const call = makeCallOfficial(fetchImpl);
  const m = await call("http://gms/mcp", "t", { jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "list_commits", arguments: { owner: "o", repo: "r" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, progressToken: "p1" } } });
  assert.ok(m.result, JSON.stringify(m));
  assert.deepEqual(seen.params._meta, { progressToken: "p1" });
  assert.equal(seen.params.name, "list_commits");
});
