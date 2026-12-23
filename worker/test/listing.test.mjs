import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { keyId, _resetRate, normalizeProfile } from "../src/profiles.js";
import { compactList, prefixList, searchTools, unwrapCall, unwrapPrefix, listingMode, DEFAULT_CORE, PREFIX_CORE, COMPACT_MAX, DEFAULT_LISTED, parseListed, listedExtras } from "../src/listing.js";

const KEY_A = "client-key-aaaaaaaaaaaaaaaa";
const KEY_NEW = "client-key-nnnnnnnnnnnnnnnn";
// ~155 tools like the live server: both core sets + many extra official ones.
const EXTRA = Array.from({ length: 115 }, (_, i) => `list_thing_${String(i).padStart(3, "0")}`);
const CORE_NAMES = [...new Set([...DEFAULT_CORE, ...PREFIX_CORE, ...DEFAULT_LISTED])].filter((n) => n !== "wake_runner");
const TOOLS = [...CORE_NAMES, ...EXTRA, "get_job_logs"]
  .map((name) => ({ name, description: name === "get_job_logs" ? "Get logs for GitHub Actions workflow jobs" : `tool ${name}`,
    inputSchema: { type: "object", properties: { x: { type: "string" } } } }));
const ALL = TOOLS.length + 1; // + wake_runner (added by the Worker)

test("dispatchers name every unlisted visible tool, including compact overflow, without prose", () => {
  const visible = TOOLS.filter(t => t.name !== EXTRA[7]);
  for (const [list, name, core] of [[prefixList, "github", PREFIX_CORE],
      [compactList, "github_call", DEFAULT_CORE], [compactList, "github_call", EXTRA]]) {
    const out = list(visible, core);
    const shown = new Set(out.map(t => t.name));
    const expected = visible.map(t => t.name).filter(n => !shown.has(n));
    assert.ok(expected.length > 8);
    const text = out.find(t => t.name === name).description;
    assert.ok(text.endsWith(`(${expected.length}): ${expected.join(", ")}.`));
    assert.ok(!text.includes(EXTRA[7]));
  }
});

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
const text = (r) => r.result.content[0].text;

// ---- prefix (default, #102) ----

test("default (prefix): only mandatory + advantage tools + the one `github` prefix tool", async () => {
  const env = setup();
  const res = await rpc(env, KEY_A, "tools/list");
  const n = names(res);
  assert.deepEqual(n.slice().sort(), [...PREFIX_CORE, ...DEFAULT_LISTED, "github"].sort());
  for (const gone of ["get_file_contents", "github_api", "gh_run", "git_run", "github_call", "github_tools", "create_pull_request"]) assert.ok(!n.includes(gone), gone);
  const g = res.result.tools.find((t) => t.name === "github");
  assert.equal(g.name, n[n.length - 1], "prefix tool listed last");
  assert.match(g.description, new RegExp(`Reachable tools \\(${ALL - PREFIX_CORE.length - DEFAULT_LISTED.length}\\): .*get_job_logs`));
  assert.match(g.description, /github_api.*gh_run|gh_run.*github_api/s);
});

test("github {tool, arguments} forwards the INNER call byte-for-byte", async () => {
  const env = setup();
  forwarded = [];
  const r = await rpc(env, KEY_A, "tools/call", { name: "github", arguments: { tool: "get_job_logs", arguments: { job_id: 7, x: "é" } } });
  assert.equal(text(r), "ran");
  const b = mcpBodies()[0];
  assert.equal(b.params.name, "get_job_logs");
  assert.deepEqual(b.params.arguments, { job_id: 7, x: "é" });
});

test("github {api} -> github_api, {gh} -> gh_run, and their own checks still apply", async () => {
  const env = setup();
  forwarded = [];
  assert.equal(text(await rpc(env, KEY_A, "tools/call", { name: "github", arguments: { api: { method: "GET", path: "/repos/o/r/releases" } } })), "ran");
  assert.equal(text(await rpc(env, KEY_A, "tools/call", { name: "github", arguments: { gh: { owner: "o", repo: "r", args: ["release", "list"] } } })), "ran");
  const [a, g] = mcpBodies();
  assert.deepEqual([a.params.name, a.params.arguments], ["github_api", { method: "GET", path: "/repos/o/r/releases" }]);
  assert.deepEqual([g.params.name, g.params.arguments], ["gh_run", { owner: "o", repo: "r", args: ["release", "list"] }]);
  // gh_run's own argument check runs on the unwrapped call (no owner/repo -> refused, nothing forwarded)
  forwarded = [];
  const r = await rpc(env, KEY_A, "tools/call", { name: "github", arguments: { gh: { args: ["pr", "list"] } } });
  assert.match(text(r), /^PERMISSION_DENIED \(bad_arguments.*gh_run: owner and repo are required/);
  assert.equal(mcpBodies().length, 0);
});

test("github {find} / {schema} are answered by the Worker (no runner call)", async () => {
  const env = setup();
  forwarded = [];
  const f = JSON.parse(text(await rpc(env, KEY_A, "tools/call", { name: "github", arguments: { find: "actions logs" } })));
  assert.deepEqual(f.tools.map((t) => t.name), ["get_job_logs"]);
  assert.match(f.next, /github \{schema/);
  const s = JSON.parse(text(await rpc(env, KEY_A, "tools/call", { name: "github", arguments: { schema: ["get_job_logs", "nope"] } })));
  assert.deepEqual(s.tools[0].inputSchema.properties.x, { type: "string" });
  assert.deepEqual(s.not_found, ["nope"]);
  const lim = JSON.parse(text(await rpc(env, KEY_A, "tools/call", { name: "github", arguments: { find: "list thing", limit: 3 } })));
  assert.equal(lim.tools.length, 3);
  assert.equal(mcpBodies().length, 0);
});

test("github obeys the INNER tool's permissions; read-only still sees `github`, find hides what it can't use", async () => {
  const env = setup();
  await rpc(env, KEY_A, "tools/list"); // seeds A as full
  env.MCP_KEY = `${KEY_A},${KEY_NEW}`; // NEW = read-only
  forwarded = [];
  const r = await rpc(env, KEY_NEW, "tools/call", { name: "github", arguments: { tool: "delete_repository", arguments: { owner: "o", repo: "r" } } });
  assert.match(text(r), /^PERMISSION_DENIED \(tier_too_low/);
  assert.equal(mcpBodies().length, 0);
  const s = JSON.parse(text(await rpc(env, KEY_NEW, "tools/call", { name: "github", arguments: { find: "delete" } })));
  assert.equal(s.tools.length, 0);
  const n = names(await rpc(env, KEY_NEW, "tools/list"));
  assert.ok(n.includes("github"), "prefix tool listed even for read-only");
  assert.ok(!n.includes("commit_files"));
});

test("github refuses bad shapes, nesting, and nothing is forwarded", async () => {
  const env = setup();
  const bad = [{}, { tool: "a", api: {} }, { tool: "github" }, { tool: "github_call" }, { tool: "x", arguments: [1] },
    { api: "GET /x" }, { gh: "pr list" }, { gh: ["pr", "list"] }, { find: 3 }, { schema: [] }, { api: {}, arguments: {} }, { tool: "x", limit: 2 }, { tool: "  " }];
  for (const a of bad) {
    forwarded = [];
    const r = await rpc(env, KEY_A, "tools/call", { name: "github", arguments: a });
    assert.equal(r.result.isError, true, JSON.stringify(a));
    assert.match(text(r), /^github: .*Nothing was read or changed\.$/, JSON.stringify(a));
    assert.equal(mcpBodies().length, 0, JSON.stringify(a));
  }
});

test("old dispatchers stay callable in prefix mode (aliases for older clients)", async () => {
  const env = setup();
  forwarded = [];
  assert.equal(text(await rpc(env, KEY_A, "tools/call", { name: "github_call", arguments: { name: "get_job_logs", arguments: {} } })), "ran");
  const s = JSON.parse(text(await rpc(env, KEY_A, "tools/call", { name: "github_tools", arguments: { query: "actions logs" } })));
  assert.equal(s.total, 1);
  assert.equal(text(await rpc(env, KEY_A, "tools/call", { name: "commit_files", arguments: {} })), "ran", "listed tools by own name");
  assert.equal(text(await rpc(env, KEY_A, "tools/call", { name: "list_issues", arguments: {} })), "ran", "hidden tools by own name");
});

// ---- compact / full (opt-in) ----

test("TOOL_LISTING=compact: <= 40 listed, core + both dispatchers, hidden names in github_call", async () => {
  const env = setup({ TOOL_LISTING: "compact" });
  const res = await rpc(env, KEY_A, "tools/list");
  const n = names(res);
  assert.ok(n.length <= COMPACT_MAX, `${n.length}`);
  for (const c of ["server_info", "wake_runner", "gh_run", "github_api", "get_file_contents", "github_tools", "github_call"]) assert.ok(n.includes(c), c);
  assert.ok(!n.includes("github") && !n.includes("list_thing_000") && !n.includes("get_job_logs"));
  const call = res.result.tools.find((t) => t.name === "github_call");
  assert.match(call.description, new RegExp(`Not listed \\(${ALL - DEFAULT_CORE.length}\\): .*get_job_logs`));
});

test("TOOL_LISTING=full lists everything, no dispatchers", async () => {
  const env = setup({ TOOL_LISTING: "full" });
  const n = names(await rpc(env, KEY_A, "tools/list"));
  assert.equal(n.length, ALL);
  assert.ok(!n.includes("github") && !n.includes("github_call") && !n.includes("github_tools"));
});

test("per-connection listing wins over TOOL_LISTING (every direction)", async () => {
  const env = setup({ TOOL_LISTING: "compact" });
  await rpc(env, KEY_A, "tools/list");
  await setProfile(env, KEY_A, { tier: "full", listing: "full" });
  assert.equal(names(await rpc(env, KEY_A, "tools/list")).length, ALL);
  await setProfile(env, KEY_A, { tier: "full", listing: "prefix" });
  assert.ok(names(await rpc(env, KEY_A, "tools/list")).includes("github"));
  env.TOOL_LISTING = "full";
  await setProfile(env, KEY_A, { tier: "full", listing: "compact" });
  assert.ok(names(await rpc(env, KEY_A, "tools/list")).includes("github_call"));
  await setProfile(env, KEY_A, { tier: "full", listing: "" });
  assert.equal(names(await rpc(env, KEY_A, "tools/list")).length, ALL);
});

test("github_call refuses nesting and bad arguments", async () => {
  const env = setup();
  for (const a of [{}, { name: "github_call", arguments: {} }, { name: "github_tools" }, { name: "github" }, { name: "x", arguments: [1] }]) {
    forwarded = [];
    const r = await rpc(env, KEY_A, "tools/call", { name: "github_call", arguments: a });
    assert.equal(r.result.isError, true, JSON.stringify(a));
    assert.match(text(r), /^github_call: /);
    assert.equal(mcpBodies().length, 0);
  }
});

test("pure helpers", () => {
  assert.equal(listingMode({}), "prefix");
  assert.equal(listingMode({ TOOL_LISTING: "COMPACT" }), "compact");
  assert.equal(listingMode({ TOOL_LISTING: "Full" }), "full");
  assert.equal(listingMode({ TOOL_LISTING: "weird" }), "prefix");
  assert.equal(listingMode({ TOOL_LISTING: "compact" }, { listing: "full" }), "full");
  assert.equal(listingMode({ TOOL_LISTING: "compact" }, { listing: "" }), "compact");
  assert.equal(normalizeProfile({ listing: "Compact" }).listing, "compact");
  assert.equal(normalizeProfile({ listing: "PREFIX" }).listing, "prefix");
  assert.equal(normalizeProfile({ listing: "bogus" }).listing, "");
  // few tools: nothing hidden -> no dispatchers in either mode
  assert.deepEqual(compactList([{ name: "server_info" }]).map((t) => t.name), ["server_info"]);
  assert.deepEqual(prefixList([{ name: "server_info" }]).map((t) => t.name), ["server_info"]);
  assert.deepEqual(prefixList([{ name: "server_info" }, { name: "get_me" }]).map((t) => t.name), ["server_info", "github"]);
  // a runner tool that happens to be named like a dispatcher is never listed twice
  assert.deepEqual(prefixList([{ name: "github" }, { name: "get_me" }]).map((t) => t.name), ["github"]);
  const many = Array.from({ length: 60 }, (_, i) => ({ name: `c${i}` }));
  const out = compactList(many, many.map((t) => t.name));
  assert.equal(out.length, COMPACT_MAX);
  assert.match(out[out.length - 1].description, /Not listed \(22\)/);
  assert.equal(unwrapCall({ arguments: { name: " get_me " } }).params.name, "get_me");
  assert.equal(unwrapPrefix({ arguments: { tool: " get_me " } }).params.name, "get_me");
  assert.deepEqual(unwrapPrefix({ arguments: { tool: "get_me" } }).params.arguments, {});
  assert.deepEqual(unwrapPrefix({ arguments: { find: "x", limit: 5 } }).params, { name: "github_tools", arguments: { query: "x", limit: 5 } });
  assert.equal(unwrapPrefix({ arguments: { tool: "a", find: "" } }).params.name, "a", "empty keys don't count");
  assert.equal(searchTools([{ name: "a_b", description: "" }], { query: "a b" }).total, 1);
  for (const d of ["github", "github_call", "github_tools"]) {
    assert.equal(searchTools([{ name: d, description: "run" }], { query: "" }).total, 0, `${d} never lists itself`);
  }
});

test("TOOL_LISTING is a runtime setting (validated)", async () => {
  const env = setup();
  const control = (values) => worker.fetch(new Request("https://x.workers.dev/admin/control", {
    method: "POST", headers: { "content-type": "application/json", "x-runner-key": env.RUNNER_KEY },
    body: JSON.stringify({ action: "settings", values }) }), env, { waitUntil() {} });
  assert.equal((await control({ TOOL_LISTING: "tiny" })).status, 400);
  assert.equal((await control({ TOOL_LISTING: "full" })).status, 200);
  assert.equal(names(await rpc(env, KEY_A, "tools/list")).length, ALL);
  // a sender that doesn't know TOOL_LISTING (deploy.yml) keeps it
  assert.equal((await control({ DEFAULT_TIER: "read-only", PROFILES: "", AUDIT: "off", MCP_ALLOWED_ORIGINS: "" })).status, 200);
  assert.equal(names(await rpc(env, KEY_A, "tools/list")).length, ALL, "kept after a partial settings update");
  assert.equal((await control({ TOOL_LISTING: "compact" })).status, 200);
  assert.ok(names(await rpc(env, KEY_A, "tools/list")).includes("github_call"));
  assert.equal((await control({ TOOL_LISTING: "prefix" })).status, 200);
  assert.ok(names(await rpc(env, KEY_A, "tools/list")).includes("github"));
  await control({ TOOL_LISTING: "" });
  assert.equal(names(await rpc(env, KEY_A, "tools/list")).length, PREFIX_CORE.length + DEFAULT_LISTED.length + 1, "empty = default = prefix");
});

// ---- LISTED_TOOLS: which extras are listed directly in prefix mode (owner 2026-12-02) ----

test("LISTED_TOOLS: default = the six, none = core only, a list = exactly those extras (even official tools)", async () => {
  const env = setup();
  const control = (values) => worker.fetch(new Request("https://x.workers.dev/admin/control", {
    method: "POST", headers: { "content-type": "application/json", "x-runner-key": env.RUNNER_KEY },
    body: JSON.stringify({ action: "settings", values }) }), env, { waitUntil() {} });
  for (const d of DEFAULT_LISTED) assert.ok(names(await rpc(env, KEY_A, "tools/list")).includes(d), d);
  assert.equal((await control({ LISTED_TOOLS: "none" })).status, 200);
  let n = names(await rpc(env, KEY_A, "tools/list"));
  assert.deepEqual(n.slice().sort(), [...PREFIX_CORE, "github"].sort());
  const g = (await rpc(env, KEY_A, "tools/list")).result.tools.find((t) => t.name === "github");
  assert.match(g.description, /delete_repository/, "unlisted extras are reachable through github");
  const r = await control({ LISTED_TOOLS: " Delete_Repository , get_job_logs,delete_repository " });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).applied.LISTED_TOOLS, "delete_repository,get_job_logs", "stored canonical");
  n = names(await rpc(env, KEY_A, "tools/list"));
  assert.ok(n.includes("delete_repository") && n.includes("get_job_logs") && !n.includes("sub_issues"));
  forwarded = [];
  assert.equal(text(await rpc(env, KEY_A, "tools/call", { name: "github", arguments: { tool: "sub_issues", arguments: {} } })), "ran");
  for (const bad of ["a;b", "x".repeat(81), Array.from({ length: 41 }, (_, i) => `t${i}`).join(",")]) {
    const b = await control({ LISTED_TOOLS: bad });
    assert.equal(b.status, 400, bad.slice(0, 20));
    assert.match((await b.json()).error, /LISTED_TOOLS/);
  }
  assert.ok(names(await rpc(env, KEY_A, "tools/list")).includes("get_job_logs"), "a refused value changes nothing");
  // compact / full ignore LISTED_TOOLS
  await control({ LISTED_TOOLS: "none", TOOL_LISTING: "full" });
  assert.equal(names(await rpc(env, KEY_A, "tools/list")).length, ALL);
});

test("LISTED_TOOLS never shows a tool the connection may not use", async () => {
  const env = setup();
  await rpc(env, KEY_A, "tools/list"); // seeds A as full
  env.MCP_KEY = `${KEY_A},${KEY_NEW}`; // NEW = read-only
  const n = names(await rpc(env, KEY_NEW, "tools/list"));
  assert.ok(!n.includes("delete_repository") && !n.includes("actions_cleanup"));
  assert.ok(n.includes("read_file_padded"), "read-only extras still listed");
});

test("parseListed / listedExtras", () => {
  assert.deepEqual(parseListed(""), { value: "", names: DEFAULT_LISTED });
  assert.deepEqual(parseListed(undefined).names, DEFAULT_LISTED);
  assert.deepEqual(parseListed("NONE"), { value: "none", names: [] });
  assert.deepEqual(parseListed(" , "), { value: "", names: DEFAULT_LISTED });
  assert.deepEqual(parseListed("b a,b"), { value: "b,a", names: ["b", "a"] });
  assert.ok(parseListed("a-b").error);
  assert.deepEqual(listedExtras({ LISTED_TOOLS: "bad name!" }), DEFAULT_LISTED, "garbage falls back to the defaults");
  assert.deepEqual(listedExtras({ LISTED_TOOLS: "none" }), []);
});
