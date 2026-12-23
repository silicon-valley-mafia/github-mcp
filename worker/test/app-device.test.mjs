import test from "node:test";
import assert from "node:assert/strict";
import { extraAdmin, sealToken, runnerTokens, publicView, loadExtra } from "../src/extra-tokens.js";
import { DEVICE_KV, clientIdOf } from "../src/app-device.js";

// full_app user sign-in (GitHub device flow) for the commands GitHub accepts only with a user token.
const RUNNER_KEY = "0123456789abcdef0123456789abcdef";
function kv() {
  const m = new Map();
  return { m, get: async (k, t) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)) : m.get(k)) : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
}
async function setup(extra = {}) {
  const STATE = kv();
  const env = { STATE, RUNNER_KEY };
  const pem = await sealToken(RUNNER_KEY, "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n");
  STATE.m.set("extra_tokens", JSON.stringify({ version: 1, prefer_default: "mine", tokens: [{ name: "full", kind: "app", app_id: "9", ...pem, prefer: "default", use: "off", client_id: "Iv23abc", user_signin: true, ...extra }] }));
  return env;
}
function gh({ disabled = false, expires = true } = {}) {
  const calls = [];
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body });
    const J = (s, o) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
    if (String(url).endsWith("/login/device/code")) return disabled ? J(400, { error: "device_flow_disabled" }) : J(200, { device_code: "DC1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 });
    if (String(url).endsWith("/login/oauth/access_token")) {
      if (body.grant_type === "refresh_token") return J(200, { access_token: "ghu_new", expires_in: 28800, refresh_token: "ghr_new", refresh_token_expires_in: 15897600 });
      polls++;
      if (polls === 1) return J(200, { error: "authorization_pending" });
      return J(200, { access_token: "ghu_tok", ...(expires ? { expires_in: 28800, refresh_token: "ghr_tok", refresh_token_expires_in: 15897600 } : {}) });
    }
    if (String(url) === "https://api.github.com/user") return J(200, { login: "Me" });
    return J(404, {});
  };
  return { calls, fetchImpl };
}

test('poll exception is scrubbed before the 200 character cut', async () => {
  const env = await setup();
  await extraAdmin(env, { action: 'device_start', name: 'full' }, { fetchImpl: gh().fetchImpl });
  const prefix = 'x'.repeat(188) + ' ';
  const fetchImpl = async () => { throw Error(prefix + 'ghp_' + 'Z'.repeat(36)); };
  const r = await extraAdmin(env, { action: 'device_poll', name: 'full' }, { fetchImpl });
  assert.equal(r.status, 400);
  assert.ok(r.error.startsWith(prefix) && r.error.length <= 200);
  assert.doesNotMatch(r.error, /ghp_/);
});
test("device flow: start shows the code, poll waits, then stores the sealed token per login; the page never sees it", async () => {
  const env = await setup();
  const g = gh();
  let t0 = Date.parse("2026-12-15T00:00:00Z");
  const now = () => new Date(t0);
  let r = await extraAdmin(env, { action: "device_start", name: "full" }, { fetchImpl: g.fetchImpl, now });
  assert.equal(r.user_code, "ABCD-1234");
  assert.deepEqual(g.calls[0].body, { client_id: "Iv23abc" });
  assert.ok(!env.STATE.m.get(DEVICE_KV("full")).includes("DC1"), "device code sealed in KV");
  r = await extraAdmin(env, { action: "device_poll", name: "full" }, { fetchImpl: g.fetchImpl, now });
  assert.equal(r.pending, true);
  r = await extraAdmin(env, { action: "device_poll", name: "full" }, { fetchImpl: g.fetchImpl, now });
  assert.equal(r.login, "me");
  assert.equal(env.STATE.m.has(DEVICE_KV("full")), false);
  const raw = env.STATE.m.get("extra_tokens");
  assert.ok(!raw.includes("ghu_tok") && !raw.includes("ghr_tok"), "tokens sealed at rest");
  const pv = JSON.stringify(publicView(await loadExtra(env)));
  assert.ok(!pv.includes("ghu_") && !pv.includes("\"enc\""), "the page view holds no token");
  assert.equal(publicView(await loadExtra(env)).tokens[0].users[0].login, "me");
  assert.equal(publicView(await loadExtra(env)).tokens[0].users[0].refreshable, false, "no client secret yet");
  // the runner gets the token
  const rt = await runnerTokens(env);
  assert.equal(rt.tokens[0].users.me.token, "ghu_tok");
  // client secret: validated, sealed; then a token near expiry is refreshed when the runner asks
  r = await extraAdmin(env, { action: "app_secret", name: "full", client_secret: "nope" }, { fetchImpl: g.fetchImpl, now });
  assert.equal(r.status, 400);
  r = await extraAdmin(env, { action: "app_secret", name: "full", client_secret: "a".repeat(40) }, { fetchImpl: g.fetchImpl, now });
  assert.equal(r.ok, true);
  assert.ok(!env.STATE.m.get("extra_tokens").includes("a".repeat(40)));
  // forget a user
  r = await extraAdmin(env, { action: "user_remove", name: "full", login: "me" }, { fetchImpl: g.fetchImpl, now });
  assert.equal(r.removed, "me");
  assert.deepEqual(publicView(await loadExtra(env)).tokens[0].users, []);
});

test("device flow: GitHub's 'device flow disabled' explains where to switch it on; unknown App / no running sign-in", async () => {
  const env = await setup();
  const g = gh({ disabled: true });
  let r = await extraAdmin(env, { action: "device_start", name: "full" }, { fetchImpl: g.fetchImpl });
  assert.equal(r.status, 400); assert.match(r.error, /Enable Device Flow/);
  r = await extraAdmin(env, { action: "device_poll", name: "full" }, { fetchImpl: g.fetchImpl });
  assert.equal(r.status, 404);
  r = await extraAdmin(env, { action: "device_start", name: "nope" }, { fetchImpl: g.fetchImpl });
  assert.equal(r.status, 404);
});

test("refresh: a token expiring within 30 minutes is renewed with the client secret when the runner asks", async () => {
  const env = await setup();
  const g = gh();
  const now = () => new Date(Date.parse("2026-12-15T00:00:00Z"));
  await extraAdmin(env, { action: "device_start", name: "full" }, { fetchImpl: g.fetchImpl, now });
  await extraAdmin(env, { action: "device_poll", name: "full" }, { fetchImpl: g.fetchImpl, now });
  await extraAdmin(env, { action: "device_poll", name: "full" }, { fetchImpl: g.fetchImpl, now });
  await extraAdmin(env, { action: "app_secret", name: "full", client_secret: "b".repeat(40) }, { fetchImpl: g.fetchImpl, now });
  // make it expire soon
  const d = JSON.parse(env.STATE.m.get("extra_tokens"));
  d.tokens[0].user_tokens.me.expires = new Date(Date.now() + 60000).toISOString();
  env.STATE.m.set("extra_tokens", JSON.stringify(d));
  const realFetch = globalThis.fetch;
  globalThis.fetch = g.fetchImpl;
  try {
    const rt = await runnerTokens(env);
    assert.equal(rt.tokens[0].users.me.token, "ghu_new");
    const ref = g.calls.find((c) => c.body && c.body.grant_type === "refresh_token");
    assert.equal(ref.body.client_secret, "b".repeat(40));
    assert.equal(ref.body.refresh_token, "ghr_tok");
    assert.ok(!env.STATE.m.get("extra_tokens").includes("ghu_new"), "renewed token saved sealed");
  } finally { globalThis.fetch = realFetch; }
});

test("clientIdOf reads the App's client ID once with the App key", async () => {
  const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  const pem = "-----BEGIN PRIVATE KEY-----\n" + Buffer.from(der).toString("base64").match(/.{1,64}/g).join("\n") + "\n-----END PRIVATE KEY-----\n";
  const t = { app_id: "9", ...(await sealToken(RUNNER_KEY, pem)) };
  let n = 0;
  const f = async (url, init) => { n++; assert.match(init.headers.authorization, /^Bearer ey/); return new Response(JSON.stringify({ client_id: "Iv23xyz" }), { status: 200 }); };
  assert.equal(await clientIdOf({ RUNNER_KEY }, t, f), "Iv23xyz");
  assert.equal(await clientIdOf({ RUNNER_KEY }, t, f), "Iv23xyz");
  assert.equal(n, 1);
});

test("user sign-in switch: off by default; off refuses sign-ins and hides stored ones from the runner; on brings them back", async () => {
  const env = await setup({ user_signin: undefined });
  const g = gh();
  const now = () => new Date(Date.parse("2026-12-15T00:00:00Z"));
  assert.equal(publicView(await loadExtra(env)).tokens[0].user_signin, false, "default off");
  let r = await extraAdmin(env, { action: "device_start", name: "full" }, { fetchImpl: g.fetchImpl, now });
  assert.equal(r.status, 403); assert.match(r.error, /switched off/);
  r = await extraAdmin(env, { action: "device_poll", name: "full" }, { fetchImpl: g.fetchImpl, now });
  assert.equal(r.status, 403);
  assert.equal(g.calls.length, 0, "nothing sent to GitHub while off");
  r = await extraAdmin(env, { action: "user_signin", name: "full", on: true }, { now });
  assert.equal(r.tokens[0].user_signin, true);
  await extraAdmin(env, { action: "device_start", name: "full" }, { fetchImpl: g.fetchImpl, now });
  await extraAdmin(env, { action: "device_poll", name: "full" }, { fetchImpl: g.fetchImpl, now });
  r = await extraAdmin(env, { action: "device_poll", name: "full" }, { fetchImpl: g.fetchImpl, now });
  assert.equal(r.login, "me");
  assert.equal((await runnerTokens(env)).tokens[0].users.me.token, "ghu_tok");
  r = await extraAdmin(env, { action: "user_signin", name: "full", on: false }, { now });
  assert.equal(r.tokens[0].user_signin, false);
  assert.equal(r.tokens[0].users[0].login, "me", "kept, not deleted");
  assert.equal((await runnerTokens(env)).tokens[0].users, undefined, "off: the runner gets no user tokens");
  r = await extraAdmin(env, { action: "user_signin", name: "full", on: "yes" }, { now });
  assert.equal(r.tokens[0].user_signin, false, "only a real true switches on");
  await extraAdmin(env, { action: "user_signin", name: "full", on: true }, { now });
  assert.equal((await runnerTokens(env)).tokens[0].users.me.token, "ghu_tok");
});

test("round 11: the Worker reads the chosen App's user sign-in switch per call (loadFullAppCfg)", async () => {
  const { loadFullAppCfg } = await import("../src/index.js");
  const env = await setup();
  env.STATE.m.set("full_app_cfg", JSON.stringify({ on: true, app: "full" }));
  assert.equal((await loadFullAppCfg(env)).user_signin, true);
  await extraAdmin(env, { action: "user_signin", name: "full", on: false }, {});
  assert.equal((await loadFullAppCfg(env)).user_signin, false, "off at once, no runner pull needed");
  env.STATE.m.set("full_app_cfg", JSON.stringify({ on: true, app: "other" }));
  assert.equal((await loadFullAppCfg(env)).user_signin, false, "unknown App = off");
});

test('slow validation saves only the add; concurrent installation revoke and class survive',async()=>{
  const env=await setup({approved:{'8':{account:'me'}}});
  const fetchImpl=async()=>{
    assert.ok((await extraAdmin(env,{action:'revoke_install',name:'full',id:'8'})).ok);
    assert.ok((await extraAdmin(env,{action:'class',name:'full',use:'read',confirm:true})).ok);
    return Response.json({login:'friend'});
  };
  assert.ok((await extraAdmin(env,{action:'add',name:'second',token:'a'.repeat(30)},{fetchImpl})).ok);
  const d=await runnerTokens(env);
  assert.equal(d.version,4);
  assert.equal(d.tokens.length,2);
  assert.equal(d.tokens[0].use,'read');
  assert.deepEqual(d.tokens[0].approved,[]);
});

async function signedIn(){
  const env=await setup({approved:{'8':{account:'me'}}});
  const {storeUserToken}=await import('../src/app-device.js');
  const d=await loadExtra(env),t=d.tokens[0];
  t.client_secret=await sealToken(RUNNER_KEY,'synthetic');
  await storeUserToken(env,t,'me',{access_token:'example',refresh_token:'refresh',expires_in:60});
  env.STATE.m.set('extra_tokens',JSON.stringify(d));
  await extraAdmin(env,{action:'default',prefer:'this'});
  return env;
}
test('concurrent installation revoke during refresh survives in KV and in runner response',async t=>{
  const env=await signedIn();
  const mock=t.mock.method(globalThis,'fetch',async()=>{
    await extraAdmin(env,{action:'revoke_install',name:'full',id:'8'});
    return Response.json({access_token:'renewed',expires_in:3600});
  });
  const r=await runnerTokens(env);
  assert.equal(mock.mock.callCount(),1);
  assert.equal(r.tokens[0].users.me.token,'renewed');
  assert.deepEqual(r.tokens[0].approved,[]);
  assert.deepEqual((await loadExtra(env)).tokens[0].approved,{});
});
test('refresh cannot restore removed user or App; GitHub revocation is best effort after local save',async t=>{
  for(const action of ['user_remove','remove']){
    const env=await signedIn(),calls=[];
    const fetchImpl=async(url,init)=>{
      calls.push([url,init.method,init.redirect,JSON.parse(init.body).access_token,
        !!(await loadExtra(env)).tokens[0]?.user_tokens?.me]);
      throw Error('unavailable');
    };
    const mock=t.mock.method(globalThis,'fetch',async()=>{
      await extraAdmin(env,{action,name:'full',login:'me'},{fetchImpl});
      return Response.json({access_token:'discarded'});
    });
    const r=await runnerTokens(env);
    mock.mock.restore();
    assert.deepEqual(calls,[['https://api.github.com/applications/Iv23abc/token','DELETE','manual','example',false]]);
    assert.equal(r.tokens[0]?.users?.me,undefined);
    assert.equal((await loadExtra(env)).tokens[0]?.user_tokens?.me,undefined);
    assert.equal(r.tokens.length,action==='remove'?0:1);
  }
});
test('reserved logins cannot be added or removed',async()=>{
  const env=await setup(),{storeUserToken}=await import('../src/app-device.js');
  for(const login of ['__proto__','Constructor','prototype']){
    assert.equal((await extraAdmin(env,{action:'user_remove',login,name:'full'})).status,400);
    await assert.rejects(storeUserToken(env,(await loadExtra(env)).tokens[0],login,{}),/Invalid/);
  }
});
test('legacy values stay byte-identical; only newly sealed values bind to entries and fields',async()=>{
  const env=await setup({client_secret:await sealToken(RUNNER_KEY,'client'),
    user_tokens:{me:{access:await sealToken(RUNNER_KEY,'access'),refresh:await sealToken(RUNNER_KEY,'refresh')}}});
  const before=(await loadExtra(env)).tokens[0];
  assert.equal((await runnerTokens(env)).tokens[0].users.me.token,'access');
  await extraAdmin(env,{action:'default',prefer:'this'});
  const row=(await loadExtra(env)).tokens[0],{openToken}=await import('../src/extra-tokens.js');
  for(const [rec,field] of [[row,'key'],[row.client_secret,'client'],[row.user_tokens.me.access,'access:me'],[row.user_tokens.me.refresh,'refresh:me']]){
    assert.deepEqual(row,before);
    assert.equal(rec.bound,undefined);
    const value=await openToken(RUNNER_KEY,rec,row,field);
    const sealed=await sealToken(RUNNER_KEY,value,row,field);
    assert.equal(sealed.bound,1);
    assert.equal(await openToken(RUNNER_KEY,sealed,row,field),value);
    await assert.rejects(openToken(RUNNER_KEY,sealed,{...row,name:'different'},field));
    await assert.rejects(openToken(RUNNER_KEY,sealed,row,'other'));
    await assert.rejects(openToken(RUNNER_KEY,{...sealed,bound:undefined},row,field));
  }
});

test('one-use refresh survives concurrent re-sealing, metadata edits and disabling sign-in',async t=>{
  const env=await signedIn();
  const {openToken}=await import('../src/extra-tokens.js');
  const mock=t.mock.method(globalThis,'fetch',async()=>{
    const d=await loadExtra(env),app=d.tokens[0],user=app.user_tokens.me;
    Object.assign(app,await sealToken(RUNNER_KEY,await openToken(RUNNER_KEY,app),app));
    user.refresh=await sealToken(RUNNER_KEY,'refresh',app,'refresh:me');
    user.label='concurrent';
    app.user_signin=false;
    d.version++;
    env.STATE.m.set('extra_tokens',JSON.stringify(d));
    return Response.json({access_token:'new-access',refresh_token:'new-refresh',expires_in:3600});
  });
  const result=await runnerTokens(env);
  assert.equal(mock.mock.callCount(),1);
  assert.equal(result.tokens[0].users,undefined);
  const app=(await loadExtra(env)).tokens[0],user=app.user_tokens.me;
  assert.equal(app.user_signin,false);
  assert.equal(user.label,'concurrent');
  assert.equal(await openToken(RUNNER_KEY,user.refresh,app,'refresh:me'),'new-refresh');
  assert.equal(await openToken(RUNNER_KEY,user.access,app,'access:me'),'new-access');
});

test('transient KV failure retries the merge without spending another refresh token',async t=>{
  const env=await signedIn();
  const initial=await loadExtra(env);
  const put=env.STATE.put;
  let attempts=0;
  env.STATE.put=async(...args)=>{
    if(++attempts===1){
      const live=await loadExtra(env);
      live.tokens[0].approved={};
      live.version++;
      await put('extra_tokens',JSON.stringify(live));
      throw Error('temporary failure');
    }
    return put(...args);
  };
  const mock=t.mock.method(globalThis,'fetch',async()=>Response.json({
    access_token:'new-access',refresh_token:'new-refresh',expires_in:3600
  }));
  const result=await runnerTokens(env);
  assert.equal(mock.mock.callCount(),1);
  assert.equal(attempts,2);
  assert.deepEqual(result.tokens[0].approved,[]);
  assert.equal(result.tokens[0].users.me.token,'new-access');
  const stored=(await loadExtra(env)).tokens[0];
  assert.equal(stored.enc,initial.tokens[0].enc);
  assert.deepEqual(stored.client_secret,initial.tokens[0].client_secret);
  assert.equal(stored.user_tokens.me.refresh.bound,1);
});

test('refresh failure preserves bound access; successful retry clears warning and preserves a concurrent revoke',async t=>{
  const env=await signedIn();
  let attempts=0;
  t.mock.method(globalThis,'fetch',async()=>{
    if(++attempts===1)return Response.json({error:'invalid_grant'});
    await extraAdmin(env,{action:'revoke_install',name:'full',id:'8'});
    return Response.json({access_token:'renewed',refresh_token:'next',expires_in:3600});
  });
  const first=await runnerTokens(env);
  assert.match(first.errors[0],/refresh failed/);
  assert.equal(first.tokens[0].users.me.token,'example');
  const second=await runnerTokens(env);
  assert.equal(second.errors,undefined);
  assert.equal(second.tokens[0].users.me.token,'renewed');
  assert.deepEqual(second.tokens[0].approved,[]);
  assert.equal((await loadExtra(env)).tokens[0].user_tokens.me.refresh_failed,undefined);
});
