import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { keyId, _resetRate } from "../src/profiles.js";

const KEY_A = "client-key-aaaaaaaaaaaaaaaa";
const KEY_B = "client-key-bbbbbbbbbbbbbbbb";
const KEY_NEW = "client-key-nnnnnnnnnnnnnnnn";
const TOOLS = [{ name: "get_me" }, { name: "commit_files" }, { name: "delete_branch" }, { name: "list_files" }];

function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function setup(extra = {}) {
  _resetMemory(); _resetRate();
  return {
    MCP_KEY: `${KEY_A},${KEY_B}`, RUNNER_KEY: "runner-key-xxxxxxxxxxxx", GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", TOOL_LISTING: "full", TOOL_LISTING: "full",
    STATE: kv({ tools: { hash: "h", tools: TOOLS, at: 1 }, runner: { url: "https://quiet-marble-otter.trycloudflare.com", run_id: "1", at: Date.now() } }),
    ...extra,
  };
}
let forwarded = [];
globalThis.fetch = async (url, init) => {
  forwarded.push({ url: String(url), body: init && init.body });
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ran" }] } }), { headers: { "content-type": "application/json" } });
};
async function rpc(env, key, method, params) {
  const r = await worker.fetch(new Request("https://x.workers.dev/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), env, { waitUntil() {} });
  return r.json();
}
const names = (res) => res.result.tools.map((t) => t.name);

test("keys that existed when profiles shipped are seeded full; tools/list carries annotations", async () => {
  const env = setup();
  const res = await rpc(env, KEY_A, "tools/list");
  assert.deepEqual(names(res).sort(), ["commit_files", "delete_branch", "get_me", "list_files", "wake_runner"]);
  const getMe = res.result.tools.find((t) => t.name === "get_me");
  assert.equal(getMe.annotations.readOnlyHint, true);
  const stored = JSON.parse(env.STATE.m.get("profiles"));
  assert.equal(stored.connections[await keyId(KEY_B)].tier, "full");
  assert.equal(stored.connections[await keyId(KEY_A)].tier, "full");
});

test("a key added later is read-only: sees and runs only reads, writes are refused before the runner", async () => {
  const env = setup();
  await rpc(env, KEY_A, "tools/list"); // seeds A and B
  env.MCP_KEY = `${KEY_A},${KEY_B},${KEY_NEW}`;
  const list = await rpc(env, KEY_NEW, "tools/list");
  assert.deepEqual(names(list).sort(), ["get_me", "list_files", "wake_runner"]);
  forwarded = [];
  const denied = await rpc(env, KEY_NEW, "tools/call", { name: "commit_files", arguments: { owner: "o", repo: "r", branch: "main", files: [] } });
  assert.equal(denied.result.isError, true);
  assert.match(denied.result.content[0].text, /^PERMISSION_DENIED \(tier_too_low/);
  await new Promise((r) => setTimeout(r, 5));
  const mcp = () => forwarded.filter((f) => f.url.endsWith("/mcp"));
  assert.equal(mcp().length, 0, "refused calls must not reach the runner's tools");
  const audits = forwarded.filter((f) => f.url.endsWith("/audit"));
  assert.equal(audits.length, 1, "the refusal is reported to the runner's audit endpoint");
  const ev = JSON.parse(audits[0].body).events[0];
  assert.equal(ev.decision, "deny");
  assert.equal(ev.code, "tier_too_low");
  assert.equal(ev.repo, "o/r");
  const ok = await rpc(env, KEY_NEW, "tools/call", { name: "get_me", arguments: {} });
  assert.equal(ok.result.content[0].text, "ran");
  assert.equal(mcp().length, 1);
});

test("admin changes in the store apply on the next call (raise to read-write, disable)", async () => {
  const env = setup();
  await rpc(env, KEY_A, "tools/list");
  env.MCP_KEY += `,${KEY_NEW}`;
  const data = JSON.parse(env.STATE.m.get("profiles"));
  data.connections[await keyId(KEY_NEW)] = { tier: "read-write" };
  env.STATE.m.set("profiles", JSON.stringify(data));
  assert.ok(names(await rpc(env, KEY_NEW, "tools/list")).includes("commit_files"));
  data.connections[await keyId(KEY_NEW)] = { tier: "full", enabled: false };
  env.STATE.m.set("profiles", JSON.stringify(data));
  const off = await rpc(env, KEY_NEW, "tools/call", { name: "get_me", arguments: {} });
  assert.match(off.result.content[0].text, /connection_disabled/);
});

test("calls_per_minute limit answers RATE_LIMITED", async () => {
  const env = setup();
  await rpc(env, KEY_A, "tools/list");
  const data = JSON.parse(env.STATE.m.get("profiles"));
  data.connections[await keyId(KEY_A)] = { tier: "full", calls_per_minute: 1 };
  env.STATE.m.set("profiles", JSON.stringify(data));
  await rpc(env, KEY_A, "tools/call", { name: "get_me", arguments: {} });
  const second = await rpc(env, KEY_A, "tools/call", { name: "get_me", arguments: {} });
  assert.match(second.result.content[0].text, /^RATE_LIMITED/);
});

test("PROFILES=off is a full rollback: no filtering, no checks, no seeding", async () => {
  const env = setup({ PROFILES: "off", MCP_KEY: KEY_NEW });
  assert.equal(names(await rpc(env, KEY_NEW, "tools/list")).length, 5);
  const r = await rpc(env, KEY_NEW, "tools/call", { name: "delete_branch", arguments: {} });
  assert.equal(r.result.content[0].text, "ran");
  assert.equal(env.STATE.m.has("profiles"), false);
});
