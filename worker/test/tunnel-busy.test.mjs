// #79 part 7 (live 2026-12-02): the quick tunnel answers a bare 429 past 200 in-flight requests. The Worker turns it
// into a retryable RUNNER_BUSY tool error, keeps the runner (it is alive) and starts nothing.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";

const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const TUNNEL = "https://busy-tunnel.trycloudflare.com";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const calls = [];
globalThis.fetch = async (url) => {
  calls.push(String(url));
  if (String(url) === `${TUNNEL}/mcp`) return new Response("", { status: 429 });
  return new Response(null, { status: 204 });
};
const post = (env, body) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18" },
  body: JSON.stringify(body),
}), env, { waitUntil() {} });

test("tunnel 429 -> RUNNER_BUSY tool error; runner kept; nothing started", async () => {
  _resetMemory(); _resetSettings(); calls.length = 0;
  const env = { MCP_KEY, RUNNER_KEY: "runner-key-bbbbbbbbbbbbbbbb", MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), PROFILES: "off", AUDIT: "off", WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1" };
  env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "5", at: Date.now() }));
  const r = await post(env, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "list_commits", arguments: { owner: "o", repo: "r" } } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 8);
  assert.equal(j.result.isError, true);
  assert.match(j.result.content[0].text, /^RUNNER_BUSY \(retryable\): .*nothing was read or changed/);
  assert.ok(env.STATE.m.has("runner"), "runner registration kept");
  assert.equal(calls.filter((u) => u.includes("/dispatches")).length, 0, "no new runner started");
  const l = await (await post(env, { jsonrpc: "2.0", id: 9, method: "logging/setLevel", params: { level: "info" } })).json();
  assert.match(l.error.message, /^RUNNER_BUSY/, "non-tool requests get a JSON-RPC error");
});
