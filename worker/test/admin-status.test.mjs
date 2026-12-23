import {saveRunnerStatus} from '../src/extra-tokens.js';
import {saveConnectStatus} from '../src/connect.js';
import {connectionRequest} from './connection-request.mjs';
// #135 (2026-12-06): admin page status panel + alerts, "Hand over runner now", emergency stop / resume, and the
// "this save widens access" check (same function runs in the page).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId } from "../src/profiles.js";
import { noRunnerOnly } from "../src/admin-status.js";
import { adminAlerts, wideningChanges, riskyChanges, handoverSlot, statusView, applyPreset, presetFields, PRESET_FIELDS, BUILTIN_PRESETS, PRESETS_MAX, pushHistory, historyFor, HISTORY_MAX, HISTORY_IDS_MAX, HISTORY_TOTAL_MAX } from "../src/admin-status.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const KEY2 = "client-key-bbbbbbbbbbbbbbbb";
const KEY3 = "client-key-cccccccccccccccc";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
const TUNNEL = "https://tun.trycloudflare.com";
function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const setup = () => { _resetMemory(); _resetSettings(); return { MCP_KEY: [KEY, KEY2, KEY3].join(","), RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", STATE: kv() }; };
let calls = [];
let dispatchStatus = 204;
let usageReply = null;
let live = { idle_seconds: 5, requests: 42, in_flight: 0, run_id: "7", version: "9.9.9", started_at: new Date(Date.now() - 60 * 60000).toISOString(), max_minutes: 345 };
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), method = init.method || "GET";
  calls.push({ url: u, method, body: init.body ? JSON.parse(init.body) : null });
  if (u.startsWith(TUNNEL + "/usage")) return usageReply ? new Response(JSON.stringify(usageReply), { status: usageReply.http || 200 }) : new Response(null, { status: 404 });
  if (u === TUNNEL + "/status") return live ? new Response(JSON.stringify(live), { status: 200 }) : new Response(null, { status: 502 });
  if (u.includes("/dispatches")) return new Response(null, { status: dispatchStatus });
  return new Response(null, { status: 204 });
};
const ctx = { waitUntil() {} };
async function call(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  if(path==='/admin/api/connection' && body && !Object.hasOwn(body,'page_build'))body=await connectionRequest(env,body);
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
async function loggedIn(env) {
  await call(env, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  return (lg.r.headers.get("set-cookie") || "").split(";")[0];
}
const reg = (env, extra = {}) => env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now() - 3600000, ...extra }));
const dispatches = () => calls.filter((c) => c.url.includes("/dispatches"));

test('admin wake error is scrubbed before being truncated', async () => {
  const {handleAdmin}=await import('../src/admin.js');
  const env=setup(), cookie=await loggedIn(env);
  const path='/admin/api/wake';
  const request=new Request('https://x.workers.dev'+path,{method:'POST',body:'{}',headers:{cookie,'content-type':'application/json','x-admin':'1'}});
  const response=await handleAdmin(request,env,path,{
    safeEqual:(a,b)=>a===b,clientKeys:()=>[],
    wake:async()=>{throw Error('offline hidden.trycloudflare.com key='+ 'private'.repeat(50)+' retry');}
  });
  assert.equal(response.status,502);
  const {error}=await response.json();
  assert.doesNotMatch(error,/hidden|private|trycloudflare/);
  assert.match(error,/offline .* retry$/);
});
test('weak timed secret: admin warning without disclosure',async()=>{
  const env=setup(),cookie=await loggedIn(env);
  for(const key of [undefined,""," ".repeat(40),"short-fixture-key","z".repeat(32)]){
    env.TIMED_FINGERPRINT_KEY=key;
    const {d}=await call(env,"/admin/api/status",{method:"GET",cookie});
    assert.equal(d.alerts.some(a=>a.level==='warn' && a.text.includes('TIMED_FINGERPRINT_KEY')),key!==undefined && key.trim().length<32);
    assert.ok(!JSON.stringify(d).includes('short-fixture-key'));
  }
});

test('sleeping runner: last reported reserve and Connect Apps survive without persisting live rates',async()=>{
  const env=setup(),cookie=await loggedIn(env);
  await saveRunnerStatus(env,{tokens:[],reserve:[{app_id:'77',installation_id:'9',account:'owner',
    remaining:4500,key:'private-canary',permissions:{contents:'read'}}]});
  await saveConnectStatus(env,{app_id:'6158491',installations:[{id:'18',account:'org',permissions:{issues:'write'}}]});
  calls=[];
  const {d}=await call(env,'/admin/api/rates',{method:'GET',cookie});
  assert.deepEqual(d.rate.identities.map(r=>r.app_id),['77','6158491']);
  assert.match(d.rate.lines[1],/installation 9.*contents: read/);
  assert.doesNotMatch(JSON.stringify(d),/private-canary|4500/);
  assert.equal(calls.length,0);
});

test('Apps inventory is session-only, no wake or GitHub fetch, and projects only allowed fields',async()=>{
  const env=setup(),cookie=await loggedIn(env);
  const rates=()=>call(env,'/admin/api/rates',{method:'GET',cookie});
  assert.equal((await call(env,'/admin/api/rates',{method:'GET'})).r.status,401);
  assert.equal((await rates()).d.rate,null);
  env.STATE.m.set('full_app_cfg',JSON.stringify({on:true,app:'full'}));
  reg(env);_resetMemory();calls=[];
  live.rate={identities:[
    {name:'app',kind:'app',app_id:'77',installation_id:'1',account:'example'},
    {name:'full',kind:'extra_app',app_name:'svm-mcp-full',app_id:'6220612',installation_id:'2',account:'org',
      permissions:{issues:'write',bad:'private-canary'},token:'private-canary',remaining:0,limit:5000},
    {name:'app:org',kind:'connect_app_installation',app_id:'6158491',installation_id:'3',account:'org'}
  ],totals:{remaining:0,token:'private-canary'}};
  try{
    const {d}=await rates();
    assert.equal(d.rate.identities.length,3);
    assert.match(d.rate.lines[1],/Reserve App/);
    assert.match(d.rate.lines[2],/Full App.*svm-mcp-full.*6220612.*installation 2.*0 left.*issues: write/);
    assert.match(d.rate.lines[3],/Connect App.*6158491/);
    assert.doesNotMatch(JSON.stringify(d),/private-canary/);
    assert.deepEqual(calls.map(x=>x.url),[TUNNEL+'/status']);
    assert.deepEqual((await call(env,'/admin/api/status',{method:'GET',cookie})).d.status.rate.totals.remaining,0);
  }finally{delete live.rate;}
});

test("status: needs a session; shows Worker + live runner data and alerts; never wakes a runner", async () => {
  const env = setup();
  assert.equal((await call(env, "/admin/api/status", { method: "GET" })).r.status, 404, "page off");
  const cookie = await loggedIn(env);
  assert.equal((await call(env, "/admin/api/status", { method: "GET" })).r.status, 401, "no session");
  calls = [];
  let { r, d } = await call(env, "/admin/api/status", { method: "GET", cookie });
  assert.equal(r.status, 200);
  assert.equal(d.status.runner, "sleeping");
  assert.match(d.status.worker_version, /^\d+\.\d+\.\d+$/);
  assert.ok(d.alerts.some((a) => /runner is sleeping/.test(a.text)));
  assert.ok(d.alerts.some((a) => /auto-off timer not set/.test(a.text)));
  assert.equal(dispatches().length, 0, "status never starts a runner");
  reg(env);
  _resetMemory();
  ({ d } = await call(env, "/admin/api/status", { method: "GET", cookie }));
  assert.equal(d.status.runner, "up");
  assert.equal(d.status.runner_version, "9.9.9");
  assert.equal(d.status.requests, 42);
  assert.equal(d.status.runner_run_id, "7");
  assert.ok(d.status.runner_minutes_left > 270 && d.status.runner_minutes_left <= 285, String(d.status.runner_minutes_left));
  assert.ok(!d.alerts.some((a) => /runner is/.test(a.text)));
  assert.ok(!JSON.stringify(d).includes(TUNNEL), "the runner address never reaches the page");
});

test("usage (#160 part 3): needs a session; asleep / old runner explained; period (days / all / from-to) checked and passed on; never wakes", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  assert.equal((await call(env, "/admin/api/usage?days=7", { method: "GET" })).r.status, 401, "no session");
  calls = [];
  let { r, d } = await call(env, "/admin/api/usage?days=7", { method: "GET", cookie });
  assert.equal(r.status, 200);
  assert.match(d.error, /runner asleep/);
  assert.equal(calls.length, 0, "asleep: no fetch, no wake");
  reg(env); _resetMemory();
  usageReply = null;
  ({ d } = await call(env, "/admin/api/usage?days=7", { method: "GET", cookie }));
  assert.match(d.error, /older than 0\.54\.0/);
  usageReply = { enabled: true, days: ["2026-12-08"], missing: [], totals: { calls: 3 } };
  calls = [];
  ({ d } = await call(env, "/admin/api/usage?days=500", { method: "GET", cookie }));
  assert.equal(d.totals.calls, 3);
  assert.ok(calls.some((c) => c.url === TUNNEL + "/usage?days=400"), "owner request 2026-12-09: limit 400 days, not 31");
  calls = [];
  await call(env, "/admin/api/usage?days=all", { method: "GET", cookie });
  assert.ok(calls.some((c) => c.url === TUNNEL + "/usage?days=all"), "everything recorded");
  calls = [];
  await call(env, "/admin/api/usage?from=2026-11-01&to=2026-12-05", { method: "GET", cookie });
  assert.ok(calls.some((c) => c.url === TUNNEL + "/usage?from=2026-11-01&to=2026-12-05"), "custom dates passed on");
  calls = [];
  ({ d } = await call(env, "/admin/api/usage?from=yesterday", { method: "GET", cookie }));
  assert.match(d.error, /dates like/);
  assert.equal(calls.length, 0, "bad dates never reach the runner");
  calls = [];
  await call(env, "/admin/api/usage?days=2&tests=1", { method: "GET", cookie });
  assert.ok(calls.some((c) => c.url === TUNNEL + "/usage?days=2&tests=1"), "#171 tests flag passed on");
  assert.equal(dispatches().length, 0);
  assert.ok(!JSON.stringify(d).includes(TUNNEL));
  usageReply = { http: 500, error: "x" };
  ({ d } = await call(env, "/admin/api/usage", { method: "GET", cookie }));
  assert.match(d.error, /runner HTTP 500/);
  usageReply = null;
});

test("status: a registered runner that does not answer is an alert", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  reg(env);
  _resetMemory();
  const keep = live; live = null;
  try {
    const { d } = await call(env, "/admin/api/status", { method: "GET", cookie });
    assert.ok(d.alerts.some((a) => a.level === "warn" && /did not answer its status check \(HTTP 502\)/.test(a.text)), JSON.stringify(d.alerts));
  } finally { live = keep; }
});

test("hand-over: confirm needed, other slot, one per 10 minutes, logged; refused without a runner", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  calls = [];
  assert.equal((await call(env, "/admin/api/handover", { body: {}, cookie })).r.status, 400, "no confirm");
  assert.equal((await call(env, "/admin/api/handover", { body: { confirm: "handover" }, cookie })).r.status, 409, "no runner up");
  assert.equal(dispatches().length, 0);
  reg(env, { transport: "vpc", slot: "h" });
  let { r, d } = await call(env, "/admin/api/handover", { body: { confirm: "handover" }, cookie });
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(d.slot, "default", "runner in slot h -> new one in the default slot");
  assert.equal(dispatches().length, 1);
  assert.match(dispatches()[0].url, /\/repos\/o\/github-mcp\/actions\/workflows\/runner\.yml\/dispatches$/);
  assert.deepEqual(dispatches()[0].body.inputs, { reason: "handover", slot: "" });
  ({ r, d } = await call(env, "/admin/api/handover", { body: { confirm: "handover" }, cookie }));
  assert.equal(r.status, 429, "second within 10 minutes");
  assert.equal(dispatches().length, 1);
  const st = (await call(env, "/admin/api/state", { method: "GET", cookie })).d;
  assert.ok(st.log.some((e) => /hand-over started \(new runner in slot default, replacing run 7\)/.test(e.what)));
});

test("hand-over: GitHub refusing the start is reported (no rate-limit mark)", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  reg(env);
  dispatchStatus = 403;
  try {
    const { r, d } = await call(env, "/admin/api/handover", { body: { confirm: "handover" }, cookie });
    assert.equal(r.status, 502);
    assert.match(d.error, /slot=h/);
  } finally { dispatchStatus = 204; }
  assert.equal((await call(env, "/admin/api/handover", { body: { confirm: "handover" }, cookie })).r.status, 200, "a failed start does not block the next try");
});

test('Quick runner receives Stop and every restricting client profile save',async t=>{
  const env=setup(),cookie=await loggedIn(env),seen=[],id=await keyId(KEY);
  env.E2E_TUNNEL_KEY='fixture-e2e';
  const url='https://fixture-only.trycloudflare.com';
  reg(env,{url});
  t.mock.method(globalThis,'fetch',async(target,init)=>{
    seen.push([target,init.method,init.redirect,init.headers['x-runner-key']===RUNNER_KEY,
      init.headers['x-e2e-stop']===JSON.parse(env.STATE.m.get('profiles')).updated_at]);
    return new Response(null,{status:204});
  });
  const save=async profile=>assert.equal((await call(env,'/admin/api/connection',
    {cookie,body:{id,profile:{tier:'full',...profile}}})).r.status,200);
  for(const change of [{enabled:false},{repos:['o/r']},{expires_at:'2030-01-01T00:00:00Z'}]){
    const before=seen.length;
    await save({});
    assert.equal(seen.length,before);
    await save(change);
    assert.equal(seen.length,before+1);
  }
  assert.equal((await call(env,'/admin/api/stop',{cookie,body:{action:'stop',confirm:'stop'}})).r.status,200);
  assert.deepEqual(seen,Array(4).fill([url+'/e2e/close','POST','manual',true,true]));
});

async function sideFixture(){
  const {createSideTunnel}=await import('../../runner/e2e-side.mjs');
  const {EventEmitter}=await import('node:events');
  const {PassThrough}=await import('node:stream');
  const env=setup(),cookie=await loggedIn(env),servers=[],requests=[];
  env.E2E_TUNNEL_KEY='fixture-e2e';
  reg(env,{transport:'vpc',slot:'',url:'vpc://default/7'});
  const side=createSideTunnel((req,res)=>res.writeHead(200).end(),{
    key:env.E2E_TUNNEL_KEY,runnerKey:RUNNER_KEY,runId:'7',hasTool:()=>true,
    keyOk:req=>req.headers['x-runner-key']===RUNNER_KEY
  },{
    clock:{setTimeout(){},clearTimeout(){}},
    listen:handler=>{
      const s=Object.assign(new EventEmitter(),{handler,listen(p,h,cb){cb()},address:()=>({port:1234}),
        close(){this.closed=true},closeAllConnections(){}});
      servers.push(s);return s;
    },
    spawnProcess(){
      const stderr=new PassThrough();
      queueMicrotask(()=>stderr.write('https://fixture-only.trycloudflare.com | Registered tunnel connection'));
      return Object.assign(new EventEmitter(),{stderr,kill(){}});
    }
  });
  env.RUNNER_VPC={async fetch(url,init){
    requests.push(init.headers);
    let response;
    await side.control({...init,url:new URL(url).pathname},{
      writeHead(status){this.status=status},end(body){response=new Response(body,{status:this.status})}
    });
    return response;
  }};
  const discover=async key=>(await call(env,'/health',{method:'GET',headers:{
    authorization:`Bearer ${key}`,'x-e2e-tunnel-key':env.E2E_TUNNEL_KEY,'x-mcp-test':'1','x-e2e-discovery':'1'}})).d;
  const restrict=async key=>call(env,'/admin/api/connection',{cookie,body:{id:await keyId(key),profile:{tier:'read-only'}}});
  return {env,servers,requests,discover,restrict};
}

test('VPC: restricting A closes A; unrestricted B opens at the same policy time',async()=>{
  const f=await sideFixture();
  assert.equal((await f.discover(KEY)).available,true);
  assert.equal((await f.restrict(KEY)).r.status,200);
  assert.equal(f.servers[0].closed,true);
  assert.equal((await f.discover(KEY)).available,false);
  assert.equal((await f.discover(KEY2)).available,true);
  assert.equal(f.requests[1]['x-e2e-fence'],'policy');
  assert.equal(f.requests[1]['x-e2e-stop'],f.requests[2]['x-e2e-policy']);
  assert.equal(f.requests[2]['x-e2e-connection'],await keyId(KEY2));
  assert.equal(f.servers.length,2);
});

test('VPC: restricting C leaves the same B session running',async()=>{
  const f=await sideFixture();
  assert.equal((await f.discover(KEY2)).available,true);
  assert.equal((await f.restrict(KEY3)).r.status,200);
  assert.equal(f.requests[1]['x-e2e-connections'],await keyId(KEY3));
  assert.equal((await f.discover(KEY2)).available,true);
  assert.equal(f.servers.length,1);
  assert.ok(!f.servers[0].closed);
});

test('VPC: failed policy close logs a fixed admin event without failing the save',async()=>{
  const f=await sideFixture();
  f.env.RUNNER_VPC.fetch=async()=>{throw Error('private-detail')};
  assert.equal((await f.restrict(KEY)).r.status,200);
  const log=JSON.parse(f.env.STATE.m.get('admin')).log;
  assert.ok(log.some(e=>e.what==='E2E policy saved; listener close not confirmed.'));
  assert.doesNotMatch(JSON.stringify(log),/private-detail/);
});

test('confirmed emergency Stop closes both private side slots even during handover',async()=>{
  const env=setup(),cookie=await loggedIn(env),seen=[];
  const binding=slot=>({async fetch(url,init){
    seen.push([slot,new URL(url).pathname,init.method,init.headers['x-runner-key']===RUNNER_KEY,
      init.headers['x-e2e-stop']===JSON.parse(env.STATE.m.get('profiles')).updated_at]);
    if(slot==='h')throw Error('empty slot');
    return new Response(null,{status:204});
  }});
  env.RUNNER_VPC=binding('default');
  env.RUNNER_VPC_H=binding('h');
  const stop=body=>call(env,'/admin/api/stop',{body,cookie});
  assert.equal((await stop({action:'stop'})).r.status,400);
  assert.equal(seen.length,0);
  assert.equal((await stop({action:'stop',confirm:'stop'})).r.status,200);
  assert.deepEqual(seen,['default','h'].map(slot=>[slot,'/e2e/close','POST',true,true]));
});

test('S6n-02: no state token refuses a save without changing the admin document', async () => {
  const env = setup(), cookie = await loggedIn(env);
  const before = await env.STATE.get('admin');
  env.AUTH_GUARD = { idFromName:n=>n, get:()=>({fetch:async()=>Response.json({token:null,timeout:true})}) };
  const { r, d } = await call(env, '/admin/api/timer', { cookie, body:{minutes:30} });
  assert.equal(r.status, 503);
  assert.equal(d.retryable, true);
  assert.equal(await env.STATE.get('admin'), before);
});
test('S6o-01: Stop bounds its lock wait and succeeds with guard down; Resume does not bypass', async () => {
  const env = setup(), cookie = await loggedIn(env);
  const waits = [];
  env.AUTH_GUARD = { idFromName:n=>n, get:()=>({fetch:async(url, init)=>{
    const b = JSON.parse(init.body);
    if (b.op === 'lock' && b.name === 'state') waits.push(b.wait_ms);
    throw Error('offline');
  }}) };
  const send = body => call(env, '/admin/api/stop', { cookie, body });
  const { r, d } = await send({action:'stop',confirm:'stop'});
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.ok(d.stopped.includes(await keyId(KEY)));
  assert.ok(waits[0] > 0 && waits[0] <= 5000);
  assert.equal((await send({action:'resume'})).r.status, 503);
  assert.ok((await env.STATE.get('profiles','json')).paused);
});

test("emergency stop switches every enabled connection off in one write; resume restores exactly those", async () => {
  const env = setup();
  let cookie = await loggedIn(env);
  const [a, b, c] = [await keyId(KEY), await keyId(KEY2), await keyId(KEY3)];
  // c was off before the stop and must stay off after resume.
  assert.equal((await call(env, "/admin/api/connection", { body: { id: c, profile: { tier: "read-only", enabled: false } }, cookie })).r.status, 200);
  assert.equal((await call(env, "/admin/api/stop", { body: { action: "stop" }, cookie })).r.status, 400, "confirm needed");
  let puts = 0; const put = env.STATE.put.bind(env.STATE); env.STATE.put = async (k, v) => { if (k === "profiles") puts++; return put(k, v); };
  let { r, d } = await call(env, "/admin/api/stop", { body: { action: "stop", confirm: "stop" }, cookie });
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.deepEqual(d.stopped.sort(), [a, b].sort());
  assert.equal(puts, 1, "one profile write");
  const en = async () => Object.fromEntries((await call(env, "/admin/api/state", { method: "GET", cookie })).d.rows.map((x) => [x.id, x.profile.enabled]));
  assert.deepEqual(await en(), { [a]: false, [b]: false, [c]: false });
  // a call with a stopped key is refused
  const mcp = await worker.fetch(new Request("https://x.workers.dev/mcp", { method: "POST", headers: { authorization: "Bearer " + KEY, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "server_info", arguments: {} } }) }), env, ctx);
  const mj = await mcp.json();
  assert.match(JSON.stringify(mj), /disabled|switched off|not enabled/i, JSON.stringify(mj).slice(0, 300));
  assert.equal((await call(env, "/admin/api/stop", { body: { action: "stop", confirm: "stop" }, cookie })).r.status, 409, "already stopped");
  // the stop record survives turning the page OFF and ON (it lives with the profiles, not the session state)
  assert.equal((await call(env, "/admin/control", { body: { action: "disable" }, headers: { "x-runner-key": RUNNER_KEY } })).r.status, 200);
  cookie = await loggedIn(env);
  const s1 = (await call(env, "/admin/api/status", { method: "GET", cookie })).d;
  assert.ok(s1.alerts.some((x) => /EMERGENCY STOP active/.test(x.text)));
  assert.deepEqual(s1.paused.ids.sort(), [a, b].sort());
  ({ r, d } = await call(env, "/admin/api/stop", { body: { action: "resume" }, cookie }));
  assert.equal(r.status, 200);
  assert.deepEqual(await en(), { [a]: true, [b]: true, [c]: false });
  assert.equal((await call(env, "/admin/api/stop", { body: { action: "resume" }, cookie })).r.status, 409, "nothing to resume");
});

test("emergency stop also covers keys with nothing stored yet (default rows)", async () => {
  const env = setup();
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, connections: {}, seeded: "2026-01-01T00:00:00Z" }));
  const cookie = await loggedIn(env);
  const ids = [await keyId(KEY), await keyId(KEY2), await keyId(KEY3)].sort();
  const { r, d } = await call(env, "/admin/api/stop", { body: { action: "stop", confirm: "stop" }, cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(d.stopped.sort(), ids);
  const rows = (await call(env, "/admin/api/state", { method: "GET", cookie })).d.rows;
  assert.ok(rows.every((x) => x.profile.enabled === false), JSON.stringify(rows.map((x) => [x.id, x.profile.enabled])));
  assert.deepEqual((await call(env, "/admin/api/stop", { body: { action: "resume" }, cookie })).d.resumed.sort(), ids);
});

test("alerts: tokens, connections, branch lock, enforcement", () => {
  const now = Date.parse("2026-12-06T00:00:00Z");
  const al = adminAlerts({
    now,
    health: { runner: "up", branch_lock_open: { count: 2, first_at: "2026-12-05T01:00:00Z", at: "2026-12-05T02:00:00Z", reason: "timeout" }, configured: { profiles: false, audit: false, admin_password: true } },
    extra: { tokens: [{ name: "soon", expires: "2026-12-10T00:00:00Z" }, { name: "far", expires: "2027-06-01T00:00:00Z" }, { name: "gone", expires: "2026-12-01T00:00:00Z" }, { name: "never", expires: "never" }] },
    tokenStatus: { tokens: [{ name: "bad", source: "admin", enabled: false, reason: "401" }, { name: "sec", source: "secret", enabled: true, token_expires_at: "2026-12-08T00:00:00Z" }, { name: "slow", source: "admin", enabled: true, reason: null, limit: 60, warning: "GitHub allows this account (z) only 60 calls/hour instead of 5000" }], env_errors: ["line 3: no name"] },
    rows: [{ id: "a1", profile: { enabled: true, label: "bot", expires_at: "2026-12-09T00:00:00Z" } }, { id: "a2", profile: { enabled: true, expires_at: "2026-11-01T00:00:00Z" } }, { id: "a3", profile: { enabled: false, expires_at: "2026-12-07T00:00:00Z" } }, { id: "a4", profile: { enabled: true, expires_at: "2027-12-07T00:00:00Z" } }],
    admin: { expires_at: "2026-12-06T01:00:00Z" },
  });
  const t = al.map((x) => x.level + " " + x.text).join("\n");
  assert.match(t, /warn 2 write\(s\) went ahead without the cross-runner branch lock since 2026-12-05T01:00:00Z \(last 2026-12-05T02:00:00Z: timeout\)/);
  assert.match(t, /warn PROFILES=off/);
  assert.match(t, /info AUDIT=off/);
  assert.match(t, /warn extra token "soon" expires 2026-12-10T00:00:00Z \(in 4 d\)/);
  assert.match(t, /warn extra token "gone" expired/);
  assert.doesNotMatch(t, /"far"|"never"/);
  assert.match(t, /warn extra token "bad" \(admin page\) is OFF: 401/);
  assert.match(t, /warn extra token "sec" \(secret EXTRA_GH_PATS\) expires 2026-12-08T00:00:00Z \(in 2 d\)/);
  assert.match(t, /warn EXTRA_GH_PATS: line 3: no name/);
  assert.match(t, /warn extra token "slow" works, but GitHub allows this account \(z\) only 60 calls\/hour/);
  assert.match(t, /warn connection "bot" \(a1\) expires 2026-12-09T00:00:00Z \(in 3 d\)/);
  assert.match(t, /info connection a2 expired/);
  assert.doesNotMatch(t, /a3|a4/);
  assert.doesNotMatch(t, /runner is|auto-off/);
  const firstInfo = al.findIndex((x) => x.level !== "warn");
  assert.ok(al.slice(firstInfo).every((x) => x.level !== "warn"), "warnings first");
});

test("alerts: scheduled checks - failure / timed_out / startup_failure warn; success, cancelled, running, errors stay quiet", () => {
  const run = (conclusion, x = {}) => ({ status: "completed", conclusion, created_at: "2026-12-14T09:36:02Z", sha: "11266cf3", event: "workflow_dispatch", url: "https://github.com/o/r/actions/runs/1", ...x });
  const al = adminAlerts({ now: Date.parse("2026-12-14T10:00:00Z"), scheduled: [
    { file: "platform-e2e.yml", last: run("failure") },
    { file: "e2e.yml", last: run("timed_out", { sha: null, event: null, url: null }) },
    { file: "token-expiry.yml", last: run("startup_failure") },
    { file: "ok.yml", last: run("success") },
    { file: "mac.yml", last: run("cancelled") },
    { file: "busy.yml", last: run(null, { status: "in_progress" }) },
    { file: "err.yml", last: { error: "GitHub answered 500" } },
    { file: "never.yml", last: null },
    null,
  ] });
  const t = al.map((x) => x.level + " " + x.text).join("\n");
  assert.equal(al.length, 3, t);
  assert.ok(al.every((x) => x.level === "warn"));
  assert.match(t, /warn scheduled check platform-e2e\.yml: last run failure \(2026-12-14T09:36:02Z on 11266cf3, workflow_dispatch\) - open https:\/\/github\.com\/o\/r\/actions\/runs\/1, fix or re-run it/);
  assert.match(t, /warn scheduled check e2e\.yml: last run timed_out \(2026-12-14T09:36:02Z\) - open Actions/);
  assert.match(t, /token-expiry\.yml: last run startup_failure/);
  assert.doesNotMatch(t, /ok\.yml|mac\.yml|busy\.yml|err\.yml|never\.yml/);
  assert.deepEqual(adminAlerts({ scheduled: "not a list" }).filter((x) => /scheduled/.test(x.text)), []);
});

test("noRunnerOnly: counts jobs cancelled before any step ran, only when nothing else went wrong", () => {
  const ok = { conclusion: "success", steps: [{}] }, skip = { conclusion: "skipped", steps: [] };
  const nr = { conclusion: "cancelled", steps: [], runner_name: "" };
  assert.equal(noRunnerOnly([ok, nr, skip, { ...nr }]), 2);
  assert.equal(noRunnerOnly([ok, nr, { conclusion: "failure", steps: [{}] }]), 0, "a real failure wins");
  assert.equal(noRunnerOnly([ok, { conclusion: "cancelled", steps: [{}], runner_name: "GitHub Actions 7" }]), 0, "cancelled while running");
  assert.equal(noRunnerOnly([ok, { conclusion: "cancelled", steps: [], runner_name: "r1" }]), 0, "had a runner");
  assert.equal(noRunnerOnly([ok, { conclusion: "timed_out", steps: [] }]), 0);
  assert.equal(noRunnerOnly([ok]), 0);
  assert.equal(noRunnerOnly([]), 0);
  assert.equal(noRunnerOnly(null), 0);
});

test("alerts: a scheduled failure caused only by jobs with no runner is info, not warn", () => {
  const last = { id: 5, status: "completed", conclusion: "failure", created_at: "2026-12-14T10:30:16Z", url: "https://github.com/o/r/actions/runs/5" };
  const al = adminAlerts({ scheduled: [{ file: "platform-e2e.yml", last: { ...last, no_runner: 2 } }, { file: "e2e.yml", last: { ...last, no_runner: 0 } }] });
  const t = al.map((x) => x.level + " " + x.text).join("\n");
  assert.match(t, /info scheduled check platform-e2e\.yml: last run \(2026-12-14T10:30:16Z\) had 2 job\(s\) that never got a GitHub runner .* "Re-run failed jobs" on https:\/\/github\.com\/o\/r\/actions\/runs\/5/);
  assert.match(t, /warn scheduled check e2e\.yml: last run failure/);
  assert.doesNotMatch(t, /warn scheduled check platform-e2e/);
});

test("alerts: tidy-up hints for removed keys, ended and unused OAuth sign-ins", () => {
  const now = Date.parse("2026-12-06T00:00:00Z");
  const t = adminAlerts({ now, rows: [
    { id: "k1", present: false, stored: true, profile: { label: "old bot" } },
    { id: "k2", present: true, stored: true, profile: {} },
    { id: "k3", present: false, stored: false, profile: {} },
    { id: "o1", present: false, stored: true, oauth: true, idle: { live: false }, profile: { label: "OAuth: Claude" } },
    { id: "o2", present: false, stored: true, oauth: true, idle: { live: true, last_used: "2026-11-01T00:00:00Z" }, profile: {} },
    { id: "o3", present: false, stored: true, oauth: true, idle: { live: true, last_used: "2026-11-30T00:00:00Z" }, profile: {} },
  ] }).map((x) => x.level + " " + x.text).join("\n");
  assert.match(t, /info connection "old bot" \(k1\): its key is no longer in MCP_KEY/);
  assert.match(t, /info connection "OAuth: Claude" \(o1\): this OAuth sign-in has ended/);
  assert.match(t, /info connection o2: OAuth sign-in not used for 35 days/);
  assert.doesNotMatch(t, /k2|k3|o3/);
  assert.doesNotMatch(t, /o1.*no longer in MCP_KEY/, "OAuth rows are not 'key removed'");
});

test("handoverSlot and statusView", () => {
  assert.equal(handoverSlot("vpc:h"), "");
  assert.equal(handoverSlot("vpc"), "h");
  assert.equal(handoverSlot("quick"), "h");
  assert.equal(handoverSlot(null), "h");
  const now = Date.parse("2026-12-06T10:00:00Z");
  const v = statusView({ version: "1", now, health: { runner: "up", runner_since: "2026-12-06T09:00:00Z" }, live: { max_minutes: 120, started_at: "2026-12-06T09:30:00Z" } });
  assert.equal(v.runner_minutes_left, 90, "live start + live max win");
  assert.equal(v.runner_ends_about, "2026-12-06T11:30:00.000Z");
  assert.equal(statusView({ now, health: { runner: "up", runner_since: "2026-12-06T09:00:00Z" } }).runner_minutes_left, 285, "default 345 min");
  assert.equal(statusView({ now, health: { runner: "sleeping" } }).runner_minutes_left, null);
});

test("wideningChanges: flags every way a save can give more access, and nothing else", () => {
  const T = ["read-only", "read-write", "full"];
  const base = { tier: "read-write", enabled: true, repos: ["me/a"], write_branches: ["feat/*"], api_rules: ["GET /repos/**"], allow_tools: ["x"], deny_paths: [".github/**"], deny_tools: ["y"], workflow_writes: "off", extra_tokens: "default", calls_per_minute: 10, expires_at: "2026-12-10T00:00:00Z", oauth_idle_days: null };
  assert.deepEqual(wideningChanges(base, { ...base }, T), [], "no change");
  // (a NEW list entry is always flagged, even feat/* -> feat/x: wildcards are not compared; a needless question is
  // the safe side.)
  assert.deepEqual(wideningChanges(base, { ...base, write_branches: ["feat/x"] }, T), ["write branches added: feat/x"]);
  const narrow = { ...base, tier: "read-only", repos: ["me/a"], deny_paths: [".github/**", "secrets/**"], calls_per_minute: 5, expires_at: "2026-12-08T00:00:00Z", extra_tokens: "none" };
  assert.deepEqual(wideningChanges(base, narrow, T), [], "narrowing is silent");
  const cases = [
    [{ tier: "full" }, /tier read-write -> full/],
    [{ enabled: true }, /switched on/, { enabled: false }],
    [{ repos: [] }, /repos emptied/],
    [{ repos: ["me/a", "me/b"] }, /repos added: me\/b/],
    [{ write_branches: [] }, /write branches emptied/],
    [{ api_rules: [] }, /API rules emptied/],
    [{ allow_tools: ["x", "z"] }, /allow tools added: z/],
    [{ deny_paths: [] }, /deny paths removed: \.github\/\*\*/],
    [{ deny_tools: [] }, /deny tools removed: y/],
    [{ workflow_writes: "on" }, /workflow-file writes: off -> on/],
    [{ extra_tokens: "all" }, /extra tokens: default -> all/],
    [{ calls_per_minute: null }, /calls\/min 10 -> no limit/],
    [{ calls_per_minute: 20 }, /calls\/min 10 -> 20/],
    [{ expires_at: null }, /expiry removed/],
    [{ expires_at: "2027-01-01T00:00:00Z" }, /expiry extended/],
    [{ oauth_idle_days: "off" }, /idle limit switched off/],
    [{ oauth_idle_days: 0 }, /idle limit switched off/],
  ];
  for (const [chg, re, from] of cases) {
    const w = wideningChanges({ ...base, ...(from || {}) }, { ...base, ...chg }, T);
    assert.equal(w.length, 1, JSON.stringify(chg) + " -> " + JSON.stringify(w));
    assert.match(w[0], re);
  }
  // an empty list that stays empty is not a change; repos added to an unlimited list is not a widening
  assert.deepEqual(wideningChanges({ ...base, repos: [] }, { ...base, repos: ["me/z"] }, T), []);
});

test("riskyChanges: only the high-risk widenings, in plain language (owner ruling: big warning, no password re-ask)", () => {
  const T = ["read-only", "read-write", "full"];
  const base = { tier: "read-write", repos: ["me/a"], write_branches: ["feat/*"], api_rules: ["GET /repos/**"], workflow_writes: "off" };
  assert.deepEqual(riskyChanges(base, { ...base }, T), []);
  assert.deepEqual(riskyChanges(base, { ...base, repos: ["me/a", "me/b"], tier: "read-write" }, T), [], "a normal widening is not risky");
  const one = (chg, re, from = {}) => { const r = riskyChanges({ ...base, ...from }, { ...base, ...from, ...chg }, T); assert.equal(r.length, 1, JSON.stringify(chg) + " " + JSON.stringify(r)); assert.match(r[0], re); };
  one({ tier: "full" }, /FULL tier: it can delete/);
  one({ workflow_writes: "on" }, /workflow-file writes ON/);
  one({ workflow_writes: ["me/a"] }, /workflow-file writes ON/);
  one({ repos: [] }, /EVERY repository/);
  one({ write_branches: [] }, /ANY branch, including main/);
  one({ api_rules: [] }, /API rules emptied/);
  // read-only -> read-write with no repo / branch limit: both risky
  assert.equal(riskyChanges({ tier: "read-only" }, { tier: "read-write" }, T).length, 2);
  // emptying lists on a read-only connection is not risky (it cannot write)
  assert.deepEqual(riskyChanges({ ...base, tier: "read-only" }, { ...base, tier: "read-only", repos: [], write_branches: [] }, T), []);
  // already full / already on: no repeat warning
  assert.deepEqual(riskyChanges({ ...base, tier: "full", workflow_writes: "on" }, { ...base, tier: "full", workflow_writes: "on" }, T), []);
});

test("presets: applyPreset overlays only permission fields; built-ins are valid", () => {
  const cur = { label: "bot", enabled: false, expires_at: "2027-01-01T00:00:00Z", oauth_idle_days: 5, tier: "read-only", repos: ["me/a"], write_branches: [] };
  const out = applyPreset(cur, { tier: "read-write", write_branches: ["agent/*"], label: "HACK", enabled: true, expires_at: null });
  assert.equal(out.tier, "read-write");
  assert.deepEqual(out.write_branches, ["agent/*"]);
  assert.deepEqual(out.repos, ["me/a"], "fields the preset does not name stay");
  assert.equal(out.label, "bot"); assert.equal(out.enabled, false); assert.equal(out.expires_at, "2027-01-01T00:00:00Z"); assert.equal(out.oauth_idle_days, 5);
  // the page copy of the key list matches PRESET_FIELDS
  const all = Object.fromEntries(PRESET_FIELDS.map((k) => [k, "x"]).concat([["label", "x"], ["enabled", "x"]]));
  assert.deepEqual(Object.keys(applyPreset({}, all)).sort(), [...PRESET_FIELDS].sort());
  assert.deepEqual(Object.keys(presetFields(all)).sort(), [...PRESET_FIELDS].sort());
  for (const [n, f] of Object.entries(BUILTIN_PRESETS)) for (const k of Object.keys(f)) assert.ok(PRESET_FIELDS.includes(k), n + " " + k);
  assert.equal(riskyChanges({ tier: "read-write", repos: ["me/a"], write_branches: ["x"] }, applyPreset({ tier: "read-write", repos: ["me/a"], write_branches: ["x"] }, BUILTIN_PRESETS["Risk 5: Full access"]), ["read-only", "read-write", "full"]).length >= 1, true, "Full preset triggers the big warning");
});

test("presets API: save / replace / delete, kept with the profiles across admin OFF/ON, validated, logged", async () => {
  const env = setup();
  let cookie = await loggedIn(env);
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "save", name: "x", fields: {} } })).r.status, 401, "needs a session");
  for (const name of ['__proto__','constructor','prototype','toString','valueOf','hasOwnProperty']) {
    for (const action of ['save','delete']) {
      const result = await call(env,'/admin/api/presets',{body:{action,name,fields:{}},cookie});
      assert.equal(result.r.status,400,name);
      assert.equal(result.d.error,'reserved preset name');
    }
  }
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "save", name: "", fields: {} }, cookie })).r.status, 400);
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "save", name: "a<b", fields: {} }, cookie })).r.status, 400);
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "save", name: "Risk 5: Full access", fields: {} }, cookie })).r.status, 400, "built-in name");
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "save", name: "AI chat with writes (ChatGPT / Claude, no deletes)", fields: {} }, cookie })).r.status, 400, "built-in name (AI chat)");
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "save", name: "p", fields: { tier: "god" } }, cookie })).r.status, 400);
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "save", name: "p", fields: { workflow_writes: 7 } }, cookie })).r.status, 400);
  let { r, d } = await call(env, "/admin/api/presets", { body: { action: "save", name: "TDrive project", fields: { tier: "read-write", repos: "me/TDrive, me/TDrive-docs", write_branches: ["agent/*"], label: "dropped", enabled: false, expires_at: "2030-01-01T00:00:00Z" } }, cookie });
  assert.equal(r.status, 200, JSON.stringify(d));
  const f = d.presets["TDrive project"].fields;
  assert.deepEqual(f.repos, ["me/TDrive", "me/TDrive-docs"]);
  assert.equal(f.tier, "read-write");
  assert.ok(!("label" in f) && !("enabled" in f) && !("expires_at" in f), JSON.stringify(f));
  assert.deepEqual(Object.keys(f).sort(), [...PRESET_FIELDS].sort());
  assert.ok((await call(env, "/admin/api/state", { method: "GET", cookie })).d.log.some((e) => /preset "TDrive project" saved: read-write, repos me\/TDrive me\/TDrive-docs/.test(e.what)));
  // survives admin OFF/ON (lives in the profiles store) and shows in state with the built-ins
  await call(env, "/admin/control", { body: { action: "disable" }, headers: { "x-runner-key": RUNNER_KEY } });
  cookie = await loggedIn(env);
  const st = (await call(env, "/admin/api/state", { method: "GET", cookie })).d;
  assert.ok(st.presets["TDrive project"]);
  assert.deepEqual(Object.keys(st.builtin_presets), Object.keys(BUILTIN_PRESETS));
  // replace keeps one entry; connections untouched
  ({ d } = await call(env, "/admin/api/presets", { body: { action: "save", name: "TDrive project", fields: { tier: "read-only" } }, cookie }));
  assert.equal(Object.keys(d.presets).length, 1);
  assert.equal(d.presets["TDrive project"].fields.tier, "read-only");
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "delete", name: "nope" }, cookie })).r.status, 404);
  ({ r, d } = await call(env, "/admin/api/presets", { body: { action: "delete", name: "TDrive project" }, cookie }));
  assert.equal(r.status, 200);
  assert.deepEqual(d.presets, {});
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "rename", name: "q" }, cookie })).r.status, 400);
});

test("presets API: at most PRESETS_MAX", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  const data = { version: 1, connections: {}, seeded: "2026-01-01T00:00:00Z", presets: {} };
  for (let i = 0; i < PRESETS_MAX; i++) data.presets["p" + i] = { fields: { tier: "read-only" } };
  env.STATE.m.set("profiles", JSON.stringify(data));
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "save", name: "one more", fields: {} }, cookie })).r.status, 400);
  assert.equal((await call(env, "/admin/api/presets", { body: { action: "save", name: "p0", fields: {} }, cookie })).r.status, 200, "replacing is fine");
});

test("the page: compact list + side panel with grouped, explained fields and presets", async () => {
  const env = setup();
  await loggedIn(env);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  assert.match(html, /<th>id \/ label<\/th><th>tier<\/th><th>on<\/th><th>what it may do<\/th>/, "the 15-column table is gone");
  assert.match(html, /<aside id="cp"/);
  assert.match(html, /#cp\{[^}]*position:fixed[^}]*overflow-y:auto/, "scrollable fixed panel");
  for (const g of ["Preset", "Access", "Limits", "Tools", "Lifetime"]) assert.ok(js.includes("<legend>" + g + "</legend>"), g);
  assert.ok(js.includes(applyPreset.toString()), "page runs the tested applyPreset");
  for (const a of ["close", "preset", "psave", "pdel", "save", "reset", "noexp", "wfon", "wfoff"]) assert.ok(js.includes('data-a="' + a + '"'), a);
  assert.match(js, /profile:rf\(\)/);
  assert.ok(js.includes('if(!editor.owns(ticket)||d.publish_pending)return;') && js.includes('await load(ticket,detail)'));
  assert.ok(js.includes('saved at ') && js.includes('Not saved: ') && js.includes('Outcome unknown.') && js.includes('editor.verify(ticket,body.profile,check)'));
  assert.ok(js.includes('await r.json()') && js.includes('finally{clearTimeout(tm)}'), 'response body is under the deadline');
  assert.ok(js.includes("saving…") && js.includes("ac.abort()") && js.includes("<b>Page error:</b> ") && js.includes("unhandledrejection"), "#158: saving indicator, request timeout, page errors shown");
  assert.doesNotThrow(() => new Function(js));
});

test('connection save and reset require base and the deployed page build before mutation',async()=>{
  const env=setup();env.ADMIN_BUILD={id:'deployment-1'};
  const cookie=await loggedIn(env),id=await keyId(KEY);
  const html=await (await worker.fetch(new Request('https://x.workers.dev/admin/connections',{headers:{cookie}}),env,ctx)).text();
  assert.ok(html.includes('const editorBuild="deployment-1";'));
  assert.ok(html.includes('if(body.reset||body.profile)body.page_build=editorBuild;'));
  assert.ok(html.includes('page outdated - reload. Draft kept.'));
  const base=(await call(env,'/admin/api/state',{method:'GET',cookie})).d.rows.find(x=>x.id===id).profile;
  const snapshot=env.STATE.m.get('profiles');env.ADMIN_BUILD={id:'deployment-2'};
  for(const action of [{profile:{...base,label:'must not land'}},{reset:true}]){
    const missing=await call(env,'/admin/api/connection',{cookie,body:{id,...action,page_build:'deployment-2'}});
    assert.equal(missing.r.status,400);assert.equal(missing.d.error,'base required (reload the admin page)');
    for(const page_build of [undefined,'deployment-1']){
      const old=await call(env,'/admin/api/connection',{cookie,body:{id,...action,base,page_build}});
      assert.equal(old.r.status,409);assert.equal(old.d.error,'page outdated - reload');assert.equal(old.d.code,'page_outdated');
    }
    assert.equal(env.STATE.m.get('profiles'),snapshot);
  }
  const ok=await call(env,'/admin/api/connection',{cookie,body:{id,profile:base,base,page_build:'deployment-2'}});
  assert.equal(ok.r.status,200);
});

test('S6d: both editors pin the displayed revision; stale, hidden edits and forged trust fields cannot save',async()=>{
  const env=setup(),cookie=await loggedIn(env),id=await keyId(KEY);
  const row=(await call(env,'/admin/api/state',{method:'GET',cookie})).d.rows.find(x=>x.id===id);
  const latest=()=>call(env,'/admin/api/connection?id='+id,{method:'GET',cookie});
  assert.match(row.row_rev,/^[0-9a-f]{64}$/);
  assert.equal((await latest()).d.row_rev,row.row_rev);
  const html=await (await worker.fetch(new Request('https://x.workers.dev/admin/connections',{headers:{cookie}}),env,ctx)).text();
  assert.ok(html.includes('body.expected_row_rev=editor.revision'));
  const body={id,base:row.profile,profile:{...row.profile,label:'new label'},expected_row_rev:row.row_rev};
  const save=extra=>call(env,'/admin/api/connection',{cookie,body:{...body,...extra}});
  const data=JSON.parse(env.STATE.m.get('profiles'));
  data.connections[id].future_member='server-only';
  const stored=JSON.stringify(data);
  env.STATE.m.set('profiles',stored);
  for(const extra of [{actor_ref:'restore'},{directory:{source:'oauth_directory'}},{edit:{kind:'replace',provenance:'server_merge'}}]){
    assert.equal((await save(extra)).r.status,400);
  }
  const stale=await save({});
  assert.equal(stale.r.status,409);
  assert.match(stale.d.error,/reload/i);
  assert.equal(env.STATE.m.get('profiles'),stored);
  const fresh=(await latest()).d;
  assert.notEqual(fresh.row_rev,row.row_rev);
  assert.equal((await save({expected_row_rev:fresh.row_rev})).r.status,200);
});

test("edit-conflict guard: a save from a stale page is refused (409 stale); only a matching base saves", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  const id = await keyId(KEY);
  const base = (await call(env, "/admin/api/state", { method: "GET", cookie })).d.rows.find((x) => x.id === id).profile;
  // someone else (another tab) changes it
  assert.equal((await call(env, "/admin/api/connection", { body: { id, base, profile: { ...base, label: "other tab" } }, cookie })).r.status, 200, "second tab opened the same baseline");
  let { r, d } = await call(env, "/admin/api/connection", { body: { id, profile: { ...base, tier: "read-only" }, base }, cookie });
  assert.equal(r.status, 409);
  assert.equal(d.code, "stale");
  assert.equal(d.current.label, "other tab");
  assert.deepEqual(d.changed,['label']);
  const invalid=await call(env,'/admin/api/connection',{body:{id,profile:base,base:[]},cookie});
  assert.equal(invalid.r.status,400);
  ({ r } = await call(env, "/admin/api/connection", { body: { id, reset: true, base }, cookie }));
  assert.equal(r.status, 409, "reset is guarded too");
  const fresh = (await call(env, "/admin/api/state", { method: "GET", cookie })).d.rows.find((x) => x.id === id).profile;
  ({ r, d } = await call(env, "/admin/api/connection", { body: { id, profile: { ...fresh, tier: "read-only" }, base: fresh }, cookie }));
  assert.equal(r.status, 200, JSON.stringify(d));
  // the page sends base on save and reset, and offers explicit field choices on a stale answer
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  assert.ok(html.includes('{id,reset:true,base:editor.base}:{id,profile:rf(),base:editor.base,'));
  assert.ok(html.includes('Keep mine') && html.includes('Take theirs') && html.includes('conflictView(tr,id,'));
});

test("pushHistory: keeps far more than 5 (owner 2026-12-09), total cap drops the oldest entries across connections", () => {
  assert.ok(HISTORY_MAX >= 100 && HISTORY_TOTAL_MAX >= 1000);
  const d = {};
  for (let i = 0; i < 40; i++) pushHistory(d, "a", { tier: "t" + i }, { tier: "x" }, { at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() });
  assert.equal(historyFor(d, "a").length, 40, "all 40 versions kept");
  const e = {};
  for (let i = 0; i < HISTORY_TOTAL_MAX + 7; i++) pushHistory(e, "id" + (i % 10), { tier: "t" + i }, { tier: "x" }, { at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() });
  const all = Object.values(e.history).flat();
  assert.equal(all.length, HISTORY_TOTAL_MAX);
  assert.ok(all.some((x) => x.profile.tier === "t" + (HISTORY_TOTAL_MAX + 6)), "newest kept");
  assert.ok(!all.some((x) => x.profile.tier === "t0" || x.profile.tier === "t6"), "oldest dropped first");
});
test("pushHistory: newest first, at most HISTORY_MAX, no entry without a change, oldest ids dropped past HISTORY_IDS_MAX", () => {
  const d = {};
  assert.equal(pushHistory(d, "a", { tier: "full" }, { tier: "full" }), false, "no change = no entry");
  assert.equal(d.history, undefined);
  assert.equal(pushHistory(d, "a", null, { tier: "full" }), false);
  for (let i = 0; i < HISTORY_MAX + 2; i++) pushHistory(d, "a", { tier: "t" + i }, { tier: "x" }, { reason: "r" + i, at: "2026-12-06T10:0" + i + ":00Z", stored: i > 0 });
  assert.equal(d.history.a.length, HISTORY_MAX);
  assert.equal(d.history.a[0].profile.tier, "t" + (HISTORY_MAX + 1), "newest first");
  assert.equal(d.history.a[0].reason, "r" + (HISTORY_MAX + 1));
  assert.equal(historyFor(d, "a").length, HISTORY_MAX);
  assert.deepEqual(historyFor(d, "nope"), []);
  pushHistory(d, "b", { tier: "a" }, { tier: "b" }, { stored: false });
  assert.equal(d.history.b[0].stored, false);
  const e = {};
  for (let i = 0; i < HISTORY_IDS_MAX + 3; i++) pushHistory(e, "id" + i, { tier: "a" }, { tier: "b" }, { at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() });
  assert.equal(Object.keys(e.history).length, HISTORY_IDS_MAX);
  assert.ok(!e.history.id0 && !e.history.id2 && e.history.id3 && e.history["id" + (HISTORY_IDS_MAX + 2)], "the oldest ids go first");
  assert.equal(pushHistory({ history: [] }, "z", { tier: "a" }, { tier: "b" }), true, "a broken history value is replaced");
});

test("earlier versions: save / reset / restore keep the replaced version in the same KV write; shown per row; page can load one", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  const id = await keyId(KEY);
  const row = async () => (await call(env, "/admin/api/state", { method: "GET", cookie })).d.rows.find((x) => x.id === id);
  const first = (await row()).profile;
  assert.deepEqual((await row()).history, []);
  let { r } = await call(env, "/admin/api/connection", { body: { id, profile: { ...first, tier: "read-only", label: "v2" } }, cookie });
  assert.equal(r.status, 200);
  ({ r } = await call(env, "/admin/api/connection", { body: { id, profile: { ...first, tier: "read-only", label: "v2" } }, cookie }));
  let h = (await row()).history;
  assert.equal(h.length, 1, "saving the same values adds nothing");
  assert.equal(h[0].profile.tier, first.tier);
  assert.equal(h[0].reason, "before save");
  ({ r } = await call(env, "/admin/api/connection", { body: { id, profile: { ...h[0].profile }, from_history: h[0].at }, cookie }));
  h = (await row()).history;
  assert.equal(h[0].profile.label, "v2");
  assert.match(h[0].reason, /^before loading the version of /);
  assert.equal((await row()).profile.tier, first.tier, "loaded version saved");
  await call(env, "/admin/api/connection", { body: { id, reset: true }, cookie });
  h = (await row()).history;
  assert.equal(h[0].reason, "before reset");
  assert.equal(h.length, 3);
  const stored = JSON.parse(env.STATE.m.get("profiles"));
  assert.equal(stored.history[id].length, 3, "kept inside the profiles KV object");
  // a refused save (bad tier) and a stale save add nothing
  await call(env, "/admin/api/connection", { body: { id, profile: { tier: "root" } }, cookie });
  await call(env, "/admin/api/connection", { body: { id, profile: { tier: "read-only" }, base: { tier: "full", label: "old" } }, cookie });
  assert.equal((await row()).history.length, 3);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  assert.match(html, /<legend>Earlier versions<\/legend>/);
  assert.match(html, /data-a="hload"/);
  assert.match(html, /data-a=\\"hall\\"|data-a="hall"/);
  assert.match(html, /from_history:tr\.dataset\.fh/);
});

test("the page uses no inline style attributes (its CSP style-src is nonce-only; found by the real-browser run #142)", async () => {
  const env = setup();
  await loggedIn(env);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  assert.doesNotMatch(html, /\sstyle=\\?["']/, "a style=\"...\" attribute is blocked by the browser; use a class in the <style nonce> block");
  assert.match(html, /<style nonce="[^"]+">/);
});

test("permission tester: same checkCall as real calls, on stored or unsaved values; writes nothing", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  const id = await keyId(KEY);
  assert.equal((await call(env, "/admin/api/test", { body: { id, tool: "x" } })).r.status, 401);
  assert.equal((await call(env, "/admin/api/test", { body: { id: "zz", tool: "x" }, cookie })).r.status, 400);
  assert.equal((await call(env, "/admin/api/test", { body: { id, tool: "" }, cookie })).r.status, 400);
  await call(env, "/admin/api/connection", { body: { id, profile: { tier: "read-write", repos: ["me/a"], write_branches: ["agent/*"], deny_paths: ["secrets/**"] } }, cookie });
  const before = env.STATE.m.get("profiles");
  const t = async (tool, args, profile) => (await call(env, "/admin/api/test", { body: { id, tool, args, ...(profile ? { profile } : {}) }, cookie })).d;
  let d = await t("create_or_update_file", { owner: "me", repo: "a", branch: "agent/x", path: "src/a.js" });
  assert.equal(d.allowed, true); assert.equal(d.effect, "write"); assert.equal(d.tested, "stored settings");
  d = await t("create_or_update_file", { owner: "me", repo: "a", branch: "main", path: "src/a.js" });
  assert.equal(d.allowed, false); assert.equal(d.code, "branch_not_allowed");
  d = await t("create_or_update_file", { owner: "me", repo: "b", branch: "agent/x", path: "x" });
  assert.equal(d.code, "repo_not_allowed");
  d = await t("create_or_update_file", { owner: "me", repo: "a", branch: "agent/x", path: "secrets/k" });
  assert.equal(d.code, "path_denied");
  d = await t("create_or_update_file", { owner: "me", repo: "a", branch: "agent/x", path: ".github/workflows/ci.yml" });
  assert.equal(d.code, "workflow_not_allowed");
  d = await t("delete_repository", { owner: "me", repo: "a" });
  assert.equal(d.code, "tier_too_low");
  // unsaved panel values are tested, not the stored ones
  d = await t("create_or_update_file", { owner: "me", repo: "a", branch: "main", path: "x" }, { tier: "read-write", repos: ["me/a"] });
  assert.equal(d.allowed, true); assert.equal(d.tested, "panel values (unsaved)");
  assert.equal(env.STATE.m.get("profiles"), before, "the tester never writes");
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  assert.match(html, /<legend>Test a call<\/legend>/);
  assert.match(html, /<datalist id="ttools">/);
  assert.match(html, /api\("\/admin\/api\/test",\{id,profile:rf\(\)/);
});

test("self-check: GET shows the latest run per suite; POST starts one (sandbox inputs), once per 10 min, logged", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  assert.equal((await call(env, "/admin/api/tests", { method: "GET" })).r.status, 401);
  const keep = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); seen.push({ u, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
    if (/\/actions\/workflows\/e2e\.yml\/runs\?per_page=1$/.test(u)) return new Response(JSON.stringify({ workflow_runs: [{ status: "completed", conclusion: "success", html_url: "https://github.com/o/r/actions/runs/1", created_at: "2026-12-06T09:00:00Z", head_sha: "abcdef1234567890", event: "workflow_dispatch", logs_url: "SECRETISH" }] }), { status: 200 });
    if (/e2e-safety\.yml\/runs/.test(u)) return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    if (/\/runs\?per_page=1$/.test(u)) return new Response(null, { status: 404 });
    if (u.includes("/dispatches")) return new Response(null, { status: 204 });
    return new Response(null, { status: 204 });
  };
  try {
    let { r, d } = await call(env, "/admin/api/tests", { method: "GET", cookie });
    assert.equal(r.status, 200);
    const by = Object.fromEntries(d.suites.map((x) => [x.id, x]));
    assert.deepEqual(Object.keys(by), ["e2e", "safety", "tools", "protocol"]);
    assert.deepEqual(by.e2e.last, { status: "completed", conclusion: "success", url: "https://github.com/o/r/actions/runs/1", created_at: "2026-12-06T09:00:00Z", sha: "abcdef12", event: "workflow_dispatch" });
    assert.equal(by.safety.last, null, "never run");
    assert.match(by.tools.last.error, /404/);
    assert.ok(!JSON.stringify(d).includes("SECRETISH"));
    assert.equal((await call(env, "/admin/api/tests", { body: { suite: "nope" }, cookie })).r.status, 400);
    assert.equal((await call(env, "/admin/api/tests", { body: { suite: "toString" }, cookie })).r.status, 400);
    ({ r, d } = await call(env, "/admin/api/tests", { body: { suite: "safety" }, cookie }));
    assert.equal(r.status, 200, JSON.stringify(d));
    const disp = seen.filter((x) => x.u.includes("/dispatches"));
    assert.equal(disp.length, 1);
    assert.match(disp[0].u, /\/repos\/o\/github-mcp\/actions\/workflows\/e2e-safety\.yml\/dispatches$/);
    assert.deepEqual(disp[0].body.inputs, { repo: "mcp-tool-sandbox" });
    assert.equal((await call(env, "/admin/api/tests", { body: { suite: "safety" }, cookie })).r.status, 429, "once per 10 min");
    assert.equal((await call(env, "/admin/api/tests", { body: { suite: "e2e" }, cookie })).r.status, 200, "other suites independent");
    assert.equal(seen.filter((x) => x.u.includes("/dispatches")).at(-1).body.inputs, undefined, "no inputs for e2e");
    const st = (await call(env, "/admin/api/state", { method: "GET", cookie })).d;
    assert.ok(st.log.some((e) => /test started: write safety \(e2e-safety\.yml\)/.test(e.what)));
    ({ d } = await call(env, "/admin/api/tests", { method: "GET", cookie }));
    assert.ok(d.suites.find((x) => x.id === "safety").started_here);
  } finally { globalThis.fetch = keep; }
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  assert.match(html, /<h3>Self-check \(live tests\)<\/h3>/);
  assert.match(html, /<tbody id="trows">/);
  assert.match(html, /if\(!tLoaded\)\{tLoaded=true;tLoad\(\)\}/, "results fetched once per page load, not on every save");
});

test("the page carries the risky-change overlay and the same assessChange code (Phase 2: replaces riskyChanges)", async () => {
  const env = setup();
  await loggedIn(env);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const { assessChange } = await import("../src/assess-change.js");
  assert.ok(js.includes(assessChange.toString()));
  assert.ok(!js.includes("function riskyChanges(") && !js.includes("function wideningChanges("), "old helpers no longer pasted");
  for (const id of ["rwarn", "rwid", "rwlist", "rwother", "rwyes", "rwno"]) assert.match(html, new RegExp(` id="${id}"`), id);
  assert.ok(html.indexOf('id="rwarn"') < html.indexOf("<script"), "overlay exists before the script binds it");
});

test("page script defines __name before the copied functions (bundled build adds __name calls; live Save broke 2026-12-08)", async () => {
  const env = setup();
  await loggedIn(env);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const shim = js.indexOf("var __name=");
  assert.ok(shim >= 0, "shim present");
  const { assessChange } = await import("../src/assess-change.js");
  assert.ok(js.indexOf(assessChange.toString()) > 0 && shim < js.indexOf(assessChange.toString()), "shim before assessChange");
  // what esbuild keepNames emits: const f = __name(() => 1, "f")
  const line = js.slice(shim, js.indexOf("\n", shim));
  const run = new Function(line + "\nconst f=__name(()=>41,\"f\");return f()+1;");
  assert.equal(run(), 42);
});

test("the page carries the status section, the same wideningChanges code, parses, and has unique ids", async () => {
  const env = setup();
  await loggedIn(env);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  assert.match(html, /<h2>Status<\/h2>/);
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const { assessChange } = await import("../src/assess-change.js");
  assert.ok(js.includes(assessChange.toString()), "page runs the tested function");
  assert.doesNotThrow(() => new Function(js));
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], "duplicate element ids");
  for (const id of ["alerts", "st", "sref", "hand", "stop", "smsg"]) assert.ok(ids.includes(id), id);
});

test("usage period (owner request 2026-12-09): everything recorded + pick dates with two calendar boxes; script still parses", async () => {
  const env = setup();
  await loggedIn(env);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  assert.ok(html.includes(String.raw`<option value="all">everything recorded</option>`));
  assert.ok(html.includes(String.raw`<option value="custom">`));
  assert.ok(html.includes(String.raw`type="date" id="ufrom"`) && html.includes(String.raw`type="date" id="uto"`));
  assert.ok(!html.includes(String.raw`value="31">last 31 days</option></select>`), "31 days is no longer the last choice");
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(js));
  assert.match(js, /function uQuery\(\)/);
});

test("usage on its own page (Worker 0.35.0): /admin/usage shows only usage, /admin only settings; tabs on both; same login", async () => {
  const env = setup();
  await loggedIn(env);
  const get = async (p) => (await worker.fetch(new Request("https://x.workers.dev" + p), env, ctx)).text();
  const main = await get("/admin"), usage = await get("/admin/usage");
  for (const h of [main, usage]) {
    assert.ok(h.includes('<a href="/admin/usage"') && h.includes('<a href="/admin"'), "tab bar");
    assert.doesNotThrow(() => new Function(h.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1]));
  }
  assert.ok(main.includes('<section id="vusage" data-v="usage" hidden>') && main.includes('const VIEW="overview"'));
  assert.ok(usage.includes('<section id="vusage" data-v="usage">') && usage.includes('<section data-v="overview" hidden>') && usage.includes('const VIEW="usage"'));
  assert.match(usage, /<title>github-mcp usage<\/title>/);
  assert.equal((await worker.fetch(new Request("https://x.workers.dev/admin/usage/"), env, ctx)).status, 200);
});

// 2026-12-15 (owner): the admin page split into pages. Every page carries EVERY element (only hidden), so the one page
// script finds every id it binds at load (gaAA01 review: removing a section would stop the whole script).
test("admin pages: /admin/<page> for every page, same element ids on each, only that page visible, unknown -> 404", async () => {
  const env = setup();
  await loggedIn(env);
  const get = async (p) => worker.fetch(new Request("https://x.workers.dev" + p), env, ctx);
  const ids = (h) => [...h.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]).sort().join(",");
  const pages = ["overview", "connections", "tokens", "apps", "commands", "server", "maintenance", "usage"];
  const base = await (await get("/admin")).text();
  for (const v of pages) {
    const r = await get(v === "overview" ? "/admin" : "/admin/" + v);
    assert.equal(r.status, 200, v);
    const h = await r.text();
    assert.equal(ids(h), ids(base), v + ": same ids");
    assert.ok(h.includes(`const VIEW="${v}"`), v);
    const shown = [...h.matchAll(/<section[^>]*data-v="([a-z]+)"(?! hidden)[^>]*>/g)].map((m) => m[1]);
    assert.ok(shown.length && shown.every((x) => x === v), v + ": only its sections shown " + shown);
    for (const w of pages) assert.ok(h.includes(`href="/admin${w === "overview" ? "" : "/" + w}"`), v + " tab " + w);
    assert.doesNotThrow(() => new Function(h.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1]));
  }
  assert.notEqual((await get("/admin/nonsense")).status, 200, "not a page");
});

// #427 follow-up (2026-12-15): the dropped-job re-run's KV state shows on the Status tab (alerts + rerun_dropped).
test("rerunAlerts: off / no check yet / stale / errors / re-runs in 24 h / gave up", async () => {
  const { rerunAlerts } = await import("../src/admin-status.js");
  const now = Date.parse("2026-12-15T23:00:00Z");
  const at = (min) => new Date(now - min * 60e3).toISOString();
  assert.deepEqual(rerunAlerts(null, now), []);
  assert.deepEqual(rerunAlerts({ on: false, state: { checked_at: at(999), last: { errors: ["x"] } } }, now), [], "off: nothing at all");
  assert.deepEqual(rerunAlerts({ on: true, minutes: 10, state: null }, now).map((a) => a.level), ["info"]);
  assert.match(rerunAlerts({ on: true, minutes: 10, state: null }, now)[0].text, /no check recorded yet .* every 10 min/);
  assert.deepEqual(rerunAlerts({ on: true, minutes: 10, state: { checked_at: at(29), last: {} } }, now), [], "29 min: fine (2x10+10)");
  const stale = rerunAlerts({ on: true, minutes: 10, state: { checked_at: at(31), last: {} } }, now);
  assert.equal(stale[0].level, "warn"); assert.match(stale[0].text, /31 min ago/);
  const st = { checked_at: at(2), total: 7,
    log: [{ repo: "o/r", run_id: 5, workflow: "dev: test", branch: "b", attempt: 1, jobs: 2, at: at(30) }, { repo: "o/r", run_id: 4, attempt: 2, jobs: 1, at: at(60 * 25) }],
    last: { errors: ["o/r: runs 502"], skipped: [{ repo: "o/r", run_id: 9, branch: "c", reason: "limit: 3 re-run(s) already" }, { repo: "o/r", run_id: 8, reason: "branch gone" }] } };
  const a = rerunAlerts({ on: true, minutes: 10, state: st }, now);
  assert.deepEqual(a.map((x) => x.level), ["warn", "info", "info"]);
  assert.match(a[0].text, /1 error\(s\): o\/r: runs 502/);
  assert.match(a[1].text, /1 run\(s\) re-run in the last 24 h \(7 in all\); newest o\/r run 5 "dev: test" on b, attempt 1 -> 2, 2 job\(s\)/);
  assert.match(a[2].text, /gave up on o\/r run 9 \(c\) after the re-run limit/);
  assert.ok(!a[2].text.includes("run 8"), "other skip reasons are not 'gave up'");
});

test("status endpoint: rerun_dropped from KV + its alerts; RERUN_DROPPED=off hides both", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  const checked = new Date(Date.now() - 60e3).toISOString();
  env.STATE.m.set("rerun_dropped", JSON.stringify({ checked_at: checked, total: 1,
    log: [{ repo: "o/github-mcp", run_id: 77, attempt: 1, jobs: 1, at: checked }], last: { reran: 1, skipped: [], errors: [] } }));
  let { d } = await call(env, "/admin/api/status", { method: "GET", cookie });
  assert.equal(d.rerun_dropped.checked_at, checked);
  assert.equal(d.rerun_dropped.total, 1);
  assert.equal(d.rerun_dropped.log[0].run_id, 77);
  assert.ok(d.alerts.some((x) => x.level === "info" && /dropped-job re-run: 1 run\(s\) re-run .* run 77/.test(x.text)));
  env.RERUN_DROPPED = "off";
  ({ d } = await call(env, "/admin/api/status", { method: "GET", cookie }));
  assert.deepEqual(d.rerun_dropped, { off: true });
  assert.ok(!d.alerts.some((x) => /dropped-job re-run/.test(x.text)));
});

test('Emergency Stop does not use destructive-call confirmation or require a signing root',async()=>{
  const env=setup();
  const cookie=await loggedIn(env);
  delete env.RUNNER_KEY;
  delete env.MCP_SIGNING_KEY;
  const {r,d}=await call(env,'/admin/api/stop',{cookie,body:{action:'stop',confirm:'stop'}});
  assert.equal(r.status,200,JSON.stringify(d));
  assert.ok(d.stopped.includes(await keyId(KEY)));
});
