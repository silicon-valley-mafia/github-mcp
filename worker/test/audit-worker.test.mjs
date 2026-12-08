import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, auditEvent } from "../src/index.js";
import { keyId, _resetRate } from "../src/profiles.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const NEW = "client-key-nnnnnnnnnnnnnnnn";
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";

function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function setup(extra = {}) {
  _resetMemory(); _resetRate();
  return {
    MCP_KEY: KEY, RUNNER_KEY: "runner-key-xxxxxxxxxxxx", GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat",
    STATE: kv({ tools: { hash: "h", tools: [{ name: "get_me" }, { name: "create_or_update_file" }], at: 1 }, runner: { url: TUNNEL, run_id: "1", at: Date.now() } }),
    ...extra,
  };
}
let calls = [];
let auditStatus = 200;
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), headers: init.headers || {}, body: init.body });
  if (String(url).endsWith("/audit")) return new Response("{}", { status: auditStatus });
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ran" }] } }), { headers: { "content-type": "application/json" } });
};
const waits = [];
const ctx = { waitUntil(p) { waits.push(p); } };
async function rpc(env, key, name, args) {
  const r = await worker.fetch(new Request("https://x.workers.dev/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env, ctx);
  await Promise.all(waits.splice(0));
  return r.json();
}
const decode = (h) => JSON.parse(Buffer.from(h, "base64url").toString("utf8"));

test("allowed call: X-Audit carries who/what/where, never argument values", async () => {
  calls = []; auditStatus = 200;
  const env = setup();
  await rpc(env, KEY, "create_or_update_file", { owner: "o", repo: "r", branch: "b1", path: "docs/a.md", content: "SECRET-CONTENT", message: "m" });
  const fwd = calls.find((c) => c.url === `${TUNNEL}/mcp`);
  const evs = decode(fwd.headers["x-audit"]);
  assert.equal(evs.length, 1);
  const e = evs[0];
  assert.equal(e.decision, "allow");
  assert.equal(e.conn, await keyId(KEY));
  assert.equal(e.tool, "create_or_update_file");
  assert.equal(e.repo, "o/r");
  assert.equal(e.branch, "b1");
  assert.equal(e.path, "docs/a.md");
  assert.equal(e.effect, "write");
  assert.ok(!fwd.headers["x-audit"].includes("SECRET") && !JSON.stringify(e).includes("SECRET"));
  assert.ok(!JSON.stringify(e).includes(KEY));
});

test("refusal that cannot be delivered is kept and rides on the next forwarded call", async () => {
  calls = []; auditStatus = 500;
  const env = setup({ MCP_KEY: `${KEY},${NEW}` });
  await rpc(env, KEY, "get_me", {}); // seeds both as full
  const data = JSON.parse(env.STATE.m.get("profiles"));
  data.connections[await keyId(NEW)] = { tier: "read-only" };
  env.STATE.m.set("profiles", JSON.stringify(data));
  const denied = await rpc(env, NEW, "create_or_update_file", { owner: "o", repo: "r", path: "x" });
  assert.match(denied.result.content[0].text, /PERMISSION_DENIED/);
  assert.ok(calls.some((c) => c.url.endsWith("/audit")), "tried to deliver at once");
  auditStatus = 200;
  calls = [];
  await rpc(env, NEW, "get_me", {});
  const evs = decode(calls.find((c) => c.url.endsWith("/mcp")).headers["x-audit"]);
  assert.deepEqual(evs.map((e) => e.decision), ["deny", "allow"]);
  assert.equal(evs[0].code, "tier_too_low");
});

test("AUDIT=off: no header, no audit posts", async () => {
  calls = []; auditStatus = 200;
  const env = setup({ AUDIT: "off" });
  await rpc(env, KEY, "get_me", {});
  assert.equal(calls.filter((c) => c.url.endsWith("/audit")).length, 0);
  assert.equal(calls.find((c) => c.url.endsWith("/mcp")).headers["x-audit"], undefined);
});

test("PROFILES=off still audits allowed calls (code profiles_off)", async () => {
  calls = [];
  const env = setup({ PROFILES: "off" });
  await rpc(env, KEY, "get_me", {});
  const evs = decode(calls.find((c) => c.url.endsWith("/mcp")).headers["x-audit"]);
  assert.equal(evs[0].code, "profiles_off");
});

test("auditEvent takes the first path of commit_files-style calls and clips long values", () => {
  const e = auditEvent("abc", "commit_files", { owner: "o", repo: "r", files: [{ path: "p/1.txt", text: "x" }], branch: "z".repeat(500) }, "allow", "ok");
  assert.equal(e.path, "p/1.txt");
  assert.equal(e.branch.length, 120);
});

test("#171: x-mcp-test: 1 labels the audit event test:1; without it no label", async () => {
  calls = []; auditStatus = 200;
  const env = setup();
  const r = await worker.fetch(new Request("https://x.workers.dev/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + KEY, "x-mcp-test": "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_me", arguments: {} } }),
  }), env, ctx);
  await Promise.all(waits.splice(0)); await r.text();
  let evs = decode(calls.find((c) => c.url === `${TUNNEL}/mcp`).headers["x-audit"]);
  assert.equal(evs.at(-1).test, "1");
  calls = [];
  await rpc(env, KEY, "get_me", {});
  evs = decode(calls.find((c) => c.url === `${TUNNEL}/mcp`).headers["x-audit"]);
  assert.equal(evs.at(-1).test, undefined);
});
