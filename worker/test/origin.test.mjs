// TODO-6: Origin check on /mcp (MCP Streamable HTTP security rule; DNS rebinding / browser pages).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, originAllowed } from "../src/index.js";

const KEY = "client-key-eeeeeeeeeeee";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const env = (extra = {}) => ({ MCP_KEY: KEY, RUNNER_KEY: "runner-key-eeeeeeeeeeee", GH_REPO: "o/r", MCP_GH_PAT: "p", STATE: kv(), PROFILES: "off", AUDIT: "off", ...extra });
const ping = (headers, e = env()) => worker.fetch(new Request("https://mcp.example.workers.dev/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, ...headers },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
}), e, { waitUntil() {} });

test("no Origin (server-side clients): allowed", async () => {
  _resetMemory();
  assert.equal((await ping({})).status, 200);
});

test("foreign Origin: 403 before the key is even looked at, JSON-RPC error body", async () => {
  _resetMemory();
  const r = await ping({ origin: "https://evil.example" });
  assert.equal(r.status, 403);
  const j = await r.json();
  assert.equal(j.error.code, -32600);
  assert.match(j.error.message, /MCP_ALLOWED_ORIGINS/);
  // also without a key: still 403 (not 401), nothing about the key leaks
  const r2 = await worker.fetch(new Request("https://mcp.example.workers.dev/mcp", { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" }), env(), {});
  assert.equal(r2.status, 403);
});

test("'null' Origin (sandboxed iframe / file page): refused", async () => {
  _resetMemory();
  assert.equal((await ping({ origin: "null" })).status, 403);
});

test("own origin and listed origins allowed (case / trailing slash insensitive); '*' disables", async () => {
  _resetMemory();
  assert.equal((await ping({ origin: "https://mcp.example.workers.dev" })).status, 200);
  const e = env({ MCP_ALLOWED_ORIGINS: "https://Inspector.example/, http://localhost:6274" });
  assert.equal((await ping({ origin: "https://inspector.example" }, e)).status, 200);
  assert.equal((await ping({ origin: "http://localhost:6274" }, e)).status, 200);
  assert.equal((await ping({ origin: "http://localhost:6275" }, e)).status, 403);
  assert.equal((await ping({ origin: "https://anything.example" }, env({ MCP_ALLOWED_ORIGINS: "*" }))).status, 200);
});

test("prefix tricks are not matches", () => {
  const e = { MCP_ALLOWED_ORIGINS: "https://good.example" };
  const req = (o) => new Request("https://w.workers.dev/mcp", { method: "POST", headers: { origin: o } });
  assert.equal(originAllowed(req("https://good.example.evil.example"), e), false);
  assert.equal(originAllowed(req("https://good.example:8443"), e), false);
  assert.equal(originAllowed(req("http://good.example"), e), false);
  assert.equal(originAllowed(req("https://w.workers.dev.evil.example"), {}), false);
});
