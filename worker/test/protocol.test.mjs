import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { eraOf, checkModern, decodeHeaderValue, pickMessage, discoverResult, modernResult, ERR } from "../src/protocol.js";

const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };

function kv() {
  const m = new Map();
  return {
    m,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
  };
}
function setup(over = {}) {
  _resetMemory();
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "example-owner/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", PROFILES: "off", AUDIT: "off", TOOL_LISTING: "full", ...over };
  const waits = [];
  return { env, ctx: { waitUntil: (p) => waits.push(p) }, waits };
}
const calls = [];
function mockFetch(handler) {
  calls.length = 0;
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init); };
}
const H = (method, name, version = "2026-07-28") => ({
  authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": version, "mcp-method": method, ...(name ? { "mcp-name": name } : {}),
});
const modernReq = (method, params, headers, id = 1) => new Request("https://github-mcp.example.workers.dev/mcp", {
  method: "POST", headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
});
const hdrs = (o) => new Headers(o);

// ---------- pure functions ----------
test("eraOf: initialize is legacy, discover / _meta / unknown header version are modern", () => {
  assert.equal(eraOf({ method: "initialize", params: { _meta: META } }, "2026-07-28", LEGACY), "legacy");
  assert.equal(eraOf({ method: "server/discover" }, null, LEGACY), "modern");
  assert.equal(eraOf({ method: "tools/list", params: { _meta: META } }, null, LEGACY), "modern");
  assert.equal(eraOf({ method: "tools/list" }, "2026-07-28", LEGACY), "modern");
  assert.equal(eraOf({ method: "tools/list" }, "2025-06-18", LEGACY), "legacy");
  assert.equal(eraOf({ method: "tools/call", params: { name: "x" } }, null, LEGACY), "legacy");
});

test("checkModern: order and codes", () => {
  const ok = { method: "tools/call", params: { name: "get_me", _meta: META } };
  assert.equal(checkModern(ok, hdrs({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "get_me" }), LEGACY), null);
  let e = checkModern({ method: "tools/list", params: {} }, hdrs({}), LEGACY);
  assert.deepEqual([e.status, e.code], [400, ERR.INVALID_PARAMS]);
  e = checkModern({ method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }, hdrs({}), LEGACY);
  assert.equal(e.code, ERR.INVALID_PARAMS, "clientCapabilities is required");
  e = checkModern({ method: "tools/list", params: { _meta: META } }, hdrs({ "mcp-method": "tools/list" }), LEGACY);
  assert.deepEqual([e.status, e.code], [400, ERR.HEADER_MISMATCH]);
  e = checkModern({ method: "tools/list", params: { _meta: META } }, hdrs({ "mcp-protocol-version": "2025-06-18", "mcp-method": "tools/list" }), LEGACY);
  assert.equal(e.code, ERR.HEADER_MISMATCH, "header version differs from body");
  e = checkModern({ method: "tools/list", params: { _meta: META } }, hdrs({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call" }), LEGACY);
  assert.equal(e.code, ERR.HEADER_MISMATCH, "Mcp-Method differs");
  e = checkModern(ok, hdrs({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call" }), LEGACY);
  assert.equal(e.code, ERR.HEADER_MISMATCH, "Mcp-Name missing");
  e = checkModern(ok, hdrs({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "other" }), LEGACY);
  assert.equal(e.code, ERR.HEADER_MISMATCH, "Mcp-Name differs");
  const old = { method: "tools/list", params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } } };
  e = checkModern(old, hdrs({ "mcp-protocol-version": "1900-01-01", "mcp-method": "tools/list" }), LEGACY);
  assert.equal(e, null, "owner rule 2026-12-14: an unknown (old) version is served, not refused");
});

test("Mcp-Name base64 sentinel is decoded before comparing", () => {
  const name = "résumé tool";
  const b64 = Buffer.from(name, "utf8").toString("base64");
  assert.equal(decodeHeaderValue(`=?base64?${b64}?=`), name);
  assert.equal(decodeHeaderValue("plain"), "plain");
  assert.equal(decodeHeaderValue("=?BASE64?abc?="), "=?BASE64?abc?=", "markers are case-sensitive");
  const msg = { method: "tools/call", params: { name, _meta: META } };
  assert.equal(checkModern(msg, hdrs({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": `=?base64?${b64}?=` }), LEGACY), null);
});

test("pickMessage: JSON and SSE (keeps the final reply for this id)", () => {
  assert.deepEqual(pickMessage('{"jsonrpc":"2.0","id":7,"result":{"a":1}}', "application/json", 7), { jsonrpc: "2.0", id: 7, result: { a: 1 } });
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n' +
    'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"content":[]}}\n\n';
  assert.deepEqual(pickMessage(sse, "text/event-stream", 7).result, { content: [] });
  assert.equal(pickMessage(sse, "text/event-stream", 8), null);
  // agent review 2026-12-13: the JSON path checks the request id and envelope too, like SSE
  assert.equal(pickMessage('{"jsonrpc":"2.0","id":1,"result":{"a":1}}', "application/json", 7), null);
  assert.equal(pickMessage('{"jsonrpc":"2.0","id":7}', "application/json", 7), null);
  assert.equal(pickMessage('[1,2]', "application/json", 7), null);
});

test("discoverResult / modernResult shapes", () => {
  const d = discoverResult({ name: "s", version: "1" }, "hi");
  assert.equal(d.resultType, "complete");
  assert.deepEqual(d.supportedVersions, ["2026-07-28"]);
  assert.ok(d.capabilities.tools);
  assert.equal(d.ttlMs >= 0 && Number.isInteger(d.ttlMs), true);
  assert.ok(["public", "private"].includes(d.cacheScope));
  assert.deepEqual(d._meta["io.modelcontextprotocol/serverInfo"], { name: "s", version: "1" });
  const r = modernResult({ content: [], _meta: { keep: 1 } }, { name: "s", version: "1" });
  assert.equal(r.resultType, "complete");
  assert.equal(r._meta.keep, 1);
  assert.equal(r.ttlMs, undefined, "tool results are not cacheable");
});

// ---------- through the Worker ----------
test("Worker: server/discover answered locally (no runner needed)", async () => {
  const { env, ctx } = setup();
  mockFetch(() => new Response(null, { status: 204 }));
  const r = await worker.fetch(modernReq("server/discover", { _meta: META }, H("server/discover")), env, ctx);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual(j.result.supportedVersions, ["2026-07-28"]);
  assert.equal(j.result._meta["io.modelcontextprotocol/serverInfo"].name, "custom-github-mcp");
});

test("Worker: modern tools/list carries resultType + cache hints; legacy tools/list unchanged", async () => {
  const { env, ctx } = setup();
  await env.STATE.put("tools", JSON.stringify({ hash: "x", tools: [{ name: "get_me" }] }));
  let r = await worker.fetch(modernReq("tools/list", { _meta: META }, H("tools/list")), env, ctx);
  let j = await r.json();
  assert.equal(j.result.resultType, "complete");
  assert.equal(j.result.cacheScope, "private");
  assert.ok(Number.isInteger(j.result.ttlMs));
  assert.deepEqual(j.result.tools.map((t) => t.name), ["get_me", "wake_runner"]);
  r = await worker.fetch(modernReq("tools/list", {}, { authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18" }), env, ctx);
  j = await r.json();
  assert.equal(j.result.resultType, undefined);
  assert.equal(j.result.ttlMs, undefined);
  assert.deepEqual(Object.keys(j.result), ["tools"]);
});

test("Worker: modern errors use HTTP 400 / 404 with the spec codes", async () => {
  const { env, ctx } = setup();
  let r = await worker.fetch(modernReq("tools/list", { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } }, H("tools/list", null, "1900-01-01")), env, ctx);
  let j = await r.json();
  assert.ok(!(j.error && j.error.code === -32022), "owner rule 2026-12-14: no UNSUPPORTED_VERSION for an old version");
  r = await worker.fetch(modernReq("tools/list", { _meta: META }, H("tools/call")), env, ctx);
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, -32020);
  r = await worker.fetch(modernReq("ping", { _meta: META }, H("ping")), env, ctx);
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error.code, -32601);
  r = await worker.fetch(modernReq("tools/list", {}, H("tools/list")), env, ctx);
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, -32602);
});

test("Worker: legacy initialize / ping still work exactly as before", async () => {
  const { env, ctx } = setup();
  mockFetch(() => new Response(null, { status: 204 }));
  let r = await worker.fetch(modernReq("initialize", { protocolVersion: "2025-11-25" }, { authorization: `Bearer ${MCP_KEY}` }), env, ctx);
  let j = await r.json();
  assert.equal(j.result.protocolVersion, "2025-11-25");
  assert.equal(j.result.resultType, undefined);
  r = await worker.fetch(modernReq("ping", undefined, { authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-11-25" }), env, ctx);
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).result, {});
});

test("Worker: modern tools/call is forwarded with a legacy version header and the SSE reply becomes one JSON result", async () => {
  const { env, ctx } = setup();
  await env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "1", at: Date.now() }));
  mockFetch((url, init) => {
    assert.equal(url, `${TUNNEL}/mcp`);
    assert.equal(init.headers["mcp-protocol-version"], "2025-06-18");
    const body = 'event: message\ndata: {"jsonrpc":"2.0","id":5,"result":{"content":[{"type":"text","text":"hi"}]}}\n\n';
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const r = await worker.fetch(modernReq("tools/call", { name: "get_me", arguments: {}, _meta: META }, H("tools/call", "get_me"), 5), env, ctx);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /application\/json/);
  const j = await r.json();
  assert.equal(j.id, 5);
  assert.equal(j.result.resultType, "complete");
  assert.equal(j.result.content[0].text, "hi");
  assert.equal(j.result._meta["io.modelcontextprotocol/serverInfo"].name, "custom-github-mcp");
});

test("Worker: modern wake_runner reply is a modern result", async () => {
  const { env, ctx } = setup();
  await env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "1", at: Date.now() }));
  mockFetch((url) => new Response("ok", { status: url === `${TUNNEL}/status` ? 200 : 500 }));
  const r = await worker.fetch(modernReq("tools/call", { name: "wake_runner", arguments: {}, _meta: META }, H("tools/call", "wake_runner")), env, ctx);
  const j = await r.json();
  assert.equal(j.result.resultType, "complete");
  assert.match(j.result.content[0].text, /runner is up/);
});

// ---------- owner rule 2026-12-14: every protocol version works, older or newer ----------
import { answerVersion, runnerVersion, isModernVersion } from "../src/protocol.js";
test("all versions: initialize echoes any version; old header = legacy, future header = modern; runner gets a known one", async () => {
  for (const v of ["2024-11-05", "2025-06-18", "2025-11-25", "2024-10-07", "2023-01-01", "2026-07-28", "2027-03-01", "2030-12-31", "draft"]) {
    assert.equal(answerVersion(v, LEGACY), v, v);
  }
  assert.equal(answerVersion(undefined, LEGACY), "2025-11-25", "none asked: newest legacy");
  assert.equal(answerVersion("x y", LEGACY), "2025-11-25", "garbage: newest legacy");
  assert.equal(isModernVersion("2027-03-01"), true);
  assert.equal(isModernVersion("2024-10-07"), false);
  assert.equal(eraOf({ method: "tools/list" }, "2024-10-07", LEGACY), "legacy", "unknown OLD header: served as legacy");
  assert.equal(eraOf({ method: "tools/list" }, "draft", LEGACY), "legacy");
  assert.equal(eraOf({ method: "tools/list" }, "2027-03-01", LEGACY), "modern");
  assert.equal(runnerVersion("2024-10-07", LEGACY), "2025-06-18");
  assert.equal(runnerVersion("2025-03-26", LEGACY), "2025-03-26");
  assert.equal(runnerVersion(null, LEGACY), "2025-06-18");
  assert.deepEqual(discoverResult({ name: "s" }, "", null, "2027-03-01").supportedVersions, ["2026-07-28", "2027-03-01"]);
  const fut = { method: "tools/list", params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "2027-03-01" } } };
  assert.equal(checkModern(fut, hdrs({ "mcp-protocol-version": "2027-03-01", "mcp-method": "tools/list" }), LEGACY), null);

  // through the Worker: initialize with past / future versions answers 200 and echoes; a legacy call with an unknown old
  // header reaches the runner with a version it knows
  for (const v of ["2023-01-01", "2031-01-01"]) {
    const { env, ctx } = setup();
    mockFetch(async () => new Response(null, { status: 204 }));
    const r = await worker.fetch(new Request("https://github-mcp.example.workers.dev/mcp", { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "t", version: "1" } } }) }), env, ctx);
    assert.equal(r.status, 200, v);
    assert.equal((await r.json()).result.protocolVersion, v);
  }
  const { env, ctx } = setup();
  env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "1", at: Date.now() }));
  mockFetch(async (url, init) => url === TUNNEL + "/mcp"
    ? new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } }), { status: 200, headers: { "content-type": "application/json" } })
    : new Response(null, { status: 204 }));
  const r = await worker.fetch(new Request("https://github-mcp.example.workers.dev/mcp", { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2024-10-07" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_me", arguments: {} } }) }), env, ctx);
  assert.equal(r.status, 200);
  const fwd = calls.find((c) => c.url === TUNNEL + "/mcp");
  assert.ok(fwd, "forwarded to the runner");
  assert.equal(fwd.init.headers["mcp-protocol-version"], "2025-06-18");
});
