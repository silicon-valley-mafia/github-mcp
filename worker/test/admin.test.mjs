import test from "node:test";
import { connectionRequest } from "./connection-request.mjs";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId } from "../src/profiles.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";

function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function setup(extra = {}) {
  _resetMemory();
  return { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, TOOL_LISTING: "full", ...extra };
}
const ctx = { waitUntil() {} };
const base = "https://x.workers.dev";
async function call(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
async function enable(env) {
  return call(env, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
}
async function login(env, passcode, password) {
  const { r, d } = await call(env, "/admin/login", { body: { passcode, password } });
  const sc = r.headers.get("set-cookie") || "";
  return { status: r.status, d, cookie: sc.split(";")[0] };
}

async function guardOutage() {
  const env = setup();
  await enable(env);
  const first = await login(env, PASSCODE, MASTER);
  const second = await login(env, PASSCODE, MASTER);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  env.AUTH_GUARD = { idFromName: name => name, get: () => ({ fetch: async () => { throw Error('offline'); } }) };
  return { env, cookie:first.cookie, other:second.cookie };
}
for (const everywhere of [false, true]) {
  test(`S6n-02: logout${everywhere ? ' everywhere' : ''} ends the intended sessions with guard down`, async () => {
    const { env, cookie, other } = await guardOutage();
    const session = '/admin/api/session';
    const status = async c => (await call(env, session, { method:'GET', cookie:c })).r.status;
    assert.equal((await call(env, session, { cookie, body:{action:'stay'} })).r.status, 503);
    const { r } = await call(env, everywhere ? session : '/admin/logout', { cookie, body:everywhere ? {action:'everywhere'} : {} });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('set-cookie'), /Max-Age=0/i);
    assert.equal(await status(cookie), 401);
    assert.equal(await status(other), everywhere ? 401 : 200);
  });
}
test('S6n-02: runner disable succeeds with guard down but enable cannot run unlocked', async () => {
  const { env, cookie } = await guardOutage();
  const disable = key => call(env, '/admin/control', { body:{action:'disable'}, headers:{'x-runner-key':key} });
  assert.notEqual((await disable('incorrect')).r.status, 200);
  assert.ok(await env.STATE.get('admin'));
  assert.equal((await disable(RUNNER_KEY)).r.status, 200);
  assert.equal(await env.STATE.get('admin'), null);
  assert.equal((await enable(env)).r.status, 503);
  assert.equal((await call(env, '/admin/api/state', { method:'GET', cookie })).r.status, 404);
});

test("admin is off by default: every admin route is a plain 404", async () => {
  const env = setup();
  for (const p of ["/admin", "/admin/login", "/admin/api/state"]) {
    const { r } = await call(env, p, { method: p === "/admin/login" ? "POST" : "GET", body: p === "/admin/login" ? {} : undefined });
    assert.equal(r.status, 404, p);
  }
});

test("control needs the runner key; enable stores only a hash", async () => {
  const env = setup();
  const bad = await call(env, "/admin/control", { body: { action: "enable" }, headers: { "x-runner-key": "wrong-wrong-wrong" } });
  assert.equal(bad.r.status, 401);
  const ok = await enable(env);
  assert.equal(ok.d.enabled, true);
  const stored = env.STATE.m.get("admin");
  assert.ok(!stored.includes(PASSCODE));
  const page = await call(env, "/admin", { method: "GET" });
  assert.equal(page.r.status, 200);
  assert.match(page.r.headers.get("content-security-policy"), /frame-ancestors 'none'/);
});

test("mode both: passcode alone and password alone are refused, both together log in", async () => {
  const env = setup();
  await enable(env);
  assert.equal((await login(env, PASSCODE, "")).status, 401);
  assert.equal((await login(env, "", MASTER)).status, 401);
  const ok = await login(env, PASSCODE, MASTER);
  assert.equal(ok.status, 200);
  assert.match(ok.cookie, /^gm_admin=[a-f0-9]{64}$/);
  const st = await call(env, "/admin/api/state", { method: "GET", cookie: ok.cookie });
  assert.equal(st.d.mode, "both");
  assert.equal(JSON.stringify(st.d).includes(KEY), false, "keys never appear");
  assert.equal(st.d.rows[0].id, await keyId(KEY));
});

test("mode either (variable): one credential is enough", async () => {
  const env = setup({ ADMIN_LOGIN_MODE: "either" });
  await enable(env);
  assert.equal((await login(env, PASSCODE, "")).status, 200);
  assert.equal((await login(env, "", MASTER)).status, 200);
  assert.equal((await login(env, "nope", "")).status, 401);
});

test("both without ADMIN_MASTER_PASSWORD explains the missing secret", async () => {
  const env = setup({ ADMIN_MASTER_PASSWORD: "" });
  await enable(env);
  const r = await login(env, PASSCODE, "x");
  assert.equal(r.status, 401);
  assert.match(r.d.error, /ADMIN_MASTER_PASSWORD is not set/);
});

test("5 failed logins lock login for the window", async () => {
  const env = setup();
  await enable(env);
  for (let i = 0; i < 5; i++) assert.equal((await login(env, "bad", "bad")).status, 401);
  assert.equal((await login(env, PASSCODE, MASTER)).status, 429);
});

test("API needs a session and the CSRF header", async () => {
  const env = setup();
  await enable(env);
  assert.equal((await call(env, "/admin/api/state", { method: "GET" })).r.status, 401);
  const { cookie } = await login(env, PASSCODE, MASTER);
  const noHdr = await worker.fetch(new Request(base + "/admin/api/timer", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" }), env, ctx);
  assert.equal(noHdr.status, 400);
});

test("editing a connection changes what that connection may do on /mcp", async () => {
  const env = setup();
  env.STATE.m.set("tools", JSON.stringify({ hash: "h", tools: [{ name: "get_me" }, { name: "commit_files" }] }));
  await enable(env);
  const { cookie } = await login(env, PASSCODE, MASTER);
  const id = await keyId(KEY);
  const bad = await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id, profile: { tier: "god" } }) });
  assert.equal(bad.r.status, 400);
  const ok = await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id, profile: { tier: "read-only", label: "test" } }) });
  assert.equal(ok.d.profile.tier, "read-only");
  const list = await worker.fetch(new Request(base + "/mcp", { method: "POST", headers: { authorization: "Bearer " + KEY, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), env, ctx);
  const names = (await list.json()).result.tools.map((t) => t.name);
  assert.deepEqual(names, ["get_me", "wake_runner"]);
  const reset = await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id, reset: true }) });
  assert.equal(reset.d.ok, true);
});

test("timer: default none; set minutes; expired page turns itself off", async () => {
  const env = setup();
  await enable(env);
  const { cookie } = await login(env, PASSCODE, MASTER);
  assert.equal((await call(env, "/admin/api/state", { method: "GET", cookie })).d.expires_at, null);
  const t = await call(env, "/admin/api/timer", { cookie, body: { minutes: 30 } });
  assert.ok(Date.parse(t.d.expires_at) > Date.now());
  const s = JSON.parse(env.STATE.m.get("admin"));
  s.expires_at = new Date(Date.now() - 1000).toISOString();
  env.STATE.m.set("admin", JSON.stringify(s));
  assert.equal((await call(env, "/admin", { method: "GET" })).r.status, 404);
  assert.equal(env.STATE.m.has("admin"), false);
});

test("import_profiles (config route) replaces listed connections, validates, needs the runner key", async () => {
  const env = setup();
  const id = await keyId(KEY);
  const send = (config, key = RUNNER_KEY) => call(env, "/admin/control", { body: { action: "import_profiles", config }, headers: { "x-runner-key": key } });
  assert.equal((await send({ connections: {} }, "wrong-wrong-wrong")).r.status, 401);
  assert.equal((await send({ connections: { nothex: {} } })).r.status, 400);
  assert.equal((await send({ connections: { [id]: { tier: "god" } } })).r.status, 400);
  const ok = await send({ connections: { [id]: { tier: "read-write", label: "from config", repos: ["o/*"] } } });
  assert.equal(ok.d.imported, 1);
  const stored = JSON.parse(env.STATE.m.get("profiles")).connections[id];
  assert.equal(stored.tier, "read-write");
  assert.deepEqual(stored.repos, ["o/*"]);
});

test("weakening to either never asks for the password again (owner 2026-12-16: only at login); logged; disable ends everything", async () => {
  const env = setup();
  await enable(env);
  const { cookie } = await login(env, PASSCODE, MASTER);
  const yes = await call(env, "/admin/api/mode", { cookie, body: { mode: "either" } });
  assert.equal(yes.r.status, 200);
  assert.equal(yes.d.mode, "either");
  const ev = JSON.stringify((await call(env, "/admin/api/state", { method: "GET", cookie })).d);
  assert.match(ev, /login mode: either \(WEAKENED from both/);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin/all", { headers: { cookie } }), env, { waitUntil() {} })).text();
  assert.doesNotMatch(html, /id="mpc"|id="mpw"|Type the command name|Type mutation/, "no second password / typed-word ask on the page");
  assert.match(html, /if\(curMode==="both"&&mv!=="both"&&!confirm\(/);
  assert.equal((await login(env, "", MASTER)).status, 200);
  await call(env, "/admin/control", { body: { action: "disable" }, headers: { "x-runner-key": RUNNER_KEY } });
  assert.equal((await call(env, "/admin/api/state", { method: "GET", cookie })).r.status, 404);
});

test('S4b: reject malformed and oversized JSON before changing admin state, including logout',async()=>{
  const env=setup(); await enable(env);
  const {cookie}=await login(env,PASSCODE,MASTER);
  const post=(path,body)=>worker.fetch(new Request(base+path,{method:'POST',body,headers:{cookie,'x-admin':'1','content-type':'application/json','x-runner-key':RUNNER_KEY}}),env,ctx);
  const before=env.STATE.m.get('admin');
  for(const path of ['/admin/login','/admin/api/connection','/admin/logout','/admin/control']) {
    for(const body of ['{','null','[]','']) assert.equal((await post(path,body)).status,400,path);
    assert.equal((await post(path,'{}'.padEnd(2000001))).status,413,path);
  }
  assert.equal(env.STATE.m.get('admin'),before);
  assert.equal((await post('/admin/logout','{}'.padEnd(2000000))).status,200);
});

test('S4: no KV writes per failed login; global throttling never overrides the address lock or both-factor mode', async () => {
  const env = setup({ADMIN_LOGIN_MODE:'both'});
  await enable(env);
  const put=env.STATE.put;
  let writes=0;
  env.STATE.put=async (...args)=>{writes++; return put(...args);};
  const attempt=async (ip,body)=> (await call(env,'/admin/login',{headers:{'cf-connecting-ip':ip},body})).r.status;
  const valid={password:MASTER,passcode:PASSCODE};
  for (const ip of ['192.0.2.98','192.0.2.99']) assert.equal(await attempt(ip,valid),200);
  writes=0;
  for(let i=0;i<50;i++) assert.equal(await attempt('192.0.2.'+Math.floor(i/5),{password:'wrong'}),401);
  assert.equal(await attempt('192.0.2.1',valid),429);
  assert.equal(await attempt('192.0.2.100',valid),429,'untrusted even with correct credentials');
  for(let i=0;i<5;i++) assert.equal(await attempt('192.0.2.98',{password:'wrong',passcode:PASSCODE}),429);
  assert.equal(await attempt('192.0.2.98',valid),429,'trusted address has exhausted its own budget');
  assert.equal(await attempt('192.0.2.99',{password:MASTER}),429);
  assert.equal(writes,0);
  assert.equal(await attempt('192.0.2.99',valid),200);
  assert.ok(writes>0);
  assert.equal(await attempt('192.0.2.100',valid),429,'trusted success does not reopen global budget');
  assert.equal(await attempt('192.0.2.1',valid),429);
});

test('S4: no CORS on admin pages, JSON, preflight or refusals; admin writes check both browser signals', async () => {
  const env=setup(); await enable(env);
  const noCors=r=>assert.deepEqual([...r.headers.keys()].filter(k=>k.startsWith('access-control-')),[]);
  for(const path of ['/admin','/admin/login','/admin/control','/admin/api/state','/admin/logout','/admin/manifest-post','/admin/no-such-route']) {
    for (const method of ['GET','OPTIONS','POST']) {
      const {r}=await call(env,path,{method,headers:{origin:'https://other.example','access-control-request-method':'POST'}});
      noCors(r);
      // Malformed requests fail the JSON/header guard first; control uses its own guard.
      if(method!=='GET') assert.equal(r.status,method==='POST' && path==='/admin/control'?403:400,path);
    }
  }
  const body={password:MASTER,passcode:PASSCODE};
  for (const headers of [{origin:'null'},{origin:'https://other.example','sec-fetch-site':'same-origin'},
    {origin:base,'sec-fetch-site':'same-site'},{'sec-fetch-site':'cross-site'}]) {
    const {r}=await call(env,'/admin/login',{headers,body});
    assert.equal(r.status,403); noCors(r); assert.equal(r.headers.has('set-cookie'),false);
  }
  for(const site of ['same-origin','none']) {
    const {r}=await call(env,'/admin/login',{headers:{origin:base,'sec-fetch-site':site},body});
    assert.equal(r.status,200); noCors(r);
    const cookie=r.headers.get('set-cookie').split(';')[0];
    const denied=await call(env,'/admin/logout',{body:{},cookie,headers:{origin:'https://other.example'}});
    assert.equal(denied.r.status,403); noCors(denied.r);
    const handoff=await call(env,'/admin/manifest-post',{method:'GET',cookie});
    assert.equal(handoff.r.status,200); noCors(handoff.r);
    const html=await handoff.r.text();
    assert.doesNotMatch(html,/type="password"/);
    assert.match(html,/github-manifest-once/);
    assert.doesNotThrow(()=>new Function(/<script nonce="[^"]+">([\s\S]+?)<\/script>/.exec(html)[1]));
  }
  const {r}=await call(env,'/admin',{method:'GET'});
  assert.match(r.headers.get('content-security-policy'),/form-action 'self';/); noCors(r);
});

test('admin displays only signing mode, cutover warning and configuration error',async()=>{
  const env=setup(); await enable(env);
  const page=async()=> (await call(env,'/admin',{method:'GET'})).r.text();
  assert.match(await page(),/Worker signing mode: <b>runner_key/);
  env.SIGNING_KEY_MODE='separate';
  const blocked=await page();
  assert.match(blocked,/Signing blocked: set MCP_SIGNING_KEY/);
  env.MCP_SIGNING_KEY='worker-only-fixture-1234567890';
  const html=await page();
  assert.match(html,/Worker signing mode: <b>separate/);
  assert.match(html,/signs every OAuth app out once/);
  assert.ok(!html.includes(env.MCP_SIGNING_KEY) && !html.includes(env.RUNNER_KEY));
});
