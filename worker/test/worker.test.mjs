import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, safeEqual } from "../src/index.js";

const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";

function kv() {
  const m = new Map();
  return {
    m,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
  };
}
function setup(over = {}) {
  _resetMemory();
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "example-owner/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", TOOL_LISTING: "full", ...over };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  return { env, ctx, waits };
}
const calls = [];
function mockFetch(handler) {
  calls.length = 0;
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init); };
}
const rpc = (method, params, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const req = (path, body, headers = {}) => new Request(`https://github-mcp.example.workers.dev${path}`, {
  method: "POST", body, headers: { "content-type": "application/json", ...headers },
});
const auth = { authorization: `Bearer ${MCP_KEY}` };

test("safeEqual", async () => {
  assert.equal(await safeEqual("abc", "abc"), true);
  assert.equal(await safeEqual("abc", "abd"), false);
  assert.equal(await safeEqual("", ""), false);
});

test("/mcp without or with a wrong key -> 401", async () => {
  const { env, ctx } = setup();
  let r = await worker.fetch(req("/mcp", rpc("ping")), env, ctx);
  assert.equal(r.status, 401);
  r = await worker.fetch(req("/mcp", rpc("ping"), { authorization: "Bearer wrong-key-xxxxxxxxxxxx" }), env, ctx);
  assert.equal(r.status, 401);
});

test("several client keys in MCP_KEY", async () => {
  const { env, ctx } = setup({ MCP_KEY: `other-key-cccccccccccccccc, ${MCP_KEY}` });
  const r = await worker.fetch(req("/mcp", rpc("ping"), auth), env, ctx);
  assert.equal(r.status, 200);
});

test("initialize is answered locally and warms the runner", async () => {
  const { env, ctx, waits } = setup();
  mockFetch(() => new Response(null, { status: 204 }));
  const r = await worker.fetch(req("/mcp", rpc("initialize", { protocolVersion: "2025-06-18" }), auth), env, ctx);
  const j = await r.json();
  assert.equal(j.result.protocolVersion, "2025-06-18");
  assert.equal(j.result.serverInfo.name, "custom-github-mcp");
  await Promise.all(waits);
  const d = calls.find((c) => c.url === "https://api.github.com/repos/example-owner/github-mcp/actions/workflows/runner.yml/dispatches");
  assert.ok(d, "dispatches to the repo named in GH_REPO");
  assert.deepEqual(JSON.parse(d.init.body), { ref: "main", inputs: { reason: "wake" } });
  assert.ok(env.STATE.m.has("waking"));
});

test("calls arriving together dispatch the runner only once (in-memory mark; KV is not atomic)", async () => {
  const { env, ctx } = setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  mockFetch(async () => { await gate; return new Response(null, { status: 204 }); });
  const p = Promise.all([1, 2, 3].map((i) => worker.fetch(req("/mcp", rpc("tools/call", { name: "get_me", arguments: {} }, i), auth), env, ctx)));
  setTimeout(release, 5);
  await p;
  assert.equal(calls.filter((c) => c.url.includes("dispatches")).length, 1);
});

test("no GH_REPO -> clear error, nothing dispatched", async () => {
  const { env, ctx } = setup({ GH_REPO: "" });
  mockFetch(() => new Response(null, { status: 204 }));
  const r = await worker.fetch(req("/mcp", rpc("tools/call", { name: "get_me", arguments: {} }), auth), env, ctx);
  assert.match((await r.json()).result.content[0].text, /GH_REPO is not set/);
  assert.equal(calls.length, 0);
});

test("notification -> 202", async () => {
  const { env, ctx } = setup();
  const r = await worker.fetch(req("/mcp", JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), auth), env, ctx);
  assert.equal(r.status, 202);
});

test("tools/list uses the cached list and always has wake_runner", async () => {
  const { env, ctx } = setup();
  await env.STATE.put("tools", JSON.stringify({ hash: "x", tools: [{ name: "get_me" }, { name: "write_binary" }] }));
  const r = await worker.fetch(req("/mcp", rpc("tools/list"), auth), env, ctx);
  const names = (await r.json()).result.tools.map((t) => t.name);
  assert.deepEqual(names, ["get_me", "wake_runner", "write_binary"]); // sorted by name since 0.5.1 (stable list for clients that cache it)
});

test("tools/call with no runner wakes it once and says 'starting'", async () => {
  const { env, ctx } = setup();
  mockFetch(() => new Response(null, { status: 204 }));
  let r = await worker.fetch(req("/mcp", rpc("tools/call", { name: "get_me", arguments: {} }), auth), env, ctx);
  let j = await r.json();
  assert.equal(j.result.isError, true);
  assert.match(j.result.content[0].text, /starting/);
  r = await worker.fetch(req("/mcp", rpc("tools/call", { name: "get_me", arguments: {} }), auth), env, ctx);
  j = await r.json();
  assert.equal(calls.filter((c) => c.url.includes("dispatches")).length, 1, "second call must not dispatch again");
});

test("wake error from GitHub is reported", async () => {
  const { env, ctx } = setup();
  mockFetch(() => new Response("{}", { status: 403 }));
  const r = await worker.fetch(req("/mcp", rpc("tools/call", { name: "get_me", arguments: {} }), auth), env, ctx);
  const j = await r.json();
  assert.match(j.result.content[0].text, /403/);
  assert.ok(!env.STATE.m.has("waking"));
});

test("register: key, url check, tools cached once", async () => {
  const { env, ctx } = setup();
  let r = await worker.fetch(req("/runner/register", JSON.stringify({ url: TUNNEL }), { "x-runner-key": "nope-nope-nope-nope" }), env, ctx);
  assert.equal(r.status, 401);
  r = await worker.fetch(req("/runner/register", JSON.stringify({ url: "https://evil.example.com" }), { "x-runner-key": RUNNER_KEY }), env, ctx);
  assert.equal(r.status, 400);
  await env.STATE.put("waking", JSON.stringify({ at: Date.now() }));
  r = await worker.fetch(req("/runner/register", JSON.stringify({ url: TUNNEL + "/", run_id: 7, tools: [{ name: "a" }] }), { "x-runner-key": RUNNER_KEY }), env, ctx);
  assert.equal((await r.json()).tools_saved, true);
  assert.equal(JSON.parse(env.STATE.m.get("runner")).url, TUNNEL);
  assert.ok(!env.STATE.m.has("waking"));
  r = await worker.fetch(req("/runner/register", JSON.stringify({ url: TUNNEL, run_id: 7, tools: [{ name: "a" }] }), { "x-runner-key": RUNNER_KEY }), env, ctx);
  assert.equal((await r.json()).tools_saved, false, "same tools -> no extra KV write");
});

test("health: run ids of the registered runners for runner-key callers only (#79 hand-over)", async () => {
  const { env, ctx } = setup();
  await worker.fetch(req("/runner/register", JSON.stringify({ url: TUNNEL, run_id: 41, tools: [{ name: "a" }] }), { "x-runner-key": RUNNER_KEY }), env, ctx);
  let h = await (await worker.fetch(new Request("https://w.example/health", { headers: { "x-runner-key": RUNNER_KEY } }), env, ctx)).json();
  assert.equal(h.runner_run_id, "41");
  assert.equal(h.runner_b_run_id, null);
  await worker.fetch(req("/runner/register", JSON.stringify({ url: TUNNEL, run_id: 42, tools: [{ name: "a" }] }), { "x-runner-key": RUNNER_KEY }), env, ctx);
  h = await (await worker.fetch(new Request("https://w.example/health", { headers: { "x-runner-key": RUNNER_KEY } }), env, ctx)).json();
  assert.equal(h.runner_run_id, "42", "the newer registration replaces the old one");
  const anon = await (await worker.fetch(new Request("https://w.example/health"), env, ctx)).json();
  assert.equal(anon.runner_run_id, undefined);
  // the replaced run's sign-off changes nothing
  const u = await (await worker.fetch(req("/runner/unregister", JSON.stringify({ run_id: "41" }), { "x-runner-key": RUNNER_KEY }), env, ctx)).json();
  assert.equal(u.unregistered, false);
  assert.equal(JSON.parse(env.STATE.m.get("runner")).run_id, "42");
});

test("tools/call forwards to the runner with the runner key (never the client key)", async () => {
  const { env, ctx } = setup();
  await env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now() }));
  mockFetch(() => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [], isError: false } }), { headers: { "content-type": "application/json" } }));
  const body = rpc("tools/call", { name: "get_me", arguments: {} });
  const r = await worker.fetch(req("/mcp", body, auth), env, ctx);
  assert.equal(r.status, 200);
  assert.equal(calls[0].url, `${TUNNEL}/mcp`);
  assert.equal(calls[0].init.headers["x-runner-key"], RUNNER_KEY);
  assert.equal(calls[0].init.headers.authorization, undefined);
  assert.equal(calls[0].init.body, body);
});

test("dead runner (530) is forgotten and a new one is started", async () => {
  const { env, ctx } = setup();
  await env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now() }));
  mockFetch((url) => url.includes("trycloudflare") ? new Response("", { status: 530 }) : new Response(null, { status: 204 }));
  const r = await worker.fetch(req("/mcp", rpc("tools/call", { name: "get_me", arguments: {} }), auth), env, ctx);
  const j = await r.json();
  assert.match(j.result.content[0].text, /starting/);
  assert.ok(!env.STATE.m.has("runner"));
  assert.ok(calls.some((c) => c.url.includes("dispatches")));
});

test("a runner that dies soon after a wake can be re-woken at once", async () => {
  const { env, ctx } = setup();
  mockFetch(() => new Response(null, { status: 204 }));
  await worker.fetch(req("/mcp", rpc("tools/call", { name: "get_me", arguments: {} }), auth), env, ctx);
  await new Promise((r) => setTimeout(r, 3));
  await worker.fetch(req("/runner/register", JSON.stringify({ url: TUNNEL, run_id: 9 }), { "x-runner-key": RUNNER_KEY }), env, ctx);
  mockFetch((url) => url.includes("trycloudflare") ? new Response("", { status: 530 }) : new Response(null, { status: 204 }));
  const r = await worker.fetch(req("/mcp", rpc("tools/call", { name: "get_me", arguments: {} }), auth), env, ctx);
  assert.match((await r.json()).result.content[0].text, /starting/);
  assert.equal(calls.filter((c) => c.url.includes("dispatches")).length, 1, "re-woken");
});

test("unregister only removes the matching run", async () => {
  const { env, ctx } = setup();
  await env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "8", at: Date.now() }));
  await worker.fetch(req("/runner/unregister", JSON.stringify({ run_id: "7" }), { "x-runner-key": RUNNER_KEY }), env, ctx);
  assert.ok(env.STATE.m.has("runner"));
  await worker.fetch(req("/runner/unregister", JSON.stringify({ run_id: "8" }), { "x-runner-key": RUNNER_KEY }), env, ctx);
  assert.ok(!env.STATE.m.has("runner"));
});

test("health shows no secrets or runner URL", async () => {
  const { env, ctx } = setup();
  await env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "8", at: Date.now() }));
  const r = await worker.fetch(new Request("https://x.workers.dev/health"), env, ctx);
  const text = await r.text();
  assert.ok(!text.includes("trycloudflare") && !text.includes(MCP_KEY) && !text.includes(RUNNER_KEY));
  assert.equal(JSON.parse(text).runner, "up");
});

test("GET /mcp -> 405", async () => {
  const { env, ctx } = setup();
  const r = await worker.fetch(new Request("https://x.workers.dev/mcp", { headers: auth }), env, ctx);
  assert.equal(r.status, 405);
});

test('#548: classic 4 MiB read passes through without JSON.parse or reserialization',async()=>{
  const {env,ctx}=setup();
  await env.STATE.put('runner',JSON.stringify({url:TUNNEL,run_id:'7',at:Date.now()}));
  const wire='  '+JSON.stringify({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:'x'.repeat(4*1024*1024)}]}})+'\n';
  let parsed=false;
  const parse=JSON.parse;
  try {
    JSON.parse=(s,...args)=>{if(s?.length>=4*1024*1024)parsed=true;return parse(s,...args);};
    for(const headers of [{'content-length':String(wire.length)},{}]){
      mockFetch(()=>new Response(wire,{headers:{...headers,'content-type':'application/json'}}));
      const r=await worker.fetch(req('/mcp',rpc('tools/call',{name:'get_me',arguments:{}}),auth),env,ctx);
      assert.equal(parsed,false);assert.equal(r.status,200);assert.ok((await r.text())===wire);
    }
  } finally {JSON.parse=parse;}
});
test('#548: runner 4xx refused before dispatch; 500, wrong id and truncated 200 remain uncertain',async()=>{
  for(const [status,body,pattern] of [[400,'{"id":null}',/400.*invalid request/i],[405,'',/405.*method not allowed/i],[413,'{"error":"too big"}',/413.*request too large/i],[500,'oops',/OUTCOME_UNKNOWN/],[200,'{"id":42,"result":{}}',/OUTCOME_UNKNOWN/],[200,'{"id":1,"result":',/OUTCOME_UNKNOWN/]]){
    const {env,ctx}=setup();
    await env.STATE.put('runner',JSON.stringify({url:TUNNEL,run_id:'7',at:Date.now()}));
    mockFetch(()=>new Response(body,{status,headers:{'content-type':'application/json'}}));
    const r=await worker.fetch(req('/mcp',rpc('tools/call',{name:'add_issue_comment',arguments:{owner:'example-owner',repo:'github-mcp',issue_number:1,body:'test'}}),auth),env,ctx);
    const text=await r.text();assert.match(text,pattern);
    if(status>=400 && status<500)assert.doesNotMatch(text,/OUTCOME_UNKNOWN/);
  }
});
