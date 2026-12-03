// #104: runner on a named tunnel, reached through a Workers VPC Service binding (RUNNER_VPC / RUNNER_VPC_H).
// Registration is refused unless GET /status through the binding answers for THIS run; afterwards every Worker ->
// runner request goes through the binding, never through fetch().
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { runnerFetch, vpcSelfTest, VPC_ORIGIN } from "../src/transport.js";

const RUNNER_KEY = "runner-key-dddddddddddddddd";
const MCP_KEY = "client-key-eeeeeeeeeeeeeeee";
const AUTH = ["Bear", "er ", MCP_KEY].join("");
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
// Fake VPC binding: a stand-in runner server answering /status and /mcp.
function binding(runId, { fail = false, status = 200 } = {}) {
  const seen = [];
  return {
    seen,
    async fetch(url, init = {}) {
      const u = new URL(url);
      seen.push({ url: String(url), key: new Headers(init.headers).get("x-runner-key"), method: init.method || "GET" });
      if (fail) throw new Error("Network connection lost");
      if (u.pathname === "/status") return Response.json({ idle_seconds: 0, run_id: runId, in_flight: 0 }, { status });
      if (u.pathname === "/mcp") {
        const msg = JSON.parse(init.body);
        return Response.json({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "via vpc" }], isError: false } });
      }
      return new Response("", { status: 404 });
    },
  };
}
const fetchCalls = [];
globalThis.fetch = async (url) => { fetchCalls.push(String(url)); return new Response(null, { status: 204 }); };
const baseEnv = (extra = {}) => ({ RUNNER_KEY, MCP_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), PROFILES: "off", AUDIT: "off", WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", ...extra });
const register = (env, body) => worker.fetch(new Request("https://w.example.workers.dev/runner/register", {
  method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify(body),
}), env, { waitUntil() {} });
const call = (env, id) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: AUTH, "mcp-protocol-version": "2025-06-18" },
  body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_commits", arguments: { owner: "o", repo: "r" } } }),
}), env, { waitUntil() {} });
const tools = [{ name: "list_commits", inputSchema: { type: "object" } }];

test("vpc runner registers after a self-test through the binding, then calls go through it", async () => {
  _resetMemory(); _resetSettings(); fetchCalls.length = 0;
  const vpc = binding("4711");
  const env = baseEnv({ RUNNER_VPC: vpc });
  const r = await register(env, { transport: "vpc", slot: "", run_id: "4711", role: "a", tools });
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal((await r.json()).transport, "vpc");
  const saved = JSON.parse(env.STATE.m.get("runner"));
  assert.deepEqual([saved.url, saved.transport, saved.slot, saved.run_id], ["vpc://default/4711", "vpc", "", "4711"]);
  assert.equal(vpc.seen[0].url, `${VPC_ORIGIN}/status`);
  assert.equal(vpc.seen[0].key, RUNNER_KEY);
  const j = await (await call(env, 3)).json();
  assert.equal(j.result.content[0].text, "via vpc");
  assert.ok(vpc.seen.some((s) => s.url === `${VPC_ORIGIN}/mcp` && s.method === "POST" && s.key === RUNNER_KEY));
  assert.equal(fetchCalls.filter((u) => !u.includes("api.github.com")).length, 0, "nothing went through public fetch");
  const h = await (await worker.fetch(new Request("https://w.example.workers.dev/health", { headers: { "x-runner-key": RUNNER_KEY } }), env, { waitUntil() {} })).json();
  assert.equal(h.runner_transport, "vpc");
  assert.deepEqual(h.vpc_bindings, { default: true, h: false });
  const w = await (await worker.fetch(new Request("https://w.example.workers.dev/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: AUTH, "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "wake_runner", arguments: {} } }),
  }), env, { waitUntil() {} })).json();
  assert.equal(w.result.content[0].text, "custom GitHub MCP runner is up (named tunnel via Workers VPC, slot default).");
});

test("slot h uses RUNNER_VPC_H", async () => {
  _resetMemory(); _resetSettings();
  const a = binding("1"), hb = binding("900");
  const env = baseEnv({ RUNNER_VPC: a, RUNNER_VPC_H: hb });
  const r = await register(env, { transport: "vpc", slot: "h", run_id: "900", tools });
  assert.equal(r.status, 200);
  assert.equal(hb.seen.length, 1);
  assert.equal(a.seen.length, 0);
  assert.equal(JSON.parse(env.STATE.m.get("runner")).url, "vpc://h/900");
});

test("refusals: no binding (409), binding unreachable or another run (502), split runner B, bad run id", async () => {
  _resetMemory(); _resetSettings();
  let env = baseEnv();
  let r = await register(env, { transport: "vpc", run_id: "1", tools });
  assert.equal(r.status, 409);
  let j = await r.json();
  assert.equal(j.vpc_unavailable, true);
  assert.match(j.error, /no Workers VPC binding for slot default/);
  assert.equal(env.STATE.m.has("runner"), false);

  env = baseEnv({ RUNNER_VPC: binding("1", { fail: true }) });
  r = await register(env, { transport: "vpc", run_id: "1", tools });
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /Network connection lost/);

  env = baseEnv({ RUNNER_VPC: binding("77") });
  r = await register(env, { transport: "vpc", run_id: "78", tools });
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /another runner run/);
  assert.equal(env.STATE.m.has("runner"), false);

  env = baseEnv({ RUNNER_VPC: binding("5") });
  r = await register(env, { transport: "vpc", run_id: "5", role: "b", tools });
  assert.equal(r.status, 400);
  r = await register(env, { transport: "vpc", run_id: "x5", tools });
  assert.equal(r.status, 400);
});

test("quick registration unchanged; a vpc runner that dies is forgotten and a new one woken", async () => {
  _resetMemory(); _resetSettings(); fetchCalls.length = 0;
  let env = baseEnv();
  let r = await register(env, { url: "https://calm-river-fox.trycloudflare.com", run_id: "10", tools });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).transport, "quick");
  assert.equal(JSON.parse(env.STATE.m.get("runner")).transport, undefined);

  _resetMemory(); _resetSettings(); fetchCalls.length = 0;
  const vpc = binding("20");
  env = baseEnv({ RUNNER_VPC: vpc });
  assert.equal((await register(env, { transport: "vpc", run_id: "20", tools })).status, 200);
  vpc.fetch = async () => { throw new Error("Network connection lost"); };
  const j = await (await call(env, 4)).json();
  assert.equal(j.result.isError, true);
  assert.match(j.result.content[0].text, /RUNNER_STARTING|starting/i);
  assert.equal(env.STATE.m.has("runner"), false, "dead vpc runner forgotten");
  assert.ok(fetchCalls.some((u) => u.includes("/dispatches")), "new runner started");
});

test("a slow call (524) on a vpc runner checks liveness through the binding and keeps the runner", async () => {
  _resetMemory(); _resetSettings(); fetchCalls.length = 0;
  const vpc = binding("30");
  const env = baseEnv({ RUNNER_VPC: vpc });
  assert.equal((await register(env, { transport: "vpc", run_id: "30", tools })).status, 200);
  const inner = vpc.fetch.bind(vpc);
  vpc.fetch = async (url, init) => (new URL(url).pathname === "/mcp" ? new Response("", { status: 524 }) : inner(url, init));
  const j = await (await call(env, 5)).json();
  assert.match(j.result.content[0].text, /^TIMEOUT \(retryable\)/);
  assert.ok(env.STATE.m.has("runner"), "alive runner kept (liveness asked through the binding)");
  assert.equal(vpc.seen.filter((s) => s.url === `${VPC_ORIGIN}/status`).length, 2, "register self-test + liveness check");
  assert.equal(fetchCalls.filter((u) => u.includes("/dispatches")).length, 0, "nothing started");
});

test("runnerFetch / vpcSelfTest units", async () => {
  const b = binding("3", { status: 500 });
  assert.equal((await vpcSelfTest({ RUNNER_VPC: b, RUNNER_KEY }, "", "3")).ok, false);
  await assert.rejects(runnerFetch({}, { transport: "vpc", slot: "h" }, "/status", {}), /slot h/);
  fetchCalls.length = 0;
  await runnerFetch({}, { url: "https://a-b.trycloudflare.com" }, "/status", {});
  assert.deepEqual(fetchCalls, ["https://a-b.trycloudflare.com/status"]);
});
