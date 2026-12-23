// Owner 2026-12-02: runner settings (upload limits, #79) editable on the admin page AND by an LLM (repo variables).
// The page reads/writes the repo variables only; the runner applies them at its next start.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { sha256hex, getRepoVariables } from "../src/admin.js";
import { RUNNER_SETTING_NAMES } from "../src/runner-settings.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const setup = () => { _resetMemory(); _resetSettings(); return { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", STATE: kv() }; };
let calls = [];
let repoVars = {};
let failWrites = false;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), method = init.method || "GET";
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ url: u, method, body });
  if (u.includes("/actions/variables")) {
    if (method === "GET") return new Response(JSON.stringify({ total_count: Object.keys(repoVars).length, variables: Object.entries(repoVars).map(([name, value]) => ({ name, value })) }), { status: 200 });
    if (failWrites) return new Response(null, { status: 403 });
    const name = u.split("/actions/variables")[1].replace(/^\//, "") || (body && body.name);
    if (method === "DELETE") { if (!(name in repoVars)) return new Response(null, { status: 404 }); delete repoVars[name]; return new Response(null, { status: 204 }); }
    if (method === "PATCH") { if (!(name in repoVars)) return new Response(null, { status: 404 }); repoVars[name] = body.value; return new Response(null, { status: 204 }); }
    if (method === "POST") { repoVars[body.name] = body.value; return new Response(null, { status: 201 }); }
  }
  return new Response(null, { status: 204 });
};
const ctx = { waitUntil() {} };
async function call(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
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
const writes = () => calls.filter((c) => c.url.includes("/actions/variables") && c.method !== "GET");

import {logFields,logConfig,logKey,cardScript} from '../src/admin-next/log-writes.js';
test('Log writes: strict settings and default, minimum, maximum and help for every control',()=>{
  assert.equal(Object.keys(logFields).length,9);
  for(const [key,[label,def,help,lo,hi]] of Object.entries(logFields)){
    assert.ok(label && help);
    assert.equal(logConfig()[key],def);
    const flag=typeof def==='boolean';
    for(const v of flag?[true,false]:[lo,hi])assert.equal(logConfig({[key]:v})[key],v);
    for(const v of flag?[1,'off',null]:[lo-1,hi+1,1.5,null])assert.throws(()=>logConfig({[key]:v}));
  }
  assert.throws(()=>logConfig({journal:false}));
  assert.throws(()=>logConfig({critical:false}));
  new Function(cardScript);
});

test('6g: rescue overflow persists a single event with the first 240 valid IDs',async()=>{
  const env=setup();await loggedIn(env);
  const oldest=Array.from({length:260},(_,i)=>'1234567890123456-'+'a'.repeat(36)+':'+i);
  const {r}=await call(env,'/runner/log-rescue',{headers:{'x-runner-key':RUNNER_KEY},
    body:{op:'save',rows:[],role:'a',count:260,oldest}});
  assert.equal(r.status,200);
  const entries=JSON.parse(env.STATE.m.get('admin')).log.filter(x=>x.what.startsWith('Log writes overflow:'));
  assert.equal(entries.length,1);
  assert.equal(entries[0].what,`Log writes overflow: 260 oldest dropped; log_ids: ${oldest.slice(0,240).join(', ')}`);
});

test('6g: invalid log settings show defaults without writing until an explicit save',async()=>{
  const env=setup(),cookie=await loggedIn(env),path='/admin/api/log-writes';
  for(const raw of ['{','{"retired":true}','{"LOG_BATCH_FILES":1}']){
    env.STATE.m.set(logKey,raw);
    const {r,d}=await call(env,path,{cookie,method:'GET'});
    assert.equal(r.status,200);assert.equal(d.reset,true);
    assert.deepEqual(d.values,logConfig());assert.deepEqual(d.fields,logFields);
    assert.equal(env.STATE.m.get(logKey),raw);
  }
  const values=logConfig({LOG_BATCH_FILES:9});
  assert.equal((await call(env,path,{cookie,body:{action:'save',values}})).r.status,200);
  const {d}=await call(env,path,{cookie,method:'GET'});
  assert.deepEqual(d.values,values);assert.ok(!d.reset);
});

test('Log writes: signed admin only, saved KV reaches authenticated pull, live flush is logged',async()=>{
  const env=setup(),cookie=await loggedIn(env),path='/admin/api/log-writes';
  const body={action:'flush'},headers={'x-log-flush':'1'};
  assert.equal((await call(env,path,{body,headers})).r.status,401);
  assert.equal((await call(env,path,{body,cookie,headers:{...headers,origin:'https://other.invalid'}})).r.status,403);
  const values=logConfig({LOG_BATCH_FILES:4,LOG_FLUSH_SECONDS:17});
  assert.equal((await call(env,path,{cookie,body:{action:'save',values:{...values,LOG_BATCH_FILES:1}}})).r.status,400);
  assert.ok(!env.STATE.m.has(logKey));
  assert.equal((await call(env,path,{cookie,body:{action:'save',values}})).r.status,200);
  assert.deepEqual(JSON.parse(env.STATE.m.get(logKey)),values);
  const pull=await call(env,'/runner/tokens',{method:'GET',headers:{'x-runner-key':RUNNER_KEY,'x-log-settings':'1'}});
  assert.deepEqual(JSON.parse(pull.r.headers.get('x-log-settings')),values);
  let flushed=0;
  env.STATE.m.set('runner',JSON.stringify({transport:'vpc',run_id:'123',at:Date.now()}));
  env.RUNNER_VPC={async fetch(url,init){
    if(url.endsWith('/log-writes') && init.method==='POST')flushed++;
    return Response.json({batches:2,files_per_batch:3,api_calls_saved:4,journal_pending:0,private:'not public'});
  }};
  const result=await call(env,path,{body,cookie,headers});
  assert.equal(flushed,1);
  assert.equal(result.d.live[0].batches,2);
  assert.equal(result.d.live[0].private,undefined);
  assert.match(env.STATE.m.get('admin'),/owner requested Flush now/);
  for(const route of ['/admin/server','/admin/next/more/server']){
    const r=await worker.fetch(new Request('https://x.workers.dev'+route,{headers:{cookie}}),env,ctx);
    const html=await r.text();
    if(route==='/admin/server')assert.match(html,/script nonce="[a-f0-9]+" src="\/admin\/assets\/log-writes.js"/);
    else {
      assert.doesNotMatch(html,/assets\/log-writes.js/);
      const src=html.match(/data-server="([^"]+)"/)[1];
      const asset=await worker.fetch(new Request('https://x.workers.dev'+src,{headers:{cookie}}),env,ctx);
      assert.match(await asset.text(),/Flush now/);
    }
  }
});

test("needs the admin page and a login", async () => {
  const env = setup();
  assert.equal((await call(env, "/admin/api/runner-settings", { method: "GET" })).r.status, 404, "page off");
  await loggedIn(env);
  assert.equal((await call(env, "/admin/api/runner-settings", { method: "GET" })).r.status, 401, "no session");
  assert.equal((await call(env, "/admin/api/runner-settings", { body: { values: { UPLOAD_MAX_OPEN: "9" } } })).r.status, 401);
});

test("GET shows every runner setting with its current repo variable value and rules", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  repoVars = { UPLOAD_MAX_OPEN: "500", OTHER: "x" };
  const d = (await call(env, "/admin/api/runner-settings", { method: "GET", cookie })).d;
  assert.deepEqual(d.settings.map((s) => s.name), RUNNER_SETTING_NAMES);
  const open = d.settings.find((s) => s.name === "UPLOAD_MAX_OPEN");
  assert.equal(open.value, "500");
  assert.equal(open.default, 50);
  assert.equal(open.hi, 1000000);
  assert.equal(d.settings.find((s) => s.name === "UPLOAD_MAX_TOTAL_MB").value, "");
});

test("POST: create / update / off / default(delete); all values checked before anything is written", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  repoVars = { UPLOAD_MAX_OPEN: "500", UPLOAD_IDLE_MS: "120000" };
  calls = [];
  let r = await call(env, "/admin/api/runner-settings", { cookie, body: { values: { UPLOAD_MAX_OPEN: "5000", UPLOAD_MAX_TOTAL_MB: "unlimited", UPLOAD_IDLE_MS: "" } } });
  assert.equal(r.r.status, 200);
  assert.deepEqual(r.d.values, { UPLOAD_MAX_OPEN: "5000", UPLOAD_MAX_TOTAL_MB: "off", UPLOAD_IDLE_MS: "" });
  assert.deepEqual(r.d.variables, { UPLOAD_MAX_OPEN: "updated", UPLOAD_MAX_TOTAL_MB: "created", UPLOAD_IDLE_MS: "deleted" });
  assert.deepEqual(repoVars, { UPLOAD_MAX_OPEN: "5000", UPLOAD_MAX_TOTAL_MB: "off" });
  assert.match(r.d.note, /next start|when it starts/);
  const st = (await call(env, "/admin/api/state", { method: "GET", cookie })).d;
  assert.match(st.log[0].what, /runner settings: UPLOAD_MAX_OPEN=5000 \(updated\)/);

  calls = [];
  r = await call(env, "/admin/api/runner-settings", { cookie, body: { values: { UPLOAD_MAX_OPEN: "7", UPLOAD_MAX_TOTAL_MB: "20000000" } } });
  assert.equal(r.r.status, 400);
  assert.match(r.d.error, /UPLOAD_MAX_TOTAL_MB: 20000000 is outside 50\.\.10000000/);
  assert.equal(writes().length, 0, "one bad value = nothing written");
  r = await call(env, "/admin/api/runner-settings", { cookie, body: { values: { QUEUE: "on" } } });
  assert.equal(r.r.status, 400);
  assert.match(r.d.error, /not a runner setting/);
  r = await call(env, "/admin/api/runner-settings", { cookie, body: { values: {} } });
  assert.equal(r.r.status, 400);
  assert.equal(writes().length, 0);
  assert.deepEqual(repoVars, { UPLOAD_MAX_OPEN: "5000", UPLOAD_MAX_TOTAL_MB: "off" });
});

test("GitHub refuses the write: 502 with a warning naming the setting", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  repoVars = {}; failWrites = true;
  const r = await call(env, "/admin/api/runner-settings", { cookie, body: { values: { UPLOAD_MAX_OPEN: "100" } } });
  failWrites = false;
  assert.equal(r.r.status, 502);
  assert.match(r.d.warning, /not saved: UPLOAD_MAX_OPEN/);
  assert.match(r.d.variables.UPLOAD_MAX_OPEN, /^error: GitHub answered 403/);
});

test("getRepoVariables: no PAT -> error, no call", async () => {
  calls = [];
  const r = await getRepoVariables({ GH_REPO: "o/r" }, ["UPLOAD_MAX_OPEN"]);
  assert.match(r.error, /not set/);
  assert.equal(calls.length, 0);
});

test("the admin page script is valid JavaScript and has the Runner settings section (ids unique)", async () => {
  const env = setup();
  await loggedIn(env);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  assert.match(html, /<h2>Runner settings<\/h2>/);
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(js));
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], "duplicate element ids");
});

// #131 follow-up: the admin page token list carries the runner's last status report (enabled / reason / account).
test("GET /admin/api/tokens includes the runner status report; needs a session", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  let d = (await call(env, "/admin/api/tokens", { method: "GET", cookie })).d;
  assert.equal(d.runner, null, "no report yet");
  env.STATE.m.set("extra_tokens_status", JSON.stringify({ at: "2026-12-06T08:00:00.000Z", tokens: [{ name: "friend", source: "secret", enabled: false, reason: "rejected", account: "friend", repos: 0, token_expires_at: null }], env_errors: [] }));
  d = (await call(env, "/admin/api/tokens", { method: "GET", cookie })).d;
  assert.equal(d.runner.tokens[0].name, "friend");
  assert.equal(d.runner.tokens[0].enabled, false);
  assert.equal((await call(env, "/admin/api/tokens", { method: "GET" })).r.status, 401, "needs a session");
});

test("MCP_MAX_BODY_MB (Worker row): saved to the repo variable AND applied at once; bad value writes nothing", async () => {
  const env = setup(); repoVars = {}; calls = []; failWrites = false;
  const cookie = await loggedIn(env);
  const g = await call(env, "/admin/api/runner-settings", { method: "GET", cookie });
  const row = g.d.settings.find((x) => x.name === "MCP_MAX_BODY_MB");
  assert.equal(row.scope, "worker");
  assert.equal(row.default, 2);
  const p = await call(env, "/admin/api/runner-settings", { body: { values: { MCP_MAX_BODY_MB: "8" } }, cookie });
  assert.equal(p.r.status, 200);
  assert.match(p.r.headers.get('x-mcp-cap-warning'), /Restart the runner.*RUNNER_MCP_MAX_BYTES.*413/);
  assert.equal(repoVars.MCP_MAX_BODY_MB, "8");
  assert.deepEqual(p.d.applied_now, ["MCP_MAX_BODY_MB"]);
  assert.equal(JSON.parse(env.STATE.m.get("settings")).values.MCP_MAX_BODY_MB, "8");
  calls = [];
  const bad = await call(env, "/admin/api/runner-settings", { body: { values: { MCP_MAX_BODY_MB: "500" } }, cookie });
  assert.equal(bad.r.status, 400);
  assert.match(bad.d.error, /outside 1\.\.100/);
  assert.equal(writes().length, 0);
  assert.equal(JSON.parse(env.STATE.m.get("settings")).values.MCP_MAX_BODY_MB, "8");
});
