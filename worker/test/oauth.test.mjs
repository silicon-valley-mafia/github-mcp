import {AuthGuard, reserveMetadata} from '../src/auth-guard.js';
import {guard as loginGuard, FAIL_MAX_ALL} from '../src/auth-guard.js';
// #76 A1: OAuth 2.1 sign-in for chat apps (worker/src/oauth.js), end to end through the Worker's fetch handler.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { _resetOAuth, sign, verify, redirectOk, redirectMatches, authServerMetadata, oauthSweep } from "../src/oauth.js";
import { applySettings } from "../src/admin.js";
import { keyId, _resetRate } from "../src/profiles.js";

const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const PW = "owner-master-password-1";
const HOST = "https://github-mcp.example.workers.dev";
const CB = "https://claude.ai/api/mcp/auth_callback";

function kv() {
  const m = new Map();
  return {
    m,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
    async list({ prefix = "" } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
  };
}
function setup(over = {}) {
  _resetMemory(); _resetOAuth(); _resetRate();
  const STATE = kv();
  STATE.m.set("tools", JSON.stringify({ tools: [{ name: "get_file_contents", inputSchema: {} }, { name: "create_or_update_file", inputSchema: {} }] }));
  STATE.m.set("runner", JSON.stringify({ url: "https://quiet-marble-otter.trycloudflare.com", at: Date.now(), run_id: "1" }));
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "example-owner/github-mcp", STATE, OAUTH: "on",
    ADMIN_MASTER_PASSWORD: PW, TOOL_LISTING: "full", WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", ...over };
  return { env, ctx: { waitUntil() {} } };
}
const call = (env, ctx, path, init = {}) => worker.fetch(new Request(`${HOST}${path}`, init), env, ctx);
const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
const rpc = (method, params, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const mcp = (env, ctx, token, method = "tools/list", params) => call(env, ctx, "/mcp", { method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: rpc(method, params) });
const b64u = (u8) => Buffer.from(u8).toString("base64url");
const VERIFIER = "verifier-" + "x".repeat(50);
const challengeOf = async (v) => b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))));

async function register(env, ctx, body = {}) {
  const r = await call(env, ctx, "/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [CB], ...body }) });
  return { status: r.status, j: await r.json() };
}
async function consent(env, ctx, clientId, extra = {}) {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CB, code_challenge: await challengeOf(VERIFIER),
    code_challenge_method: "S256", state: "st-123", resource: `${HOST}/mcp`, scope: "mcp", ...extra });
  return call(env, ctx, `/oauth/authorize?${q}`);
}
const reqOf = (html) => /name="req" value="([^"]+)"/.exec(html)[1];
async function approve(env, ctx, req, password = PW, decision = "approve") {
  return call(env, ctx, "/oauth/authorize", form({ req, password, decision }));
}
async function signIn(env, ctx, reg = {}) {
  const { status: registrationStatus, j: client } = await register(env, ctx, reg);
  assert.equal(registrationStatus, 201, 'DCR registration must succeed before consent');
  assert.ok(client.client_id, 'DCR registration must return a client ID');
  const page = await consent(env, ctx, client.client_id);
  const r = await approve(env, ctx, reqOf(await page.text()));
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  const t = await call(env, ctx, "/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: client.client_id, code_verifier: VERIFIER }));
  return { client, code, tok: await t.json(), status: t.status };
}

async function approvalFixture(over = {}, state = {}) {
  const { env, ctx } = setup(over);
  const salt = '0123456789abcdef';
  const pass_hash = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(salt + 'test-code'))).toString('hex');
  await env.STATE.put('admin', JSON.stringify({ enabled: true, mode: 'both', salt, pass_hash, ...state }));
  const { j: { client_id } } = await register(env, ctx);
  const req = reqOf(await (await consent(env, ctx, client_id)).text());
  return { env, ctx, client_id, submit: value => approve(env, ctx, req, value) };
}
for (const [label, value, over] of [['master password', PW, {}], ['active passcode', 'test-code', {}],
  ['passcode without master', 'test-code', { ADMIN_MASTER_PASSWORD: undefined }]]) {
  test(`S6m-03: approval accepts ${label}`, async () => {
    const { submit } = await approvalFixture(over);
    const r = await submit(value);
    assert.equal(r.status, 302);
    assert.ok(new URL(r.headers.get('location')).searchParams.get('code'));
  });
}
test('S6m-03: neither credential matches; one generic refusal costs exactly one miss', async () => {
  const { env, submit } = await approvalFixture();
  const r = await submit('incorrect');
  assert.equal(r.status, 401);
  assert.match(await r.text(), /Wrong password or passcode \(4 tries left/);
  assert.equal((await loginGuard.check(env, 'oauth', 'unknown')).left, 4);
  assert.equal((await submit('test-code')).status, 302);
  assert.equal((await loginGuard.check(env, 'oauth', 'unknown')).left, 5);
});
for (const [name, state] of [['expired', {expires_at:new Date(0).toISOString()}], ['disabled', {enabled:false}], ['missing', {pass_hash:null}]]) {
  test(`S6m-03: ${name} passcode cannot approve`, async () => {
    const { submit } = await approvalFixture({}, state);
    assert.equal((await submit('test-code')).status, 401);
  });
}
const offlineGuard = { idFromName: n => n, get: () => ({ fetch: async () => { throw Error('offline'); } }) };
async function expectUnavailable(r) {
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'temporarily_unavailable');
}
test('S6m-04: failed guard claim leaves code available for retry', async () => {
  const { env, ctx, client_id, submit } = await approvalFixture();
  const code = new URL((await submit(PW)).headers.get('location')).searchParams.get('code');
  const exchange = () => call(env, ctx, '/oauth/token', form({ grant_type:'authorization_code', client_id, code, redirect_uri:CB, code_verifier:VERIFIER }));
  env.AUTH_GUARD = offlineGuard;
  await expectUnavailable(await exchange());
  delete env.AUTH_GUARD;
  assert.equal((await exchange()).status, 200);
});
for (const op of ['refresh', 'access_token', 'refresh_token']) {
  test(`S6m-04: guard outage returns 503 without KV mutation for ${op}`, async () => {
    const { env, ctx } = setup();
    const { client: {client_id}, tok } = await signIn(env, ctx);
    const key = 'oauth_grant:' + tok.refresh_token.split('.')[1];
    const before = await env.STATE.get(key);
    assert.ok(before);
    env.AUTH_GUARD = offlineGuard;
    await expectUnavailable(await (op === 'refresh' ? refreshGrant(env, ctx, client_id, tok.refresh_token) :
      call(env, ctx, '/oauth/revoke', form({ client_id, token:tok[op] }))));
    assert.equal(await env.STATE.get(key), before);
  });
}

const longRegistration = tail => ({ redirect_uris: [CB, `https://client.example/${'x'.repeat(400)}`, `https://client.example/${tail}`] });
const refreshGrant = (env, ctx, client_id, refresh_token) => call(env, ctx, '/oauth/token',
  form({ grant_type: 'refresh_token', client_id, refresh_token }));

test('S6m-01: a different registered client sharing 600 characters cannot refresh or revoke', async () => {
  const { env, ctx } = setup();
  const { client, tok, status } = await signIn(env, ctx, longRegistration('a'));
  assert.equal(status, 200);
  const other = await register(env, ctx, longRegistration('b'));
  assert.equal(other.status, 201);
  const id = other.j.client_id;
  assert.notEqual(id, client.client_id);
  assert.equal(id.slice(0, 600), client.client_id.slice(0, 600));
  const denied = await refreshGrant(env, ctx, id, tok.refresh_token);
  assert.equal((await denied.json()).error, 'invalid_grant');
  for (const token of [tok.access_token, tok.refresh_token]) {
    assert.equal((await call(env, ctx, '/oauth/revoke', form({ client_id: id, token }))).status, 200);
  }
  assert.equal((await refreshGrant(env, ctx, client.client_id, tok.refresh_token)).status, 200);
});

test('S6m-01: a legacy prefix-only grant still refreshes', async () => {
  const { env, ctx } = setup();
  const { client, tok, status } = await signIn(env, ctx, longRegistration('legacy'));
  assert.equal(status, 200);
  const key = `oauth_grant:${tok.refresh_token.split('.')[1]}`;
  const grant = await env.STATE.get(key, 'json');
  assert.equal(grant.client_id, client.client_id.slice(0, 600));
  assert.equal(grant.client_sha256, Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(client.client_id))).toString('hex'));
  delete grant.client_sha256;
  await env.STATE.put(key, JSON.stringify(grant));
  assert.equal((await refreshGrant(env, ctx, client.client_id, tok.refresh_token)).status, 200);
});

test('S6m-02: access-token revoke blocks refresh even with stale KV after rotation', async () => {
  const { env, ctx } = setup();
  const { client, tok, status } = await signIn(env, ctx);
  assert.equal(status, 200);
  const storage = kv();
  const obj = new AuthGuard({ storage, blockConcurrencyWhile: fn => fn() }, env);
  env.AUTH_GUARD = { idFromName: name => name, get: () => ({ fetch: (url, init) => obj.fetch(new Request(url, init)) }) };
  const rotated = await refreshGrant(env, ctx, client.client_id, tok.refresh_token);
  assert.equal(rotated.status, 200);
  const { access_token, refresh_token } = await rotated.json();
  const gid = refresh_token.split('.')[1];
  const key = `oauth_grant:${gid}`;
  const stale = await env.STATE.get(key);
  assert.ok(stale && storage.m.has(`grant:${gid}`));
  const revoked = await call(env, ctx, '/oauth/revoke', form({ client_id: client.client_id, token: access_token }));
  assert.equal(revoked.status, 200);
  assert.equal(await env.STATE.get(key), null);
  assert.equal(storage.m.get(`grant:${gid}`).gone, true);
  await env.STATE.put(key, stale);
  const denied = await refreshGrant(env, ctx, client.client_id, refresh_token);
  assert.equal((await denied.json()).error, 'invalid_grant');
  assert.equal(await env.STATE.get(key), stale);
});

test("OAUTH off (default): no OAuth routes, plain Bearer challenge, API key works", async () => {
  const { env, ctx } = setup({ OAUTH: undefined });
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server", "/oauth/token"]) {
    assert.equal((await call(env, ctx, p)).status, 404, p);
  }
  const r = await mcp(env, ctx, "nope");
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("www-authenticate"), "Bearer");
  assert.equal((await mcp(env, ctx, MCP_KEY, "ping")).status, 200);
});

test("discovery: 401 names the resource metadata; metadata documents are complete", async () => {
  const { env, ctx } = setup();
  const r = await call(env, ctx, "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: rpc("initialize", {}) });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("www-authenticate"), `Bearer resource_metadata="${HOST}/.well-known/oauth-protected-resource/mcp"`);
  const bad = await mcp(env, ctx, "gma.x.y");
  assert.match(bad.headers.get("www-authenticate"), /error="invalid_token"/);
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const j = await (await call(env, ctx, p)).json();
    assert.equal(j.resource, `${HOST}/mcp`);
    assert.deepEqual(j.authorization_servers, [HOST]);
  }
  const as = await (await call(env, ctx, "/.well-known/oauth-authorization-server")).json();
  assert.deepEqual(as, authServerMetadata(HOST));
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.equal(as.registration_endpoint, `${HOST}/oauth/register`);
  const pre = await call(env, ctx, "/oauth/token", { method: "OPTIONS" });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  assert.equal((await mcp(env, ctx, MCP_KEY, "ping")).status, 200, "API key still works with OAUTH=on");
});

test("full sign-in: DCR -> consent with password -> code -> tokens -> /mcp; new connection is read-only and labelled", async () => {
  const { env, ctx } = setup();
  const { status, j } = await register(env, ctx);
  assert.equal(status, 201);
  assert.match(j.client_id, /^gmc\./);
  assert.equal(j.token_endpoint_auth_method, "none");
  assert.equal(j.client_secret, undefined);
  assert.equal(env.STATE.m.size, 2, "registration writes nothing to KV");

  const page = await consent(env, ctx, j.client_id);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, /<b>Claude<\/b> wants to use/);
  const r = await approve(env, ctx, reqOf(html));
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("location"));
  assert.equal(`${loc.origin}${loc.pathname}`, CB);
  assert.equal(loc.searchParams.get("state"), "st-123");
  assert.equal(loc.searchParams.get("iss"), HOST);
  const code = loc.searchParams.get("code");
  assert.match(code, /^gmk\./);

  const t = await call(env, ctx, "/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: j.client_id, code_verifier: VERIFIER, resource: `${HOST}/mcp` }));
  assert.equal(t.status, 200);
  const tok = await t.json();
  assert.equal(tok.token_type, "Bearer");
  assert.equal(tok.expires_in, 3600);
  assert.match(tok.access_token, /^gma\./);
  assert.match(tok.refresh_token, /^gmr\.[a-f0-9]{32}\.[a-f0-9]{64}$/);
  const grantKey = [...env.STATE.m.keys()].find((k) => k.startsWith("oauth_grant:"));
  assert.ok(grantKey);
  assert.ok(!env.STATE.m.get(grantKey).includes(tok.refresh_token.split(".")[2]), "refresh token kept only as a hash");

  const list = await (await mcp(env, ctx, tok.access_token)).json();
  const names = list.result.tools.map((x) => x.name);
  assert.ok(names.includes("get_file_contents"));
  assert.ok(!names.includes("create_or_update_file"), "read-only: write tools hidden");
  const w = await (await mcp(env, ctx, tok.access_token, "tools/call", { name: "create_or_update_file", arguments: { owner: "o", repo: "r", path: "a", content: "x", message: "m", branch: "b" } })).json();
  assert.match(w.result.content[0].text, /PERMISSION_DENIED/);

  const conn = await keyId(`oauth:${grantKey.split(":")[1]}`);
  const profiles = JSON.parse(env.STATE.m.get("profiles"));
  assert.equal(profiles.connections[conn].label, "OAuth: Claude");
  assert.equal(profiles.connections[conn].tier, "read-only");
});

test("code: the sole registered redirect may be omitted at both endpoints", async () => {
  const { env, ctx } = setup();
  const { j: { client_id } } = await register(env, ctx);
  const query = new URLSearchParams({ response_type: "code", client_id, code_challenge: await challengeOf(VERIFIER), code_challenge_method: "S256" });
  const page = await call(env, ctx, `/oauth/authorize?${query}`);
  const r = await approve(env, ctx, reqOf(await page.text()));
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  const base = { grant_type: "authorization_code", code, client_id, code_verifier: VERIFIER };
  const wrong = await call(env, ctx, "/oauth/token", form({ ...base, redirect_uri: CB + "/" }));
  assert.equal((await wrong.json()).error, "invalid_grant");
  assert.equal((await call(env, ctx, "/oauth/token", form(base))).status, 200);
});

test("code: single use; wrong PKCE verifier, other client, other redirect_uri refused", async () => {
  const { env, ctx } = setup();
  const { j } = await register(env, ctx);
  const { j: other } = await register(env, ctx, { client_name: "Other" });
  const page = await consent(env, ctx, j.client_id);
  const r = await approve(env, ctx, reqOf(await page.text()));
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  const tokenWith = async (o) => (await call(env, ctx, "/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: j.client_id, code_verifier: VERIFIER, ...o }))).json();
  assert.equal((await tokenWith({ code_verifier: "wrong-" + "y".repeat(50) })).error, "invalid_grant");
  assert.equal((await tokenWith({ client_id: other.client_id })).error, "invalid_grant");
  const omitted = await call(env, ctx, "/oauth/token", form({ grant_type: "authorization_code", code, client_id: j.client_id, code_verifier: VERIFIER }));
  assert.equal((await omitted.json()).error, "invalid_grant");
  assert.equal((await tokenWith({ redirect_uri: "" })).error, "invalid_grant");
  assert.equal((await tokenWith({ redirect_uri: "https://evil.example/cb" })).error, "invalid_grant");
  assert.equal((await tokenWith({ resource: "https://elsewhere.example/mcp" })).error, "invalid_target");
  assert.ok((await tokenWith({})).access_token, "the right request still works after refused tries");
  const again = await tokenWith({});
  assert.equal(again.error, "invalid_grant");
  assert.match(again.error_description, /already used/);
});

test("consent: wrong password re-shows the page; 5 failures lock; deny returns access_denied; expired page refused", async () => {
  const { env, ctx } = setup();
  const { j } = await register(env, ctx);
  const req = reqOf(await (await consent(env, ctx, j.client_id)).text());
  for (let i = 0; i < 5; i++) {
    const r = await approve(env, ctx, req, "wrong");
    assert.equal(r.status, 401);
    assert.match(await r.text(), /Wrong password/);
  }
  const locked = await approve(env, ctx, req, PW);
  assert.equal(locked.status, 429, "even the right password waits for the lock");
  // Clear the fallback counter explicitly; no refusal writes to KV.
  await loginGuard.clear(env,'oauth','unknown');
  assert.equal((await approve(env, ctx, req, "wrong")).status, 401);
  assert.equal((await approve(env, ctx, req, PW)).status, 302);
  assert.equal((await loginGuard.check(env,'oauth','unknown')).left,5,'correct password clears earlier misses');
  const deny = await approve(env, ctx, req, "", "deny");
  assert.equal(deny.status,403);
  assert.equal(deny.headers.get('location'),null);
  assert.match(await deny.text(),/access_denied/);
  const old = await sign(env, "gmq", { c: j.client_id, n: "x", ru: CB, ch: "c".repeat(43), st: "", exp: Date.now() - 1 });
  assert.equal((await approve(env, ctx, old)).status, 400);
  const forged = req.slice(0, -2) + (req.endsWith("AA") ? "BB" : "AA");
  assert.equal((await approve(env, ctx, forged)).status, 400);
  const noPw = setup({ ADMIN_MASTER_PASSWORD: undefined });
  const { j: c2 } = await register(noPw.env, noPw.ctx);
  const r2 = await approve(noPw.env, noPw.ctx, reqOf(await (await consent(noPw.env, noPw.ctx, c2.client_id)).text()), "anything");
  assert.equal(r2.status, 503);
});

test('authorize: invalid clients, callbacks, PKCE, response types and resources stay on local pages', async () => {
  const { env, ctx } = setup();
  const { j } = await register(env, ctx);
  let r = await consent(env, ctx, "not-a-client");
  assert.equal(r.status, 400);
  assert.equal(r.headers.get("location"), null);
  r = await consent(env, ctx, j.client_id, { redirect_uri: "https://evil.example/cb" });
  assert.equal(r.status, 400);
  assert.equal(r.headers.get("location"), null);
  for (const [extra, expected] of [[{code_challenge_method:'plain'},'invalid_request'],
    [{code_challenge:''},'invalid_request'], [{code_challenge:'bad'},'invalid_request'],
    [{resource:'https://elsewhere.example/mcp'},'invalid_target'], [{response_type:'token'},'unsupported_response_type']]) {
    r = await consent(env,ctx,j.client_id,extra);
    assert.equal(r.status,400);
    assert.equal(r.headers.get('location'),null);
    assert.match(r.headers.get('content-type'),/text\/html/);
    assert.ok((await r.text()).includes(expected));
  }
});

test('consent: browser approval navigates only after authentication; public and confidential clients exchange codes',async () => {
  for (const [name,method] of [['ChatGPT','none'],['Claude','none'],['Copilot Studio','client_secret_post']]) {
    const {env,ctx}=setup();
    const redirect_uri='https://app.example/callback/return?tenant=example&tab=1';
    const {j}=await register(env,ctx,{client_name:name,redirect_uris:[redirect_uri],token_endpoint_auth_method:method});
    const page=await consent(env,ctx,j.client_id,{redirect_uri});
    assert.match(page.headers.get('content-security-policy'),/form-action 'self';/);
    const html=await page.text();
    assert.ok(html.includes(redirect_uri.replace('&','&amp;')));
    assert.match(html,/name not verified/i);
    assert.match(html,/Registered \d{4}-/);
    const post=form({req:reqOf(html),password:PW,decision:'approve'});
    post.headers['sec-fetch-mode']='navigate';
    const approved=await call(env,ctx,'/oauth/authorize',post);
    assert.equal(approved.status,200);
    const body=await approved.text();
    const nonce=/<script nonce="([a-f0-9]+)">/.exec(body)[1];
    assert.ok(approved.headers.get('content-security-policy').includes(`'nonce-${nonce}'`));
    const dest=new URL(/id="callback" href="([^"]+)"/.exec(body)[1].replaceAll('&amp;','&'));
    assert.ok(dest.href.startsWith(redirect_uri+'&'));
    assert.equal(dest.searchParams.get('state'),'st-123');
    assert.equal(dest.searchParams.get('iss'),HOST);
    const token=await call(env,ctx,'/oauth/token',form({grant_type:'authorization_code',code:dest.searchParams.get('code'),
      redirect_uri,client_id:j.client_id,code_verifier:VERIFIER,...(j.client_secret?{client_secret:j.client_secret}:{})}));
    assert.equal(token.status,200,name);
    assert.ok((await token.json()).access_token);
  }
});

test('OAuth global lock: only a recent admin address can try, and five mistakes lock it too',async()=>{
  const {env,ctx}=setup();
  const {j}=await register(env,ctx);
  const req=reqOf(await (await consent(env,ctx,j.client_id)).text());
  const attempt=async (ip,password)=>{
    const init=form({req,password,decision:'approve'});
    init.headers['cf-connecting-ip']=ip;
    init.headers.accept='text/html'; // not a browser navigation; still expect 302
    return (await call(env,ctx,'/oauth/authorize',init)).status;
  };
  const trusted='203.0.113.1', other='203.0.113.2';
  await loginGuard.success(env,'admin',trusted);
  await loginGuard.success(env,'oauth',other);
  for(let i=0;i<FAIL_MAX_ALL;i++) await loginGuard.fail(env,'oauth',`192.0.2.${i}`);
  assert.equal(await attempt(other,PW),429,'OAuth alone never grants trust');
  assert.equal((await approve(env,ctx,req,PW)).status,429,'missing address');
  assert.equal(await attempt(trusted,PW),302);
  assert.equal(await attempt(other,PW),429);
  for(let i=0;i<5;i++) assert.equal(await attempt(trusted,'wrong'),429);
  assert.equal(await attempt(trusted,PW),429,'address lock takes precedence');
});
test("app name is HTML-escaped on the consent page", async () => {
  const { env, ctx } = setup();
  const { j } = await register(env, ctx, { client_name: `<script>alert(1)</script>"x` });
  const html = await (await consent(env, ctx, j.client_id)).text();
  assert.ok(!html.includes("<script>alert"));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;&quot;x/);
});

test("registration rules: redirect URIs, auth methods, grant types", async () => {
  const { env, ctx } = setup();
  for (const bad of [[], ["http://example.com/cb"], ["javascript:alert(1)"], ["https://a.example/cb#frag"], ["data:text/html,x"]]) {
    const { status, j } = await register(env, ctx, { redirect_uris: bad });
    assert.equal(status, 400, JSON.stringify(bad));
    assert.match(j.error, /invalid_redirect_uri/);
  }
  assert.equal((await register(env, ctx, { token_endpoint_auth_method: "private_key_jwt" })).status, 400);
  assert.equal((await register(env, ctx, { grant_types: ["client_credentials"] })).status, 400);
  assert.equal((await register(env, ctx, { redirect_uris: ["http://127.0.0.1:33418/callback", "cursor://anysphere.cursor-retrieval/oauth/cb"] })).status, 201);
  assert.ok(redirectOk("http://localhost:8080/cb") && redirectOk("http://[::1]/cb") && !redirectOk("http://10.0.0.1/cb"));
  assert.ok(redirectMatches("http://127.0.0.1:1000/cb", "http://127.0.0.1:2000/cb"), "loopback port may change");
  assert.ok(!redirectMatches("http://127.0.0.1/cb", "http://127.0.0.1/other"));
  assert.ok(!redirectMatches("https://a.example/cb", "https://a.example:444/cb"), "https must match exactly");
  const other = setup({ RUNNER_KEY: "another-runner-key-cccccccccccc" });
  const { j } = await register(env, ctx);
  assert.equal((await consent(other.env, other.ctx, j.client_id)).status, 400, "client ids are signed: another key rejects them");
});

test("refresh: rotates; old refresh token works only during the grace period; revoke ends the sign-in at once", async () => {
  const { env, ctx } = setup();
  const { client, tok } = await signIn(env, ctx);
  const refresh = (rt, cid = client.client_id) => call(env, ctx, "/oauth/token", form({ grant_type: "refresh_token", refresh_token: rt, client_id: cid }));
  const r1 = await (await refresh(tok.refresh_token)).json();
  assert.ok(r1.access_token && r1.refresh_token && r1.refresh_token !== tok.refresh_token);
  const r2 = await (await refresh(tok.refresh_token)).json();
  assert.ok(r2.access_token, "old token accepted once more within the grace period (client retry)");
  const g = [...env.STATE.m.entries()].find(([k]) => k.startsWith("oauth_grant:"));
  const grant = JSON.parse(g[1]);
  // G12: both answers of a doubled refresh stay valid (the app keeps whichever one it got - no sign-out)
  assert.equal(grant.hashes.filter((e) => e.until === 0).length, 2, "r1 and r2 both current");
  grant.hashes = grant.hashes.map((e) => (e.until ? { ...e, until: Date.now() - 1 } : e)); // tok's grace is over
  env.STATE.m.set(g[0], JSON.stringify(grant));
  assert.equal((await (await refresh(tok.refresh_token.slice(0, -4) + "0000")).json()).error, "invalid_grant");
  const { j: other } = await register(env, ctx, { client_name: "Other" });
  assert.equal((await (await refresh(r2.refresh_token, other.client_id)).json()).error, "invalid_grant", "another app cannot use it");
  assert.equal((await mcp(env, ctx, r2.access_token, "ping")).status, 200);
  const rv = await call(env, ctx, "/oauth/revoke", form({ token: r2.refresh_token, client_id: client.client_id }));
  assert.equal(rv.status, 200);
  assert.equal((await mcp(env, ctx, r2.access_token, "ping")).status, 401, "access tokens of a revoked sign-in stop at once");
  assert.equal((await mcp(env, ctx, tok.access_token, "ping")).status, 401);
  assert.equal((await (await refresh(r2.refresh_token)).json()).error, "invalid_grant");
});

test("access tokens: tampered, expired, other audience, other kind -> 401", async () => {
  const { env, ctx } = setup();
  const { tok } = await signIn(env, ctx);
  assert.equal((await mcp(env, ctx, tok.access_token, "ping")).status, 200);
  const p = tok.access_token.split(".");
  const payload = JSON.parse(Buffer.from(p[1], "base64url").toString());
  const tampered = `${p[0]}.${Buffer.from(JSON.stringify({ ...payload, exp: payload.exp + 1e9 })).toString("base64url")}.${p[2]}`;
  assert.equal((await mcp(env, ctx, tampered, "ping")).status, 401);
  const expired = await sign(env, "gma", { ...payload, exp: Date.now() - 1000 });
  assert.equal((await mcp(env, ctx, expired, "ping")).status, 401);
  const elsewhere = await sign(env, "gma", { ...payload, aud: "https://other.example/mcp" });
  assert.equal((await mcp(env, ctx, elsewhere, "ping")).status, 401);
  const wrongKind = await sign(env, "gmk", payload);
  assert.equal((await mcp(env, ctx, "gma." + wrongKind.split(".").slice(1).join("."), "ping")).status, 401);
  assert.equal((await mcp(env, ctx, tok.refresh_token, "ping")).status, 401, "a refresh token is not an access token");
  const off = { ...env, OAUTH: "off" };
  assert.equal((await mcp(off, ctx, tok.access_token, "ping")).status, 401, "OAUTH=off: tokens stop working");
});

test("confidential DCR client: secret required at /token (form or Basic)", async () => {
  const { env, ctx } = setup();
  const { j } = await register(env, ctx, { token_endpoint_auth_method: "client_secret_post" });
  assert.ok(j.client_secret);
  const page = await consent(env, ctx, j.client_id);
  const loc = (await approve(env, ctx, reqOf(await page.text()))).headers.get("location");
  const code = new URL(loc).searchParams.get("code");
  const base = { grant_type: "authorization_code", code, redirect_uri: CB, code_verifier: VERIFIER };
  let r = await call(env, ctx, "/oauth/token", form({ ...base, client_id: j.client_id }));
  assert.equal(r.status, 401);
  r = await call(env, ctx, "/oauth/token", form({ ...base, client_id: j.client_id, client_secret: "nope" }));
  assert.equal(r.status, 401);
  const basic = Buffer.from(`${encodeURIComponent(j.client_id)}:${encodeURIComponent(j.client_secret)}`).toString("base64");
  r = await call(env, ctx, "/oauth/token", { ...form(base), headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` } });
  assert.equal(r.status, 200);
  assert.ok((await r.json()).access_token);
});

test("Client ID Metadata Document (URL client_id): fetched, checked, cached", async () => {
  const { env, ctx } = setup();
  const DOC = "https://app.example/oauth/client.json";
  let fetches = 0;
  let doc = { client_id: DOC, client_name: "Doc App", redirect_uris: [CB], token_endpoint_auth_method: "none" };
  const real = globalThis.fetch;
  let redirectTo = null;
  globalThis.fetch = async (url, init = {}) => {
    fetches++; assert.equal(String(url), DOC);
    // Workers throw on redirect:"error" (needs a compat flag) - this broke Claude's CIMD sign-in live.
    assert.equal(init.redirect, "manual", "CIMD fetch must use redirect:manual");
    if (redirectTo) return new Response(null, { status: 302, headers: { location: redirectTo } });
    return new Response(JSON.stringify(doc), { headers: { "content-type": "application/json" } });
  };
  try {
    const page = await consent(env, ctx, DOC);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<b>Doc App<\/b>/);
    const code = new URL((await approve(env, ctx, reqOf(html))).headers.get("location")).searchParams.get("code");
    const t = await call(env, ctx, "/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: DOC, code_verifier: VERIFIER }));
    assert.equal(t.status, 200);
    assert.equal(fetches, 1, "document cached");
    _resetOAuth();
    doc = { ...doc, client_id: "https://someone-else.example/client.json" };
    assert.equal((await consent(env, ctx, DOC)).status, 400, "client_id inside must equal the URL");
    _resetOAuth();
    doc = { ...doc, client_id: DOC, redirect_uris: ["https://other.example/cb"] };
    assert.equal((await consent(env, ctx, DOC)).status, 400, "redirect_uri must be listed in the document");
    assert.equal((await consent(env, ctx, "https://app.example/")).status, 400, "URL client_id needs a path");
    assert.equal((await consent(env, ctx, "http://app.example/c.json")).status, 400, "https only");
    // ChatGPT's real document (2026-12-05): prefers private_key_jwt but also lists none -> negotiate none, not refuse.
    _resetOAuth();
    doc = { client_id: DOC, client_name: "ChatGPT", redirect_uris: [CB], token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"], jwks_uri: "https://app.example/oauth/jwks.json" };
    const neg = await consent(env, ctx, DOC);
    assert.equal(neg.status, 200, "none is in the client's list: accepted");
    const code2 = new URL((await approve(env, ctx, reqOf(await neg.text()))).headers.get("location")).searchParams.get("code");
    const t2 = await call(env, ctx, "/oauth/token", form({ grant_type: "authorization_code", code: code2, redirect_uri: CB, client_id: DOC, code_verifier: VERIFIER }));
    assert.equal(t2.status, 200, "token exchange as a public client (none + PKCE)");
    _resetOAuth();
    doc = { ...doc, token_endpoint_auth_methods_supported: ["private_key_jwt"] };
    const only = await consent(env, ctx, DOC);
    assert.equal(only.status, 400, "none not in the list: refused");
    assert.match(await only.text(), /client metadata document could not be used/);
    _resetOAuth();
    doc = { client_id: DOC, client_name: "Old", redirect_uris: [CB], token_endpoint_auth_method: "client_secret_basic" };
    assert.equal((await consent(env, ctx, DOC)).status, 400, "no plural field: the singular stays binding");
    redirectTo = "https://evil.example/doc.json"; _resetOAuth();
    const red = await consent(env, ctx, DOC);
    assert.equal(red.status, 400, "a redirecting metadata document is refused");
    const refusal=await red.text();
    assert.match(refusal,/client metadata document could not be used/);
    assert.doesNotMatch(refusal,/HTTP 302|app\.example|evil\.example/);
  } finally { globalThis.fetch = real; }
});

test('S4b: metadata diagnostics contain the local category, never remote text or client URL',async()=>{
  const {env,ctx}=setup();
  const events=[];
  env.AUTH_GUARD={idFromName:name=>name,get:name=>({fetch:async(url,init)=>{
    const message=JSON.parse(init.body);
    if(name==='admin-events' && message.op==='ev') events.push(...message.args.events);
    return Response.json({ok:true});
  }})};
  const original=globalThis.fetch;
  globalThis.fetch=async()=>new Response('private-response-fragment');
  try {
    const r=await consent(env,ctx,'https://metadata.example/diagnostic?private-query');
    assert.equal(r.status,400);
    assert.doesNotMatch(await r.text(),/private-|invalid JSON|metadata\.example/);
    assert.equal(events.length,1);
    assert.match(events[0].text,/invalid JSON/);
    assert.doesNotMatch(JSON.stringify(events),/private-|metadata\.example/);
  } finally {globalThis.fetch=original; _resetOAuth();}
});

test('S4b: metadata rejects literal/local hosts, hides fetch errors and charges only uncached requests',async()=>{
  const {env,ctx}=setup();
  const original=globalThis.fetch;
  let hits=0;
  globalThis.fetch=async()=>{
    hits++;
    if(hits===1) throw new Error('private-detail');
    if(hits===2) return new Response('private-detail');
    return new Response('private-detail',{status:503});
  };
  try {
    for(const host of ['127.0.0.1','[::1]','[::ffff:127.0.0.1]','2130706433','0x7f000001','127.1','0177.0.0.1','localhost','x.localhost.','test.LOCAL','test.internal.','example.com:8443']) {
      const denied=await consent(env,ctx,`https://${host}/doc`);
      assert.equal(denied.status,400,host);
      assert.match(await denied.text(),/client metadata document could not be used/);
    }
    assert.equal(hits,0);
    const url=i=>`https://metadata.example:443/client-${i}`;
    let fixed;
    for(let i=0;i<20;i++) {
      const r=await consent(env,ctx,url(i));
      assert.equal(r.status,400);
      const body=await r.text();
      fixed ??= body;
      assert.equal(body,fixed);
      assert.doesNotMatch(body,/private-detail|503|metadata\.example/);
    }
    assert.equal((await consent(env,ctx,url(0))).status,400,'cached error is free');
    assert.equal((await consent(env,ctx,url(20))).status,429);
    assert.equal((await call(env,ctx,'/oauth/token',form({client_id:url(20),grant_type:'authorization_code'}))).status,429);
    assert.equal((await call(env,ctx,'/oauth/revoke',form({client_id:url(20),token:'unknown'}))).status,200);
    assert.equal(hits,20);
    const fresh=form({client_id:url(20),grant_type:'authorization_code'});
    fresh.headers['cf-connecting-ip']='192.0.2.44';
    assert.equal((await call(env,ctx,'/oauth/token',fresh)).status,401);
    assert.equal(hits,21);
  } finally {globalThis.fetch=original; _resetOAuth();}
});
test('known metadata URL survives global exhaustion; refresh and revoke require the bound grant, not fetch',async()=>{
  const {env,ctx}=setup(), original=globalThis.fetch;
  const id='https://known.example/client', other='https://other.example/client';
  let hits=0;
  globalThis.fetch=async()=>{hits++;return Response.json({client_id:id,redirect_uris:[CB]});};
  try {
    const initial=await consent(env,ctx,id);
    assert.equal(initial.status,200);
    assert.equal((await approve(env,ctx,reqOf(await initial.text()))).status,302,'owner approval earns the exemption');
    for(let i=0;i<199;i++) assert.equal(await reserveMetadata(env,`192.0.2.${i}`),true);
    _resetOAuth();
    assert.equal((await consent(env,ctx,other)).status,429);
    const page=await consent(env,ctx,id);
    assert.equal(page.status,200); assert.equal(hits,2);
    const approved=await approve(env,ctx,reqOf(await page.text()));
    const code=new URL(approved.headers.get('location')).searchParams.get('code');
    const exchange=await call(env,ctx,'/oauth/token',form({grant_type:'authorization_code',client_id:id,redirect_uri:CB,code,code_verifier:VERIFIER}));
    assert.equal(exchange.status,200);
    const first=await exchange.json();
    _resetOAuth();
    const refresh=(client_id,refresh_token)=>call(env,ctx,'/oauth/token',form({client_id,grant_type:'refresh_token',refresh_token}));
    const revoke=(client_id,token)=>call(env,ctx,'/oauth/revoke',form({client_id,token}));
    assert.equal((await refresh(other,first.refresh_token)).status,400);
    assert.equal((await revoke(other,first.refresh_token)).status,200);
    const renewed=await refresh(id,first.refresh_token);
    assert.equal(renewed.status,200);
    const next=await renewed.json();
    assert.equal((await revoke(id,next.refresh_token)).status,200);
    assert.equal((await refresh(id,next.refresh_token)).status,400);
    assert.equal(hits,2,'no network lookup for refresh or revocation');
  } finally {globalThis.fetch=original;_resetOAuth();}
});
test('pre-existing URL grant survives cold seeding and rotates without approval or a metadata request',async()=>{
  const {env,ctx}=setup(), original=globalThis.fetch;
  const id='https://existing.example/client', gid='9'.repeat(32);
  const refresh_token=`gmr.${gid}.${'1'.repeat(64)}`;
  const refresh_hash=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(refresh_token))).toString('hex');
  const grant={gid,client_id:id,client_name:'Existing',conn:await keyId(`oauth:${gid}`),created:new Date().toISOString(),refresh_hash,hashes:[{h:refresh_hash,until:0}]};
  const key=`oauth_grant:${gid}`;
  await env.STATE.put(key,JSON.stringify(grant));
  const access=await sign(env,'gma',{g:gid,aud:`${HOST}/mcp`,exp:Date.now()+60000});
  let hits=0;
  globalThis.fetch=async()=>{hits++;return Response.json({client_id:id,redirect_uris:[CB]});};
  try {
    for(let i=0;i<200;i++) assert.equal(await reserveMetadata(env,`192.0.2.${i}`),true);
    assert.equal(await env.STATE.get(key),JSON.stringify(grant),'seeding is read-only');
    assert.equal((await mcp(env,ctx,access,'ping')).status,200);
    const renewed=await call(env,ctx,'/oauth/token',form({client_id:id,grant_type:'refresh_token',refresh_token}));
    assert.equal(renewed.status,200); assert.ok((await renewed.json()).refresh_token);
    assert.equal(hits,0);
    assert.equal((await consent(env,ctx,id)).status,200);
    assert.equal(hits,1);
  } finally {globalThis.fetch=original;_resetOAuth();}
});

test('valid outsider documents, denial and incorrect passwords cannot earn or evict an exemption',async()=>{
  const {env,ctx}=setup(), original=globalThis.fetch;
  let hits=0;
  globalThis.fetch=async url=>{hits++;return Response.json({client_id:String(url),redirect_uris:[CB]});};
  const owner='https://approved.example/id';
  const other=i=>`https://unapproved.example/${i}`;
  try {
    const request=reqOf(await (await consent(env,ctx,owner)).text());
    assert.equal((await approve(env,ctx,request)).status,302);
    for(let i=0;i<101;i++) {
      const params=new URLSearchParams({client_id:other(i),redirect_uri:CB,response_type:'code',code_challenge_method:'S256',code_challenge:await challengeOf(VERIFIER)});
      const page=await call(env,ctx,`/oauth/authorize?${params}`,{headers:{'cf-connecting-ip':`192.0.2.${i}`}});
      assert.equal(page.status,200);
      if(i===0) assert.equal((await approve(env,ctx,reqOf(await page.text()),'', 'deny')).status,403);
      if(i===1) assert.equal((await approve(env,ctx,reqOf(await page.text()),'wrong')).status,401);
    }
    for(let i=0;i<98;i++) assert.equal(await reserveMetadata(env,`198.51.100.${i}`),true);
    _resetOAuth();
    for(const i of [0,1,100]) assert.equal((await consent(env,ctx,other(i))).status,429);
    assert.equal((await consent(env,ctx,owner)).status,200);
    assert.equal(hits,103);
  } finally {globalThis.fetch=original;_resetOAuth();}
});
test("grant cache expires after five seconds and KV errors never renew access", async (t) => {
  const { env, ctx } = setup();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { tok } = await signIn(env, ctx);
  const ping = async () => (await mcp(env, ctx, tok.access_token, "ping")).status;
  const get = env.STATE.get;
  env.STATE.get = async (key, type) => {
    if (key.startsWith("oauth_grant:")) throw new Error("KV unavailable");
    return get(key, type);
  };
  now += 4999;
  assert.equal(await ping(), 200);
  now++;
  assert.equal(await ping(), 401);
  assert.equal(await ping(), 401);
  env.STATE.get = get;
  assert.equal(await ping(), 200);
  await env.STATE.delete(`oauth_grant:${tok.refresh_token.split(".")[1]}`);
  now += 5000;
  assert.equal(await ping(), 401);
});

test("OAuth access requires profiles and STATE; rollback still works for owner keys", async () => {
  const { env, ctx } = setup();
  const { tok } = await signIn(env, ctx);
  const off = Object.assign(Object.create(env), { PROFILES: "off" });
  for (const blocked of [off, { ...env, STATE: undefined }]) {
    const response = await mcp(blocked, ctx, tok.access_token);
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /OAuth.*PROFILES.*STATE/);
    assert.equal((await mcp(blocked, ctx, tok.access_token, "ping")).status, 403);
  }
  const keyList = await (await mcp(off, ctx, MCP_KEY)).json();
  assert.ok(keyList.result.tools.some((x) => x.name === "create_or_update_file"), "owner keys unchanged (no filtering)");
});

test("OAUTH runtime setting: on / off / empty accepted, anything else refused; health shows it", async () => {
  const { env } = setup({ OAUTH: undefined });
  assert.equal((await applySettings(env, { OAUTH: "on" }, "test")).applied.OAUTH, "on");
  assert.equal((await applySettings(env, { OAUTH: "" }, "test")).applied.OAUTH, "");
  assert.match((await applySettings(env, { OAUTH: "maybe" }, "test")).error, /OAUTH/);
  const on = setup();
  const h = await (await call(on.env, on.ctx, "/health", { headers: { "x-runner-key": RUNNER_KEY } })).json();
  assert.equal(h.configured.oauth, true);
});

// ---- connection rows of ended sign-ins: removed on revoke and by the cron sweep ----
const profilesOf = (env) => JSON.parse(env.STATE.m.get("profiles") || "{\"connections\":{}}");
const MIN = 60000, HOUR = 3600000;
async function connOf(env, tok) {
  const gid = /^gmr\.([a-f0-9]{32})\./.exec(tok.refresh_token)[1];
  return { gid, conn: await keyId(`oauth:${gid}`) };
}

import { proofDocument, tracePolicy, stamp, ended } from './policy-proof.mjs';
import { normalizeProfile as goldenProfile } from '../src/profiles.js';
test('4.4 sign-in, MCP and revoke finish while observation is pending',{timeout:10000},async()=>{
  const calls=[],jobs=[];let release,start;
  const pending=new Promise(r=>release=r),entered=new Promise(r=>start=r);
  const {env}=setup({POLICY_COPY:'on',POLICY_FOLLOW:'on',POLICY_BOOK:{idFromName:v=>v,
    get:()=>({writerRead:async()=>({mode:'kv',epoch:0}),beginClassic:async()=>1,endClassic:async()=>true,observe(base,text,kind){calls.push(kind);start();return pending;}})}});
  const ctx={waitUntil:p=>jobs.push(p)};
  env.STATE.m.set('profiles',JSON.stringify(proofDocument()));
  try {
    const {client,tok,status}=await signIn(env,ctx);assert.equal(status,200);
    await entered;assert.deepEqual(calls,['sign-in']);
    assert.equal((await mcp(env,ctx,tok.access_token,'ping')).status,200);
    const revoke=await call(env,ctx,'/oauth/revoke',form({token:tok.refresh_token,client_id:client.client_id}));
    assert.equal(revoke.status,200);
  } finally {release();await Promise.allSettled(jobs);}
  assert.deepEqual(calls,['sign-in','revoke']);
});

import { modes, arrange, bookOptions } from './book-fixture.mjs';
import { writerScope, pendingPrefix } from '../src/policy-writer.js';
import { registerDeferred } from '../src/oauth.js';
test('B4 sign-in commit refusal queues registration without publishing a profile',async()=>{
  const {env,ctx}=setup();const original=JSON.stringify(proofDocument());env.STATE.m.set('profiles',original);
  let attempts=0;const scoped=writerScope(env,()=>({writerRead:async()=>({mode:'book',digest:'a'.repeat(64),text:original}),
    commit:async()=>{attempts++;return {committed:false,code:'fenced'};}}));
  const {tok,status}=await signIn(scoped,ctx);assert.equal(status,200);assert.equal(attempts,1);
  assert.ok(env.STATE.m.has(pendingPrefix+(await connOf(env,tok)).conn));assert.equal(env.STATE.m.get('profiles'),original);
});
test('B5 deferred sign-in joins Resume once while stopped',bookOptions,async t=>{
  const {env,ctx}=setup();const doc=proofDocument();doc.paused={at:new Date().toISOString(),ids:[]};
  const recovered=await arrange(t,'book',env,doc);
  const down=writerScope(env,()=>{throw Error('offline');});
  const {tok,status}=await signIn(down,ctx);assert.equal(status,200);
  const {conn}=await connOf(env,tok);await registerDeferred(recovered);await registerDeferred(recovered);
  const d=profilesOf(env);assert.equal(d.connections[conn].enabled,false);assert.deepEqual(d.paused.ids,[conn]);
});
test('4.5a sign-in during outage queues only registration and recovers against a live grant',bookOptions,async t=>{
  const {env:base,ctx}=setup();
  const doc=proofDocument();const recovered=await arrange(t,'book',base,doc);
  const down=writerScope(base,()=>{throw Error('offline');});
  const {status,tok}=await signIn(down,ctx);assert.equal(status,200);
  const {conn}=await connOf(down,tok);assert.ok(base.STATE.m.has(pendingPrefix+conn));
  assert.deepEqual(profilesOf(base),doc);
  await registerDeferred(recovered);assert.ok(!base.STATE.m.has(pendingPrefix+conn));
  assert.equal(profilesOf(base).connections[conn].label,'OAuth: Claude');
  assert.equal(profilesOf(base).connections[conn].tier,'read-only');
});
for(const mode of modes) test(`[${mode}] sign-in indexes its connection; revoke removes the row at once, other rows untouched`, async t => {
  const { env:base, ctx } = setup();
  let env=await arrange(t,mode,base,proofDocument());
  const other = await keyId(MCP_KEY);
  const signed = tracePolicy(env, proofDocument());
  const { client, tok } = await signIn(env, ctx);
  const { gid, conn } = await connOf(env, tok);
  await signed([conn], (d, actual) => {
    d.connections[conn] = goldenProfile({ label: 'OAuth: Claude' });
    d.oauth = { [conn]: { g: gid, at: stamp(actual.oauth[conn].at), name: 'Claude', via: 'claude.ai' } };
  });
  let p = profilesOf(env);
  assert.match(p.connections[conn].label, /^OAuth: Claude/);
  assert.equal(p.oauth[conn].g, gid);
  p.connections[other] = { tier: "full", label: "my key" };
  env.STATE.m.set("profiles", JSON.stringify(p));
  env=await arrange(t,mode,base,p);
  const revoked = tracePolicy(env, p);
  const rv = await call(env, ctx, "/oauth/revoke", form({ token: tok.refresh_token, client_id: client.client_id }));
  assert.equal(rv.status, 200);
  await revoked([conn], d => ended(d, conn));
  p = profilesOf(env);
  assert.equal(p.connections[conn], undefined, "row of the revoked sign-in is gone");
  assert.equal(p.oauth[conn], undefined, "index entry is gone");
  assert.equal(p.connections[other].label, "my key", "a non-OAuth row is never touched");
  // revoking an unknown / already-revoked token changes nothing and still answers 200
  assert.equal((await call(env, ctx, "/oauth/revoke", form({ token: tok.refresh_token, client_id: client.client_id }))).status, 200);
});

for(const mode of modes) test(`[${mode}] sweep: expired sign-in removed after 10 min; live and brand-new kept; runs at most every 6 h`, async t => {
  let { env, ctx } = setup();
  const a = await connOf(env, (await signIn(env, ctx)).tok);
  const b = await connOf(env, (await signIn(env, ctx)).tok);
  env.STATE.m.delete(`oauth_grant:${a.gid}`); // KV expired it (30 days unused)
  const t0 = Date.now();
  assert.deepEqual((await oauthSweep(env, t0 + 2 * MIN)).removed, [], "too new to judge");
  assert.ok(profilesOf(env).connections[a.conn]);
  assert.equal((await oauthSweep(env, t0 + 3 * HOUR)).skipped, "ran recently");
  const fixture = { ...proofDocument(), ...profilesOf(env),
    connections: { ...proofDocument().connections, ...profilesOf(env).connections } };
  env=await arrange(t,mode,env,fixture);
  const swept = tracePolicy(env,fixture);
  const r = await oauthSweep(env, t0 + 7 * HOUR);
  await swept([a.conn], d => ended(d, a.conn));
  assert.deepEqual(r.removed, [a.conn]);
  const p = profilesOf(env);
  assert.equal(p.connections[a.conn], undefined);
  assert.equal(p.oauth[a.conn], undefined);
  assert.ok(p.connections[b.conn], "live sign-in kept");
  assert.ok(p.oauth[b.conn]);
});

test("sweep: a raised (read-write) row of an ended sign-in is removed too; a renamed row (not 'OAuth: ') is kept", async () => {
  const { env, ctx } = setup();
  const a = await connOf(env, (await signIn(env, ctx)).tok);
  const b = await connOf(env, (await signIn(env, ctx)).tok);
  const p = profilesOf(env);
  p.connections[a.conn].tier = "read-write";
  p.connections[b.conn].label = "Claude on my laptop";
  env.STATE.m.set("profiles", JSON.stringify(p));
  env.STATE.m.delete(`oauth_grant:${a.gid}`);
  env.STATE.m.delete(`oauth_grant:${b.gid}`);
  const r = await oauthSweep(env, Date.now() + 7 * HOUR);
  assert.deepEqual(r.removed, [a.conn]);
  const q = profilesOf(env);
  assert.ok(q.connections[b.conn], "owner-renamed row stays");
  assert.equal(q.oauth[b.conn], undefined, "its index entry is dropped (sign-in is over)");
});

test("sweep: rows from before the index - removed only when two sweeps 6 h apart find no grant; live ones kept", async () => {
  const { env, ctx } = setup();
  const live = await connOf(env, (await signIn(env, ctx)).tok);
  const p = profilesOf(env);
  delete p.oauth[live.conn]; // pretend it was created before the index existed
  const dead = "00000000000000aa";
  p.connections[dead] = { tier: "read-only", label: "OAuth: e2e-oauth probe" };
  p.connections["00000000000000bb"] = { tier: "full", label: "my key" };
  env.STATE.m.set("profiles", JSON.stringify(p));
  const t0 = Date.now();
  let r = await oauthSweep(env, t0 + 7 * HOUR);
  assert.deepEqual(r.removed, [], "first sighting only marks it");
  assert.ok(profilesOf(env).oauth_dead[dead]);
  r = await oauthSweep(env, t0 + 14 * HOUR);
  assert.deepEqual(r.removed, [dead]);
  const q = profilesOf(env);
  assert.equal(q.connections[dead], undefined);
  assert.ok(q.connections[live.conn], "old row with a live grant kept");
  assert.equal((q.oauth_dead || {})[live.conn], undefined);
  assert.equal(q.connections["00000000000000bb"].label, "my key");
});

test("sweep: old rows are left alone when KV cannot list; cron handler runs the sweep", async () => {
  const { env, ctx } = setup();
  const p = { version: 1, connections: { "00000000000000aa": { tier: "read-only", label: "OAuth: x" } } };
  env.STATE.m.set("profiles", JSON.stringify(p));
  const noList = { ...env, STATE: { ...env.STATE, list: undefined } };
  await oauthSweep(noList, Date.now() + 7 * HOUR);
  await oauthSweep(noList, Date.now() + 14 * HOUR);
  assert.ok(profilesOf(env).connections["00000000000000aa"], "no list -> no guessing");
  // cron: scheduled() starts the sweep (sweep mark written)
  env.STATE.m.delete("oauth_sweep_at");
  const waits = [];
  await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert.ok(env.STATE.m.get("oauth_sweep_at"), "scheduled() ran the sweep");
});

test("G10-G12: a code is claimed once; a retired refresh token used again ends the sign-in (reuse detection)", async () => {
  const { env, ctx } = setup();
  const { client, tok } = await signIn(env, ctx);
  const refresh = (rt) => call(env, ctx, "/oauth/token", form({ grant_type: "refresh_token", refresh_token: rt, client_id: client.client_id }));
  const r1 = await (await refresh(tok.refresh_token)).json();
  assert.ok(r1.refresh_token);
  const key = [...env.STATE.m.keys()].find((k) => k.startsWith("oauth_grant:"));
  const grant = JSON.parse(env.STATE.m.get(key));
  grant.hashes = grant.hashes.map((e) => (e.until ? { ...e, until: Date.now() - 1 } : e));
  env.STATE.m.set(key, JSON.stringify(grant));
  const stolen = await (await refresh(tok.refresh_token)).json();
  assert.equal(stolen.error, "invalid_grant");
  assert.match(stolen.error_description, /already used/);
  assert.equal(env.STATE.m.has(key), false, "the whole sign-in ended");
  assert.equal((await (await refresh(r1.refresh_token)).json()).error, "invalid_grant", "the thief's sibling token is dead too");
  assert.equal((await mcp(env, ctx, r1.access_token, "ping")).status, 401);
});

test('signing cutover rejects old OAuth sessions and separated logins survive a runner key change',async()=>{
  const {env,ctx}=setup();
  const before=await signIn(env,ctx);
  assert.equal(before.status,200);
  const after={...env,SIGNING_KEY_MODE:'separate',MCP_SIGNING_KEY:'independent-signing-fixture-123456789'};
  assert.equal((await mcp(after,ctx,before.tok.access_token)).status,401);
  const refresh=(cfg,session)=>call(cfg,ctx,'/oauth/token',form({grant_type:'refresh_token',client_id:session.client.client_id,refresh_token:session.tok.refresh_token}));
  assert.notEqual((await refresh(after,before)).status,200);
  const fresh=await signIn(after,ctx);
  assert.equal(fresh.status,200);
  const rotated={...after,RUNNER_KEY:'new-transport-fixture-123456789'};
  assert.equal((await mcp(rotated,ctx,fresh.tok.access_token)).status,200);
  assert.equal((await refresh(rotated,fresh)).status,200);
});

test('long DCR ID: approval, refresh and full or shortened grant seeding agree at the GET limit', async () => {
  const {clientIdDigest,grantDigestPage}=await import('../src/auth-guard.js');
  const {env,ctx}=setup();
  const redirect_uris = [CB, 'https://client.example/' + 'a'.repeat(400), 'https://client.example/' + 'b'.repeat(400)];
  assert.ok(redirect_uris.every(uri => uri.length < 512) && redirect_uris.join('').length < 2000);
  const {client,tok,status}=await signIn(env,ctx,{redirect_uris,token_endpoint_auth_method:'none'});
  assert.equal(status,200);
  const id=client.client_id;
  assert.ok(id.length>600);
  const expected=await clientIdDigest(id.slice(0,600));
  assert.equal(await clientIdDigest(id),expected);
  const gid=tok.refresh_token.split('.')[1];
  const grant=await env.STATE.get('oauth_grant:'+gid,'json');
  for(const client_id of [id,grant.client_id]) {
    const page=await grantDigestPage({list:async()=>({keys:[{name:'oauth_grant:'+gid}],list_complete:true}),get:async()=>({...grant,client_id})});
    assert.deepEqual([...page.digests],[expected]);
  }
  for(let i=1;i<60;i++) assert.equal((await call(env,ctx,'/oauth/authorize')).status,400);
  assert.equal((await call(env,ctx,'/oauth/authorize')).status,429);
  assert.equal((await consent(env,ctx,id)).status,200);
  const refresh=await call(env,ctx,'/oauth/token',form({grant_type:'refresh_token',client_id:id,refresh_token:tok.refresh_token}));
  assert.equal(refresh.status,200);
  assert.equal((await consent(env,ctx,id)).status,200);
});

test('Basic without colon returns invalid_client on token and revoke', async () => {
  const {env,ctx}=setup();
  for(const path of ['/oauth/token','/oauth/revoke']) {
    const init=form({grant_type:'refresh_token',token:'fixture'});
    init.headers.authorization='Basic '+btoa('no-separator');
    const r=await call(env,ctx,path,init);
    assert.equal(r.status,401);
    const body=await r.json();
    assert.equal(body.error,'invalid_client');
    assert.equal(body.error_description,'bad Basic authorization');
  }
});

test('authorize GET: 60 unknown per address, never throttle approved DCR or URL clients', async t => {
  const {env,ctx}=setup();
  const url='https://owner.example/client.json';
  t.mock.method(globalThis,'fetch',async input=>{
    assert.equal(String(input),url);
    return Response.json({client_id:url,redirect_uris:[CB]});
  });
  const dcr=(await register(env,ctx)).j.client_id;
  for (const id of [dcr,url]) {
    const page=await consent(env,ctx,id);
    assert.equal((await approve(env,ctx,reqOf(await page.text()))).status,302);
  }
  for(let i=2;i<60;i++) assert.equal((await call(env,ctx,'/oauth/authorize')).status,400);
  assert.equal((await call(env,ctx,'/oauth/authorize')).status,429);
  assert.equal((await call(env,ctx,'/oauth/authorize',{headers:{'cf-connecting-ip':'192.0.2.41'}})).status,400);
  for(const id of [dcr,url]) assert.equal((await consent(env,ctx,id)).status,200);
  assert.equal((await call(env,ctx,'/oauth/authorize')).status,429);
});

test('only signed client IDs can omit expiry; all other kinds require a finite future time',async()=>{
  const env={RUNNER_KEY};
  const now=1000;
  for(const kind of ['gmc','gmq','gmk','gma','future']){
    const read=async payload=>verify(env,kind,await sign(env,kind,payload),now);
    assert.deepEqual(await read({}),kind==='gmc'?{}:null);
    for(const exp of [null,false,0,999,1000,'1001',{},[]])assert.equal(await read({exp}),null);
    assert.deepEqual(await read({exp:1001}),{exp:1001});
  }
});
