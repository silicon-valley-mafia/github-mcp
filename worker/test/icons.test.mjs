import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { _resetRate } from "../src/profiles.js";
import { iconKey, withIcons, iconResponse, ICON_SVGS } from "../src/icons.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const BASE = "https://x.workers.dev";
function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const TOOLS = [{ name: "read_file_any_size" }, { name: "commit_files" }, { name: "delete_branch" }, { name: "get_me", icons: [{ src: "https://own/x.png" }] }];
function setup(extra = {}) {
  _resetMemory(); _resetRate();
  return { MCP_KEY: KEY, RUNNER_KEY: "runner-key-xxxxxxxxxxxx", GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", PROFILES: "off", TOOL_LISTING: "full", ...extra,
    STATE: kv({ tools: { hash: "h", tools: TOOLS, at: 1 }, runner: { url: "https://t.trycloudflare.com", run_id: "1", at: Date.now() } }) };
}
const ctx = { waitUntil() {} };
async function rpc(env, method, params = {}) {
  const r = await worker.fetch(new Request(`${BASE}/mcp`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), env, ctx);
  return (await r.json()).result;
}

test("iconKey: dispatcher / destructive / read / write", () => {
  assert.equal(iconKey({ name: "github" }), "github");
  assert.equal(iconKey({ name: "x", annotations: { destructiveHint: true, readOnlyHint: false } }), "destructive");
  assert.equal(iconKey({ name: "x", annotations: { readOnlyHint: true } }), "read");
  assert.equal(iconKey({ name: "x", annotations: {} }), "write");
  assert.equal(iconKey({ name: "delete_branch" }), "destructive", "no annotations: the effect table decides");
  assert.equal(iconKey({ name: "read_file_any_size" }), "read");
  assert.deepEqual(withIcons([{ name: "a" }], BASE, { ICONS: "off" }), [{ name: "a" }]);
});

test("tools/list: every tool gets a same-origin icon by effect; a tool's own icons win; ICONS=off -> none", async () => {
  const tools = (await rpc(setup(), "tools/list")).tools;
  const by = Object.fromEntries(tools.map((t) => [t.name, t.icons && t.icons[0] && t.icons[0].src]));
  assert.equal(by.read_file_any_size, `${BASE}/icons/read.svg`);
  assert.equal(by.commit_files, `${BASE}/icons/write.svg`);
  assert.equal(by.delete_branch, `${BASE}/icons/destructive.svg`);
  assert.equal(by.get_me, "https://own/x.png");
  assert.equal(tools.find((t) => t.name === "read_file_any_size").icons[0].mimeType, "image/svg+xml");
  const off = (await rpc(setup({ ICONS: "off" }), "tools/list")).tools;
  assert.ok(off.filter((t) => t.name !== "get_me").every((t) => t.icons === undefined));
});

test("initialize serverInfo and prompts/list carry icons", async () => {
  const i = await rpc(setup(), "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(i.serverInfo.icons[0].src, `${BASE}/icons/github.svg`);
  const p = await rpc(setup(), "prompts/list");
  assert.ok(p.prompts.length > 0 && p.prompts.every((x) => x.icons[0].src === `${BASE}/icons/prompt.svg`));
});

test("GET /icons/<name>.svg serves the SVG without a key; unknown names 404; no script allowed", async () => {
  const env = setup();
  for (const k of Object.keys(ICON_SVGS)) {
    const r = await worker.fetch(new Request(`${BASE}/icons/${k}.svg`), env, ctx);
    assert.equal(r.status, 200, k);
    assert.equal(r.headers.get("content-type"), "image/svg+xml");
    assert.match(r.headers.get("content-security-policy"), /default-src 'none'/);
    const body = await r.text();
    assert.match(body, /^<svg /);
    assert.ok(!/script/i.test(body));
  }
  for (const bad of ["/icons/nope.svg", "/icons/../index.js", "/icons/constructor.svg", "/icons/read.png"]) {
    assert.equal(iconResponse(bad).status, 404, bad);
  }
});
