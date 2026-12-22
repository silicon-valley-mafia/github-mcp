// F3 through the whole Worker (index.js wiring): discover, tools/list schema, inline, upload round trip, download.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { _resetRate } from "../src/profiles.js";
import { TaskStore } from "../src/tasks.js";
import { FILES_EXT } from "../src/files.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const KEY2 = "client-key-bbbbbbbbbbbbbbbb";
const RK = "runner-key-xxxxxxxxxxxx";
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";
const V = "2026-07-28";
const HEX = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"; // sha256("test")
const BLOB = "30d74d258442c7c65512eafab474568dd706c430";

function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function doNamespace() {
  const objs = new Map();
  return {
    idFromName: (n) => n,
    get(id) {
      if (!objs.has(id)) {
        const data = new Map();
        const storage = { async get(k) { return data.get(k); }, async put(k, v) { data.set(k, structuredClone(v)); }, async delete(k) { data.delete(k); },
          async deleteAll() { data.clear(); }, async setAlarm() {} };
        objs.set(id, new TaskStore({ storage }));
      }
      const o = objs.get(id);
      return { fetch: (url, init) => o.fetch(new Request(url, init)) };
    },
  };
}
const WB = { name: "write_binary", inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, path: { type: "string" }, branch: { type: "string" }, message: { type: "string" }, content_base64: { type: "string" }, upload_id: { type: "string" } }, required: ["owner", "repo", "path", "branch", "message"] } };
const RF = { name: "read_file_any_size", inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, path: { type: "string" } } } };
function setup(extra = {}, caps = ["unwrap", "tasks", "files"]) {
  _resetMemory(); _resetRate();
  return {
    MCP_KEY: `${KEY},${KEY2}`, RUNNER_KEY: RK, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", PROFILES: "off", LISTING: "full", TASK_STORE: doNamespace(), ...extra,
    STATE: kv({ tools: { hash: "h", tools: [WB, RF], at: 1 }, runner: { url: TUNNEL, run_id: "1", at: Date.now(), caps } }),
  };
}
let calls = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const body = init.body && typeof init.body !== "string" ? await new Response(init.body).text() : init.body;
  calls.push({ url: u, method: init.method || "GET", headers: init.headers || {}, body });
  if (u.endsWith("/audit")) return new Response("{}", { status: 200 });
  if (/\/files\/[0-9a-f]{32}$/.test(u)) return new Response(JSON.stringify({ upload_id: u.slice(-32), size: body.length, sha256: HEX }), { status: 201, headers: { "content-type": "application/json" } });
  if (u.includes("/files/blob/")) return new Response("test", { status: 200 });
  const msg = JSON.parse(body);
  const p = msg.params || {};
  const text = p.name === "read_file_any_size"
    ? JSON.stringify({ path: p.arguments.path, size: 4, sha256: HEX, git_blob_sha: BLOB, matches_github: true, mime: "text/plain", text: "test" })
    : JSON.stringify({ ran: p.name, arguments: p.arguments });
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } }), { status: 200, headers: { "content-type": "application/json" } });
};
const ctx = { waitUntil() {} };
const fcaps = (f) => ({ extensions: { [FILES_EXT]: f } });
let nextId = 1;
async function modern(env, method, params = {}, caps = {}, key = KEY) {
  const meta = { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": caps, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" } };
  const nm = params.name || (method === "tools/call" ? "" : undefined);
  const r = await worker.fetch(new Request("https://w.example/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, "mcp-protocol-version": V, "mcp-method": method, ...(nm ? { "mcp-name": nm } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } }),
  }), env, ctx);
  return { status: r.status, body: await r.json() };
}
const ARGS = { owner: "o", repo: "r", path: "a.bin", branch: "b", message: "m" };

test('G6 load: discover, one PUT and one commit; no chunk fallback after dispatch',async()=>{
  const {streamUpload}=await import('../../runner/load-stream.mjs');
  const run=async env=>{
    let id=0;
    return streamUpload('https://w.example/mcp',KEY,()=>++id,{...ARGS,expected_sha256:HEX},Buffer.from('test'),
      (url,init)=>worker.fetch(new Request(url,init),env,ctx));
  };
  calls=[];
  assert.equal(await run(setup({FILES:'off'})),null);
  assert.equal(await run(setup({},['unwrap'])),null);
  const commit=await run(setup());
  const result=await commit();
  assert.equal(result.arguments.expected_sha256,HEX);
  assert.ok(result.arguments.upload_id);
  assert.equal(calls.filter(c=>c.method==='PUT').length,1);
  assert.equal(calls.filter(c=>c.url.endsWith('/mcp')).length,1);
  await assert.rejects(commit);
  assert.equal(calls.filter(c=>c.url.endsWith('/mcp')).length,1);
});
const lastMcp = () => JSON.parse(calls.filter((c) => c.url.endsWith("/mcp")).pop().body).params;

test("discover advertises the files extension; FILES=off removes it", async () => {
  let r = await modern(setup(), "server/discover");
  const f = r.body.result.capabilities.extensions[FILES_EXT];
  assert.deepEqual(f, { upload: {}, maxInlineBytes: 1048576 });
  r = await modern(setup({ FILES: "off" }), "server/discover");
  assert.equal(r.body.result.capabilities.extensions[FILES_EXT], undefined);
});

test("tools/list: file argument only for a client that declares the extension", async () => {
  const env = setup();
  let r = await modern(env, "tools/list", {}, fcaps({ upload: {} }));
  const wb = r.body.result.tools.find((t) => t.name === "write_binary");
  assert.ok(wb, "write_binary listed");
  assert.ok(wb.inputSchema.properties.file["x-mcp-file"]);
  r = await modern(env, "tools/list", {}, {});
  assert.equal(r.body.result.tools.find((t) => t.name === "write_binary").inputSchema.properties.file, undefined);
});

test("inline file: the runner gets content_base64 + expected_sha256, never `file`", async () => {
  calls = [];
  const digest = { algorithm: "sha-256", value: Buffer.from(HEX, "hex").toString("base64url") };
  const r = await modern(setup(), "tools/call", { name: "write_binary", arguments: { ...ARGS, file: { id: "x", mimeType: "application/octet-stream", size: 4, data: "dGVzdA==", digest } } }, fcaps({ upload: {} }));
  assert.equal(r.status, 200);
  const sent = lastMcp().arguments;
  assert.equal(sent.content_base64, "dGVzdA=="); assert.equal(sent.expected_sha256, HEX); assert.equal(sent.file, undefined);
});

test("out of band: upload_required -> PUT through the Worker -> retry runs once with upload_id", async () => {
  calls = [];
  const env = setup();
  const args = { ...ARGS, file: { id: "x", mimeType: "application/octet-stream", size: 4 } };
  let r = await modern(env, "tools/call", { name: "write_binary", arguments: args }, fcaps({ upload: {} }));
  const ur = r.body.result;
  assert.equal(ur.resultType, "upload_required");
  assert.equal(calls.filter((c) => c.url.endsWith("/mcp")).length, 0, "runner not called yet");
  const target = `https://w.example/mcp${ur.uploads[0].path}`;
  // another client key is refused; wrong length refused; then the bytes
  let p = await worker.fetch(new Request(target, { method: "PUT", headers: { authorization: `Bearer ${KEY2}`, "content-length": "4" }, body: "test" }), env, ctx);
  assert.equal(p.status, 403);
  p = await worker.fetch(new Request(target, { method: "PUT", headers: { authorization: `Bearer ${KEY}`, "content-length": "7" }, body: "toolong" }), env, ctx);
  assert.equal(p.status, 400);
  p = await worker.fetch(new Request(target, { method: "PUT", headers: { authorization: `Bearer ${KEY}` }, body: "test" }), env, ctx);
  assert.equal(p.status, 400, "no Content-Length -> refused");
  p = await worker.fetch(new Request(target, { method: "PUT", headers: { authorization: `Bearer ${KEY}`, "content-length": "4" }, body: "test" }), env, ctx);
  assert.equal(p.status, 201);
  const put = calls.find((c) => /\/files\/[0-9a-f]{32}$/.test(c.url));
  assert.equal(put.headers["x-runner-key"], RK); assert.equal(put.headers["x-mcp-file-size"], "4"); assert.equal(put.body, "test");
  const id = put.url.slice(-32);
  r = await modern(env, "tools/call", { name: "write_binary", arguments: args, requestState: ur.requestState }, fcaps({ upload: {} }));
  assert.equal(r.status, 200);
  const sent = lastMcp();
  assert.equal(sent.arguments.upload_id, id); assert.equal(sent.arguments.file, undefined); assert.equal(sent.requestState, undefined);
  r = await modern(env, "tools/call", { name: "write_binary", arguments: args, requestState: ur.requestState }, fcaps({ upload: {} }));
  assert.equal(r.body.error.code, -32602);
  // another connection cannot use the state
  r = await modern(env, "tools/call", { name: "write_binary", arguments: args, requestState: ur.requestState }, fcaps({ upload: {} }), KEY2);
  assert.equal(r.body.error.code, -32602);
});

test("no data: -32021 without upload capability; runner without caps files -> tool error", async () => {
  const args = { ...ARGS, file: { id: "x", mimeType: "application/octet-stream", size: 4 } };
  let r = await modern(setup(), "tools/call", { name: "write_binary", arguments: args }, fcaps({ download: {} }));
  assert.equal(r.body.error.code, -32021);
  r = await modern(setup({}, ["unwrap", "tasks"]), "tools/call", { name: "write_binary", arguments: args }, fcaps({ upload: {} }));
  assert.equal(r.body.result.isError, true); assert.match(r.body.result.content[0].text, /inline/);
});

test("download: read_file_any_size gets a _meta target; GET streams the blob for the same key only", async () => {
  calls = [];
  const env = setup();
  let r = await modern(env, "tools/call", { name: "read_file_any_size", arguments: { owner: "o", repo: "r", path: "d/a.txt" } }, fcaps({ download: {} }));
  const d = r.body.result._meta[FILES_EXT].downloads[0];
  assert.equal(d.name, "a.txt"); assert.equal(d.size, 4);
  assert.ok(!JSON.stringify(r.body.result.content).includes("/files/d/"));
  const url = `https://w.example/mcp${d.path}`;
  let g = await worker.fetch(new Request(url, { headers: { authorization: `Bearer ${KEY}` } }), env, ctx);
  assert.equal(g.status, 200); assert.equal(await g.text(), "test");
  assert.ok(calls.some((c) => c.url.endsWith(`/files/blob/o/r/${BLOB}`)));
  g = await worker.fetch(new Request(url, { headers: { authorization: `Bearer ${KEY2}` } }), env, ctx);
  assert.equal(g.status, 403);
  g = await worker.fetch(new Request(url), env, ctx);
  assert.equal(g.status, 401);
  // without the download capability: no _meta
  r = await modern(env, "tools/call", { name: "read_file_any_size", arguments: { owner: "o", repo: "r", path: "d/a.txt" } }, {});
  assert.equal((r.body.result._meta || {})[FILES_EXT], undefined);
});
