import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { keyId, _resetRate, normalizeProfile } from "../src/profiles.js";
import { compactList, searchTools, unwrapCall, listingMode, DEFAULT_CORE, COMPACT_MAX } from "../src/listing.js";

const KEY_A = "client-key-aaaaaaaaaaaaaaaa";
const KEY_NEW = "client-key-nnnnnnnnnnnnnnnn";
// 150 tools like the live server: the core names + many extra official ones.
const EXTRA = Array.from({ length: 115 }, (_, i) => `list_thing_${String(i).padStart(3, "0")}`);
const TOOLS = [...DEFAULT_CORE.filter((n) => n !== "wake_runner"), ...EXTRA, "delete_repository", "actions_cleanup", "get_job_logs"]
  .map((name) => ({ name, description: name === "get_job_logs" ? "Get logs for GitHub Actions workflow jobs" : `tool ${name}`,
    inputSchema: { type: "object", properties: { x: { type: "string" } } } }));

function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function setup(extra = {}) {
  _resetMemory(); _resetRate(); _resetSettings();
  return {
    MCP_KEY: KEY_A, RUNNER_KEY: "runner-key-xxxxxxxxxxxx", GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", AUDIT: "off",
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
const mcpBodies = () => forwarded.filter((f) => f.url.endsWith("/mcp")).map((f) => JSON.parse(f.body));
async function setProfile(env, key, p) {
  const data = JSON.parse(env.STATE.m.get("profiles") || "{\"version\":1,\"connections\":{}}");
  data.connections[await keyId(key)] = p;
  env.STATE.m.set("profiles", JSON.stringify(data));
}

test("default (full): everything listed, no dispatchers", async () => {
  const env = setup();
  const n = names(await rpc(env, KEY_A, "tools/list"));
  assert.equal(n.length, TOOLS.length + 1);
  assert.ok(!n.includes("github_call") && !n.includes("github_tools"));
});

test("TOOL_LISTING=compact: <= 40 listed, core + both dispatchers, hidden names in github_call", async () => {
  const env = setup({ TOOL_LISTING: "compact" });
  const res = await rpc(env, KEY_A, "tools/list");
  const n = names(res);
  assert.ok(n.length <= COMPACT_MAX, `${n.length}`);
  for (const c of ["server_info", "wake_runner", "gh_run", "github_api", "get_file_contents", "github_tools", "github_call"]) assert.ok(n.includes(c), c);
  assert.ok(!n.includes("list_thing_000") && !n.includes("get_job_logs"));
  const call = res.result.tools.find((t) => t.name === "github_call");
  assert.match(call.description, /Not listed \(118\): .*get_job_logs/);
});

test("per-connection listing wins over TOOL_LISTING (both ways)", async () => {
  const env = setup({ TOOL_LISTING: "compact" });
  await rpc(env, KEY_A, "tools/list");
  await setProfile(env, KEY_A, { tier: "full", listing: "full" });
  assert.equal(names(await rpc(env, KEY_A, "tools/list")).length, TOOLS.length + 1);
  env.TOOL_LISTING = undefined;
  await setProfile(env, KEY_A, { tier: "full", listing: "compact" });
  assert.ok(names(await rpc(env, KEY_A, "tools/list")).length <= COMPACT_MAX);
});

test("github_tools searches and returns schemas without the runner", async () => {
  const env = setup({ TOOL_LISTING: "compact" });
  forwarded = [];
  const r = await rpc(env, KEY_A, "tools/call", { name: "github_tools", arguments: { query: "actions logs" } });
  const j = JSON.parse(r.result.content[0].text);
  assert.deepEqual(j.tools.map((t) => t.name), ["get_job_logs"]);
  const s = JSON.parse((await rpc(env, KEY_A, "tools/call", { name: "github_tools", arguments: { names: ["get_job_logs", "nope"] } })).result.content[0].text);
  assert.deepEqual(s.tools[0].inputSchema.properties.x, { type: "string" });
  assert.deepEqual(s.not_found, ["nope"]);
  assert.equal(mcpBodies().length, 0);
});

test("github_call forwards the INNER call, byte-for-byte arguments", async () => {
  const env = setup({ TOOL_LISTING: "compact" });
  forwarded = [];
  const r = await rpc(env, KEY_A, "tools/call", { name: "github_call", arguments: { name: "get_job_logs", arguments: { job_id: 7, x: "é" } } });
  assert.equal(r.result.content[0].text, "ran");
  const b = mcpBodies()[0];
  assert.equal(b.method, "tools/call");
  assert.equal(b.params.name, "get_job_logs");
  assert.deepEqual(b.params.arguments, { job_id: 7, x: "é" });
});

test("github_call obeys the INNER tool's permissions; github_tools hides what the connection can't see", async () => {
  const env = setup({ TOOL_LISTING: "compact" });
  await rpc(env, KEY_A, "tools/list"); // seeds A as full
  env.MCP_KEY = `${KEY_A},${KEY_NEW}`; // NEW = read-only
  forwarded = [];
  const r = await rpc(env, KEY_NEW, "tools/call", { name: "github_call", arguments: { name: "delete_repository", arguments: { owner: "o", repo: "r" } } });
  assert.match(r.result.content[0].text, /^PERMISSION_DENIED \(tier_too_low/);
  assert.equal(mcpBodies().length, 0);
  const s = JSON.parse((await rpc(env, KEY_NEW, "tools/call", { name: "github_tools", arguments: { query: "delete" } })).result.content[0].text);
  assert.equal(s.tools.length, 0);
  const n = names(await rpc(env, KEY_NEW, "tools/list"));
  assert.ok(n.includes("github_call") && n.includes("github_tools"), "dispatchers listed even for read-only");
  assert.ok(!n.includes("commit_files"));
});

test("github_call refuses nesting and bad arguments", async () => {
  const env = setup();
  for (const a of [{}, { name: "github_call", arguments: {} }, { name: "github_tools" }, { name: "x", arguments: [1] }]) {
    forwarded = [];
    const r = await rpc(env, KEY_A, "tools/call", { name: "github_call", arguments: a });
    assert.equal(r.result.isError, true, JSON.stringify(a));
    assert.match(r.result.content[0].text, /^github_call: /);
    assert.equal(mcpBodies().length, 0);
  }
});

test("pure helpers", () => {
  assert.equal(listingMode({}), "full");
  assert.equal(listingMode({ TOOL_LISTING: "COMPACT" }), "compact");
  assert.equal(listingMode({ TOOL_LISTING: "weird" }), "full");
  assert.equal(listingMode({ TOOL_LISTING: "compact" }, { listing: "full" }), "full");
  assert.equal(listingMode({ TOOL_LISTING: "compact" }, { listing: "" }), "compact");
  assert.equal(normalizeProfile({ listing: "Compact" }).listing, "compact");
  assert.equal(normalizeProfile({ listing: "bogus" }).listing, "");
  // few tools: nothing hidden -> no dispatchers
  assert.deepEqual(compactList([{ name: "server_info" }]).map((t) => t.name), ["server_info"]);
  // too many core names still capped at COMPACT_MAX, overflow reachable through github_call
  const many = Array.from({ length: 60 }, (_, i) => ({ name: `c${i}` }));
  const out = compactList(many, many.map((t) => t.name));
  assert.equal(out.length, COMPACT_MAX);
  assert.match(out[out.length - 1].description, /Not listed \(22\)/);
  assert.equal(unwrapCall({ arguments: { name: " get_me " } }).params.name, "get_me");
  assert.equal(searchTools([{ name: "a_b", description: "" }], { query: "a b" }).total, 1);
  assert.equal(searchTools([{ name: "github_call", description: "run" }], { query: "" }).total, 0, "dispatchers never list themselves");
});

test("TOOL_LISTING is a runtime setting (validated)", async () => {
  const env = setup();
  const control = (values) => worker.fetch(new Request("https://x.workers.dev/admin/control", {
    method: "POST", headers: { "content-type": "application/json", "x-runner-key": env.RUNNER_KEY },
    body: JSON.stringify({ action: "settings", values }) }), env, { waitUntil() {} });
  assert.equal((await control({ TOOL_LISTING: "tiny" })).status, 400);
  assert.equal((await control({ TOOL_LISTING: "compact" })).status, 200);
  assert.ok(names(await rpc(env, KEY_A, "tools/list")).length <= COMPACT_MAX);
  // a sender that doesn't know TOOL_LISTING (deploy.yml) keeps it
  assert.equal((await control({ DEFAULT_TIER: "read-only", PROFILES: "", AUDIT: "off", MCP_ALLOWED_ORIGINS: "" })).status, 200);
  assert.ok(names(await rpc(env, KEY_A, "tools/list")).length <= COMPACT_MAX, "kept after a partial settings update");
  await control({ TOOL_LISTING: "" });
  assert.equal(names(await rpc(env, KEY_A, "tools/list")).length, TOOLS.length + 1);
});
