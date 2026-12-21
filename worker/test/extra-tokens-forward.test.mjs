// TODO #131: the Worker tells the runner which extra tokens a call may use (x-mcp-tokens), never from the client,
// and serves the decrypted list on GET /runner/tokens to the runner key only.
import test from "node:test";
import assert from "node:assert/strict";
import { keyId } from "../src/profiles.js";
import { extraAdmin } from "../src/extra-tokens.js";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";

const MCP_KEY = "client-key-xxxxxxxxxxxxxxxx";
const RUNNER_KEY = "runner-key-zzzzzzzzzzzzzzzz";
const TUNNEL = "https://xt-test-tunnel.trycloudflare.com";
const TOK = "ghp_" + "F".repeat(36);
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
let forwarded = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url) === `${TUNNEL}/mcp`) {
    forwarded.push({ headers: init.headers });
    const m = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran" }], isError: false } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(null, { status: 204 });
};
async function setup(profile) {
  _resetMemory(); _resetSettings();
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "off" };
  env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now(), caps: ["unwrap"] }));
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "x", connections: { [await keyId(MCP_KEY)]: profile } }));
  return env;
}
const call = (env, extraHeaders = {}, name='get_file_contents', args={owner:'friend',repo:'x',path:'a'}) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18", ...extraHeaders },
  body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } }),
}), env, { waitUntil() {} });

test("x-mcp-tokens: read-write -> *, read-only -> -, a list -> names; the client's own header is replaced", async () => {
  for (const [p, want] of [[{ tier: "read-write" }, "*"], [{ tier: "read-only" }, "-"], [{ tier: "full", extra_tokens: ["friend"] }, "friend"], [{ tier: "full", extra_tokens: "none" }, "-"]]) {
    const env = await setup(p); forwarded = [];
    await call(env, { "x-mcp-tokens": "evil" });
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].headers["x-mcp-tokens"], want, JSON.stringify(p));
  }
});

test('both status routes count bytes even with understated content-length', async () => {
  const env = await setup({ tier: 'full' });
  for (const [route, cap] of [['tokens', 65536], ['connect', 262144]]) {
    const postBody = body => worker.fetch(new Request(`https://w.example.workers.dev/runner/${route}/status`, {
      method: 'POST', headers: { 'x-runner-key': RUNNER_KEY, 'content-type': 'application/json', 'content-length': '1' }, body
    }), env, { waitUntil() {} });
    const exact = 'Ā'.repeat(cap / 2);
    assert.equal((await postBody(exact)).status, 400, 'at cap reaches JSON parsing');
    assert.equal((await postBody(exact + 'a')).status, 413);
  }
});
test("POST /runner/tokens/status: runner key only; keeps known short fields; admin API shows it", async () => {
  const env = await setup({ tier: "full" });
  const post = (h, body) => worker.fetch(new Request("https://w.example.workers.dev/runner/tokens/status", { method: "POST", headers: { "content-type": "application/json", ...h }, body }), env, { waitUntil() {} });
  const good = JSON.stringify({ tokens: [{ name: "friend", source: "secret", enabled: false, reason: "GitHub rejected this token", account: "friend", repos: 3, token_expires_at: "never", token: TOK, extra: "x" }, { name: "BAD NAME" }, { name: "slow", source: "admin", enabled: true, reason: null, account: "z", repos: 1, token_expires_at: "never", limit: "60", warning: "w".repeat(400) }], env_errors: ["line 2: bad"] });
  assert.equal((await post({}, good)).status, 401);
  assert.equal((await post({ authorization: `Bearer ${MCP_KEY}` }, good)).status, 401, "a client key is not enough");
  assert.equal((await post({ "x-runner-key": RUNNER_KEY }, "{")).status, 400);
  assert.equal((await post({ "x-runner-key": RUNNER_KEY }, "x".repeat(70000))).status, 413);
  const r = await post({ "x-runner-key": RUNNER_KEY }, good);
  assert.equal(r.status, 200);
  const kvText = env.STATE.m.get("extra_tokens_status");
  assert.ok(!kvText.includes(TOK), "a token sent by mistake is never stored");
  const st = JSON.parse(kvText);
  assert.deepEqual(st.tokens, [
    { name: "friend", source: "secret", enabled: false, reason: "GitHub rejected this token", account: "friend", repos: 3, token_expires_at: "never", limit: null, warning: null },
    { name: "slow", source: "admin", enabled: true, reason: null, account: "z", repos: 1, token_expires_at: "never", limit: 60, warning: "w".repeat(300) },
  ]);
  assert.deepEqual(st.env_errors, ["line 2: bad"]);
  const { loadRunnerStatus } = await import("../src/extra-tokens.js");
  assert.equal((await loadRunnerStatus(env)).tokens[0].enabled, false);
});

test("GET /runner/tokens: runner key only; returns the decrypted list", async () => {
  const env = await setup({ tier: "full" });
  await extraAdmin(env, { action: "add", name: "friend", token: TOK }, { fetchImpl: async () => new Response(JSON.stringify({ login: "friend" }), { status: 200 }), primaryLogin: "me" });
  const get = (h) => worker.fetch(new Request("https://w.example.workers.dev/runner/tokens", { headers: h }), env, { waitUntil() {} });
  assert.equal((await get({})).status, 401);
  assert.equal((await get({ "x-runner-key": "wrong" })).status, 401);
  assert.equal((await get({ authorization: `Bearer ${MCP_KEY}` })).status, 401, "a client key is not enough");
  const r = await get({ "x-runner-key": RUNNER_KEY });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.deepEqual(d.tokens, [{ name: "friend", token: TOK, prefer: "default", use: "full", scope: [] }]);
});

test("G-F (agent review low list): x-mcp-conn = the connection id (idempotency keys per connection); the client cannot set it", async () => {
  const env = await setup({ tier: "read-write" }); forwarded = [];
  await call(env, { "x-mcp-conn": "someone-else" });
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].headers["x-mcp-conn"], await keyId(MCP_KEY));
});

test('all Git calls forward the authenticated connection even with audit off; ignore client header',async()=>{
  const env=await setup({tier:'full',workflows:'on'});
  const repo={owner:'friend',repo:'x'}, session_id='a'.repeat(24);
  for(const [name,args] of [['git_session_open',repo],['git_run',{session_id,args:['status']}],
    ['git_session_write',{session_id,files:[{path:'a',text:'ok'}]}],['git_push',{...repo,session_id,branch:'dev'}],
    ['git_session_close',{session_id}],['git_branch_transfer',{...repo,source_repo:'y',source_branch:'main',branch:'dev'}]]) {
    forwarded=[];
    await call(env,{'x-mcp-conn':'spoofed'},name,args);
    assert.equal(forwarded.at(-1)?.headers['x-mcp-conn'],await keyId(MCP_KEY),name);
  }
});
