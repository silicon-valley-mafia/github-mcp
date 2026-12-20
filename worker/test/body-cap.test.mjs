// #79 part 4: Worker request-size cap (MCP_MAX_BODY_MB), github / github_call forwarded unchanged to a runner that can
// unwrap (no re-encode = half the Worker CPU for a big call), and no KV writes on the per-call path.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings, maxBodyBytes, readBodyCapped, registrationMaxBytes } from "../src/index.js";
import { applySettings } from "../src/admin.js";

const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const TUNNEL = "https://cap-test-tunnel.trycloudflare.com";
const MB = 1048576;

function kv() {
  const m = new Map();
  const ops = { put: 0, delete: 0 };
  return {
    m, ops,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { ops.put++; m.set(k, v); },
    async delete(k) { ops.delete++; m.delete(k); },
  };
}
function setup(extra = {}) {
  _resetMemory(); _resetSettings();
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", PROFILES: "off", AUDIT: "off", ...extra };
  return { env, ctx: { waitUntil() {} } };
}
let forwarded = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u === `${TUNNEL}/mcp`) {
    forwarded.push({ body: init.body, headers: init.headers });
    const m = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran" }], isError: false } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (u.includes("/dispatches")) return new Response(null, { status: 204 });
  return new Response(null, { status: 204 });
};
const reg = (env, caps) => env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now(), ...(caps ? { caps } : {}) }));
const hdr = (extra = {}) => ({ "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18", ...extra });
function bigCall(bytes, name = "upload_chunk", id = 41) {
  const pad = "A".repeat(Math.max(0, bytes));
  return JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { seq: 0, data_base64: pad } } });
}
const post = (env, ctx, body, { length = true, headers = {} } = {}) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST", headers: hdr({ ...(length ? { "content-length": String(Buffer.byteLength(body)) } : {}), ...headers }), body,
}), env, ctx);
function streamed(env, ctx, body) {
  const bytes = new TextEncoder().encode(body);
  let sent = 0;
  const stream = new ReadableStream({ pull(c) { if (sent >= bytes.length) return c.close(); const n = Math.min(65536, bytes.length - sent); c.enqueue(bytes.slice(sent, sent + n)); sent += n; } });
  return { res: worker.fetch(new Request("https://w.example.workers.dev/mcp", { method: "POST", headers: hdr(), body: stream, duplex: "half" }), env, ctx), sent: () => sent, total: bytes.length };
}

test("setting: default 2 MB, 1..100, off = no app limit, garbage = default", () => {
  assert.equal(maxBodyBytes({}), 2 * MB);
  assert.equal(maxBodyBytes({ MCP_MAX_BODY_MB: "8" }), 8 * MB);
  assert.equal(maxBodyBytes({ MCP_MAX_BODY_MB: "off" }), Infinity);
  assert.equal(maxBodyBytes({ MCP_MAX_BODY_MB: "0" }), 2 * MB);
  assert.equal(maxBodyBytes({ MCP_MAX_BODY_MB: "101" }), 2 * MB);
  assert.equal(maxBodyBytes({ MCP_MAX_BODY_MB: "lots" }), 2 * MB);
});

test("too large by Content-Length: a tool call gets a tool error with its id; runner never called", async () => {
  const { env, ctx } = setup(); reg(env, ["unwrap"]); forwarded = [];
  const r = await post(env, ctx, bigCall(3 * MB));
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 41);
  assert.equal(j.result.isError, true);
  assert.match(j.result.content[0].text, /^REQUEST_TOO_LARGE: this call is 3\.0 MB; this server accepts up to 2 MB per call \(owner setting MCP_MAX_BODY_MB\)\. Nothing was read or changed\./);
  assert.match(j.result.content[0].text, /upload_chunk/);
  assert.equal(forwarded.length, 0);
});

test("too large without Content-Length (streamed): stops reading soon after the cap", async () => {
  const { env, ctx } = setup(); reg(env); forwarded = [];
  const s = streamed(env, ctx, bigCall(5 * MB, "upload_chunk", "abc"));
  const j = await (await s.res).json();
  assert.equal(j.id, "abc");
  assert.match(j.result.content[0].text, /more than 2 MB/);
  assert.ok(s.sent() < 3 * MB, `read ${s.sent()} of ${s.total} bytes`);
  assert.equal(forwarded.length, 0);
});

test("too large and not a tool call (or id not found first) -> JSON-RPC error, HTTP 413", async () => {
  const { env, ctx } = setup(); reg(env);
  const body = JSON.stringify({ jsonrpc: "2.0", method: "tools/list", params: { x: "A".repeat(3 * MB) }, id: 5 });
  const r = await post(env, ctx, body);
  assert.equal(r.status, 413);
  const j = await r.json();
  assert.equal(j.id, null, "id after params is not trusted");
  assert.equal(j.error.code, -32600);
  assert.match(j.error.message, /REQUEST_TOO_LARGE/);
});

test("under the cap passes; the owner can raise it (KV settings, as worker-settings.yml / admin page do)", async () => {
  const { env, ctx } = setup(); reg(env); forwarded = [];
  let j = await (await post(env, ctx, bigCall(1.5 * MB))).json();
  assert.equal(j.result.content[0].text, "ran");
  j = await (await post(env, ctx, bigCall(3 * MB))).json();
  assert.match(j.result.content[0].text, /REQUEST_TOO_LARGE/);
  const a = await applySettings(env, { MCP_MAX_BODY_MB: " OFF " }, "test", null);
  assert.equal(a.applied.MCP_MAX_BODY_MB, "off", "stored canonical");
  _resetSettings();
  j = await (await post(env, ctx, bigCall(3 * MB))).json();
  assert.equal(j.result.content[0].text, "ran");
  assert.match((await applySettings(env, { MCP_MAX_BODY_MB: "0" }, "test", null)).error, /outside 1\.\.100/);
});

test("github prefix: a runner with caps unwrap gets the caller's exact bytes + x-mcp-unwrap", async () => {
  const { env, ctx } = setup(); reg(env, ["unwrap"]); forwarded = [];
  const body = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "github", arguments: { tool: "list_commits", arguments: { owner: "o", repo: "r" } } } });
  await post(env, ctx, body);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].body, body, "not re-encoded");
  assert.equal(forwarded[0].headers["x-mcp-unwrap"], "1");
});

test("github prefix: an older runner (no caps) still gets the re-encoded inner call, no header", async () => {
  const { env, ctx } = setup(); reg(env); forwarded = [];
  await post(env, ctx, JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "github", arguments: { tool: "list_commits", arguments: { owner: "o", repo: "r" } } } }));
  const m = JSON.parse(forwarded[0].body);
  assert.equal(m.params.name, "list_commits");
  assert.deepEqual(m.params.arguments, { owner: "o", repo: "r" });
  assert.equal(forwarded[0].headers["x-mcp-unwrap"], undefined);
});

test("plain tool calls are never marked for unwrapping", async () => {
  const { env, ctx } = setup(); reg(env, ["unwrap"]); forwarded = [];
  const body = JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_commits", arguments: { owner: "o", repo: "r" } } });
  await post(env, ctx, body);
  assert.equal(forwarded[0].body, body);
  assert.equal(forwarded[0].headers["x-mcp-unwrap"], undefined);
});

test("KV budget (free plan: 1,000 writes/day): initialize, tools/list and tool calls write nothing", async () => {
  const { env, ctx } = setup(); reg(env, ["unwrap"]);
  env.STATE.m.set("tools", JSON.stringify({ hash: "h", tools: [{ name: "list_commits", inputSchema: { type: "object" } }] }));
  const before = { ...env.STATE.ops };
  const rpc = (method, params, id) => post(env, ctx, JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, 1);
  await rpc("tools/list", {}, 2);
  for (let i = 0; i < 20; i++) await rpc("tools/call", { name: "list_commits", arguments: { owner: "o", repo: "r", page: i } }, 10 + i);
  await rpc("tools/call", { name: "github", arguments: { api: { path: "/repos/o/r" } } }, 50);
  await post(env, ctx, bigCall(3 * MB)); // refused call
  assert.deepEqual(env.STATE.ops, before, "no KV put / delete on the per-call path");
});

test('S3c-03: malformed registration cannot publish a runner or tool cache', async () => {
  assert.equal(registrationMaxBytes(),4*MB);
  for (const bad of ['0','-1','off','17.5',String(16*MB+1)])
    assert.equal(registrationMaxBytes({RUNNER_REGISTER_MAX_BYTES:bad}),4*MB);
  const {env,ctx} = setup({RUNNER_REGISTER_MAX_BYTES:String(MB)});
  const post = (body,headers={}) => worker.fetch(new Request('https://w.example.workers.dev/runner/register', {
    method:'POST', headers:{'content-type':'application/json','x-runner-key':RUNNER_KEY,...headers},body
  }),env,ctx);
  const before = {...env.STATE.ops};
  for (const raw of ['{','null','false','7','[]','"str"']) assert.equal((await post(raw)).status,400);
  const tools = Array.from({length:512},(_,i)=>({name:`tool_${i}`}));
  tools[0].name='a'.repeat(128);
  for (const transport of [{url:TUNNEL},{transport:'vpc'}]) {
    for (const run_id of [undefined,null,'','5a','1'.repeat(21),-1,1.5,[1],{},true,Number.MAX_SAFE_INTEGER+1]) {
      assert.equal((await post(JSON.stringify({...transport,run_id}))).status,400);
    }
    for (const invalid of [null,{},'x',[null],[[]],[{}],[{name:7}],[{name:''}],[{name:'bad name'}],
      [{name:'a/b'}],[{name:'a'.repeat(129)}],[{name:'a'},{name:'a'}],[...tools,{name:'extra'}]]) {
      assert.equal((await post(JSON.stringify({...transport,run_id:'7',tools:invalid}))).status,400);
    }
  }
  assert.equal((await post(JSON.stringify({transport:'vpc',run_id:'local'}))).status,400);
  assert.equal((await post(JSON.stringify({url:TUNNEL,run_id:'local-2'}))).status,400);
  const exact=JSON.stringify({url:TUNNEL,run_id:'9'.repeat(20),tools}).padEnd(MB,' ');
  assert.equal((await post(exact+' ')).status,413);
  assert.equal((await post(exact+' ',{'content-length':'8'})).status,413);
  assert.equal((await post('é'.repeat(MB/2+1))).status,413);
  assert.deepEqual(env.STATE.ops,before);
  assert.equal((await post(exact)).status,200);
  assert.equal(JSON.parse(env.STATE.m.get('tools')).tools.length,512);
  assert.equal((await post(JSON.stringify({url:TUNNEL,run_id:'local'}))).status,200);
  assert.equal(JSON.parse(env.STATE.m.get('runner')).run_id,'local');
});

test("register stores only well-formed caps", async () => {
  const { env, ctx } = setup();
  const r = await worker.fetch(new Request("https://w.example.workers.dev/runner/register", {
    method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY },
    body: JSON.stringify({ url: TUNNEL, run_id: "8", caps: ["unwrap", "Bad Cap!", 7, "x".repeat(50)] }),
  }), env, ctx);
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(env.STATE.m.get("runner")).caps, ["unwrap"]);
});

test("readBodyCapped: exact cap is allowed, one byte more is not", async () => {
  const mk = (n, len = true) => new Request("https://x/", { method: "POST", headers: len ? { "content-length": String(n) } : {}, body: "B".repeat(n) });
  assert.equal((await readBodyCapped(mk(1000), 1000)).text.length, 1000);
  assert.equal((await readBodyCapped(mk(1001), 1000)).tooLarge, 1001);
  assert.equal((await readBodyCapped(mk(1000, false), 1000)).text.length, 1000);
  assert.equal((await readBodyCapped(mk(1001, false), 1000)).partial, true);
  assert.equal((await readBodyCapped(mk(5000), Infinity)).text.length, 5000);
});
