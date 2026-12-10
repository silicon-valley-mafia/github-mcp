import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, traceIdOf } from "../src/index.js";
import { _resetRate } from "../src/profiles.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";
const TID = "4bf92f3577b34da6a3ce929d0e0e4736";
const TP = `00-${TID}-00f067aa0ba902b7-01`;

function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function setup() {
  _resetMemory(); _resetRate();
  return {
    MCP_KEY: KEY, RUNNER_KEY: "runner-key-xxxxxxxxxxxx", GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat",
    STATE: kv({ tools: { hash: "h", tools: [{ name: "get_me" }], at: 1 }, runner: { url: TUNNEL, run_id: "1", at: Date.now() } }),
  };
}
let calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), headers: init.headers || {}, body: init.body });
  if (String(url).endsWith("/audit")) return new Response("{}", { status: 200 });
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ran" }] } }), { headers: { "content-type": "application/json" } });
};
const waits = [];
const ctx = { waitUntil(p) { waits.push(p); } };
async function rpc(env, params, headers = {}) {
  const r = await worker.fetch(new Request("https://x.workers.dev/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + KEY, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
  }), env, ctx);
  await Promise.all(waits.splice(0));
  return r.json();
}
const decode = (h) => JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
const lastAudit = () => decode(calls.filter((c) => c.url === `${TUNNEL}/mcp`).pop().headers["x-audit"]);

test("traceIdOf: W3C traceparent -> trace id; malformed / zero / ff ignored; first valid source wins", () => {
  assert.equal(traceIdOf(TP), TID);
  assert.equal(traceIdOf(TP.toUpperCase()), TID, "upper case accepted, stored lower");
  assert.equal(traceIdOf(` ${TP} `), TID);
  assert.equal(traceIdOf(`01-${TID}-00f067aa0ba902b7-01-future`), TID, "a later version may add fields");
  assert.equal(traceIdOf(`00-${TID}-00f067aa0ba902b7-01-extra`), undefined, "version 00 has exactly 4 fields");
  assert.equal(traceIdOf(`ff-${TID}-00f067aa0ba902b7-01`), undefined);
  assert.equal(traceIdOf(`00-${"0".repeat(32)}-00f067aa0ba902b7-01`), undefined);
  assert.equal(traceIdOf(`00-${TID}-${"0".repeat(16)}-01`), undefined);
  assert.equal(traceIdOf("00-xyz-00f067aa0ba902b7-01"), undefined);
  assert.equal(traceIdOf(undefined, null, 42, "nope", TP), TID);
  assert.equal(traceIdOf("x".repeat(300)), undefined);
  assert.equal(traceIdOf(), undefined);
});

test("allowed call: _meta.traceparent becomes trace on the X-Audit line", async () => {
  calls = [];
  const env = setup();
  await rpc(env, { name: "get_me", arguments: {}, _meta: { traceparent: TP } });
  const evs = lastAudit();
  assert.equal(evs.at(-1).trace, TID);
  assert.ok(!JSON.stringify(evs).includes("00f067aa0ba902b7"), "span id is not kept");
});

test("traceparent HTTP header works too; no trace context -> no trace field", async () => {
  calls = [];
  const env = setup();
  await rpc(env, { name: "get_me", arguments: {} }, { traceparent: TP });
  assert.equal(lastAudit().at(-1).trace, TID);
  await rpc(env, { name: "get_me", arguments: {} });
  assert.equal(lastAudit().at(-1).trace, undefined);
  await rpc(env, { name: "get_me", arguments: {}, _meta: { traceparent: "garbage" } });
  assert.equal(lastAudit().at(-1).trace, undefined);
});

test("github prefix tool: the outer call's traceparent is kept", async () => {
  calls = [];
  const env = setup();
  await rpc(env, { name: "github", arguments: { tool: "get_me", arguments: {} }, _meta: { traceparent: TP } });
  const ev = lastAudit().at(-1);
  assert.equal(ev.tool, "get_me");
  assert.equal(ev.trace, TID);
});
