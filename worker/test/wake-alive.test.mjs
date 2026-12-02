import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";

// wake_runner checks that a registered runner really answers before saying "up" (live 2026-12-02: after a cancelled
// run, its stale registration made wake_runner say "up" while every other call got RUNNER_STARTING).
const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const TUNNEL = "https://stale-tunnel-name.trycloudflare.com";

function kv() {
  const m = new Map();
  return {
    m,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
  };
}
function setup() {
  _resetMemory();
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "example-owner/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", PROFILES: "off", AUDIT: "off" };
  return { env, ctx: { waitUntil() {} } };
}
const calls = [];
function mockFetch(status) {
  calls.length = 0;
  let n = 0;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET" });
    if (String(url).endsWith("/status")) {
      const s = status(n++);
      if (s === "throw") throw new TypeError("fetch failed");
      return new Response("ok", { status: s });
    }
    if (String(url).includes("/dispatches")) return new Response(null, { status: 204 });
    return new Response("unexpected", { status: 500 });
  };
}
const wakeCall = (env, ctx) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wake_runner", arguments: {} } }),
}), env, ctx).then((r) => r.json());
const reg = (env) => env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "9", at: Date.now() - 60000 }));
const dispatches = () => calls.filter((c) => c.url.includes("/dispatches")).length;

test("wake_runner: a live registered runner -> up, nothing started", async () => {
  const { env, ctx } = setup();
  await reg(env);
  mockFetch(() => 200);
  const j = await wakeCall(env, ctx);
  assert.match(j.result.content[0].text, /runner is up/);
  assert.equal(j.result.isError, false);
  assert.equal(dispatches(), 0);
  assert.ok(env.STATE.m.has("runner"));
});

test("wake_runner: a stale registration (runner gone) is forgotten and a new runner is started", async () => {
  const { env, ctx } = setup();
  await reg(env);
  mockFetch(() => "throw");
  const j = await wakeCall(env, ctx);
  assert.doesNotMatch(j.result.content[0].text, /runner is up/);
  assert.match(j.result.content[0].text, /starting/i);
  assert.equal(calls.filter((c) => c.url.endsWith("/status")).length, 2, "checked twice");
  assert.equal(dispatches(), 1, "a new runner was started");
  assert.equal(env.STATE.m.has("runner"), false, "stale record removed");
});

test("wake_runner: a dead tunnel answering 530 counts as gone", async () => {
  const { env, ctx } = setup();
  await reg(env);
  mockFetch(() => 530);
  const j = await wakeCall(env, ctx);
  assert.doesNotMatch(j.result.content[0].text, /runner is up/);
  assert.equal(dispatches(), 1);
});

test("wake_runner: one failed check followed by a good one keeps the runner (no spare start)", async () => {
  const { env, ctx } = setup();
  await reg(env);
  mockFetch((n) => (n === 0 ? "throw" : 200));
  const j = await wakeCall(env, ctx);
  assert.match(j.result.content[0].text, /runner is up/);
  assert.equal(dispatches(), 0);
  assert.ok(env.STATE.m.has("runner"));
});
