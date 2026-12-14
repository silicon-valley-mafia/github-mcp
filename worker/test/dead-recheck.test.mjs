// Live 2026-12-09 07:43 UTC: one failed forward made the Worker drop a healthy runner, which then sat idle for 15 min
// while 4 wake runs queued behind it. The Worker now asks the runner (/status) before dropping it.
import test from "node:test";
import assert from "node:assert/strict";
import { keyId } from "../src/profiles.js";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";

const MCP_KEY = "client-key-xxxxxxxxxxxxxxxx";
const TUNNEL = "https://dead-recheck-tunnel.trycloudflare.com";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
let dispatches = 0;
let statusCode = 200;
let mcpStatus = 502;
let mcpThrow = false;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes("/dispatches")) { dispatches++; return new Response(null, { status: 204 }); }
  if (u === `${TUNNEL}/status`) return new Response(JSON.stringify({ ok: true }), { status: statusCode });
  if (u === `${TUNNEL}/mcp`) { if (mcpThrow) throw new Error("Network connection lost"); return new Response("bad gateway", { status: mcpStatus }); }
  return new Response(null, { status: 204 });
};
async function setup() {
  _resetMemory(); _resetSettings();
  dispatches = 0;
  const env = { MCP_KEY, RUNNER_KEY: "runner-key-zzzzzzzzzzzzzzzz", MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "off" };
  env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now(), caps: ["unwrap"] }));
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "x", connections: { [await keyId(MCP_KEY)]: { tier: "full" } } }));
  return env;
}
const call = (env, name, args) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } }),
}), env, { waitUntil() {} });

test("a 502 from a runner that still answers /status: runner kept, no new run, clear retryable text", async () => {
  const env = await setup();
  statusCode = 200; mcpStatus = 502;
  const r = await (await call(env, "list_files", { owner: "o", repo: "r" })).json();
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /^RUNNER_BUSY \(retryable\): list_files did not get through.*Nothing was changed/);
  assert.equal(dispatches, 0, "no replacement runner");
  assert.equal(JSON.parse(env.STATE.m.get("runner")).run_id, "7", "registration kept");
  const w = await (await call(env, "commit_files", { owner: "o", repo: "r", branch: "main", message: "m", files: [{ path: "a", text: "x" }] })).json();
  assert.match(w.result.content[0].text, /^OUTCOME_UNKNOWN \(verify before retrying\): commit_files/, "a write never claims nothing changed");
  assert.equal(dispatches, 0);
});

test("a 502 and /status also failing: runner dropped and a new one started (as before)", async () => {
  const env = await setup();
  statusCode = 530; mcpStatus = 502;
  const r = await (await call(env, "list_files", { owner: "o", repo: "r" })).json();
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /RUNNER_STARTING/);
  assert.equal(dispatches, 1);
  assert.equal(env.STATE.m.get("runner"), undefined, "registration removed");
});

// TODO 376b M2c (gaOA01): a write whose reply was lost while the runner died must not be told "nothing changed".
const write = { owner: "o", repo: "r", branch: "main", message: "m", files: [{ path: "a", text: "x" }] };
test("runner dead after a write: 502 or a dropped connection = OUTCOME_UNKNOWN (a new runner still starts); 530 = RUNNER_STARTING", async () => {
  for (const [st, thr] of [[502, false], [503, false], [200, true]]) {
    const env = await setup();
    statusCode = 530; mcpStatus = st; mcpThrow = thr;
    try {
      const w = await (await call(env, "commit_files", write)).json();
      assert.equal(w.result.isError, true);
      assert.match(w.result.content[0].text, /^OUTCOME_UNKNOWN \(verify before retrying\): commit_files lost its reply.*A new runner is starting/, `${st}/${thr}`);
      assert.doesNotMatch(w.result.content[0].text, /nothing was read or changed/i);
      assert.equal(dispatches, 1, "replacement still started");
      assert.equal(env.STATE.m.get("runner"), undefined);
    } finally { mcpThrow = false; }
  }
  const env = await setup();
  statusCode = 530; mcpStatus = 530;
  const w = await (await call(env, "commit_files", write)).json();
  assert.match(w.result.content[0].text, /RUNNER_STARTING/, "530: the tunnel never reached the runner");
  const env2 = await setup();
  statusCode = 530; mcpThrow = true;
  try {
    const r = await (await call(env2, "list_files", { owner: "o", repo: "r" })).json();
    assert.match(r.result.content[0].text, /RUNNER_STARTING/, "reads keep the old text");
  } finally { mcpThrow = false; }
});
