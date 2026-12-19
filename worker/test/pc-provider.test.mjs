import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import worker,{PcHub,_resetMemory,_resetSettings,wake,wakePlan} from '../src/index.js';
import {keyId} from '../src/profiles.js';
const sqlite=await import('node:sqlite').catch(()=>null);
const key='client-key-for-pc-fixtures',token='connector-fixture-only-'.repeat(2);
const who={connection_id:'home',boot_id:randomUUID(),generation:1,v:1};
const rpc=(method='tools/call',name='server_info')=>({jsonrpc:'2.0',id:7,method,
  ...(method==='tools/call'?{params:{name,arguments:{}}}:{})});
const post=(path,msg,bearer=key)=>new Request('https://worker.test'+path,{method:'POST',
  body:JSON.stringify(msg),headers:{authorization:'Bearer '+bearer,'content-type':'application/json','x-mcp-test':'1'}});
async function fixture(t,enabled=true) {
  _resetMemory();_resetSettings();
  const principal=await keyId(key);
  const map=new Map(),calls=[],waits=[],objects=[];
  const ctx={waitUntil:p=>waits.push(p)};
  const env={MCP_KEY:key,GH_REPO:'example-owner/github-mcp',MCP_GH_PAT:'fixture-only',RUNNER_KEY:'runner-fixture-only',
    PROFILES:'off',WAKE_WAIT_MS:'0',WAKE_POLL_MS:'1',STATE:{
      async get(k,type){const v=map.get(k);return v===undefined?null:type==='json'?JSON.parse(v):v;},
      async put(k,v){map.set(k,v);},async delete(k){map.delete(k);}
    }};
  let hub,db,now=100000;
  if(enabled) {
    env.PC_PROVIDER='on';
    env.PC_CONNECTIONS=JSON.stringify({home:{principal,sha256:createHash('sha256').update(token).digest('hex')}});
  }
  env.PC_HUB={idFromName:s=>s,get(s){
    assert.equal(s,'home');
    return {async fetch(url,init){
      objects.push({url,init});
      if(!hub) {
        if(sqlite)db=new sqlite.DatabaseSync(':memory:');
        hub=new PcHub({storage:{transactionSync:fn=>fn(),sql:{exec(q,...args){
          // Node 20 only needs the empty-owner path. Refuse any SQL mutation.
          if(!db){assert.match(q,/^(CREATE |SELECT body FROM pc_owner)/);return {toArray:()=>[]};}
          const rows=db.prepare(q).all(...args);return {toArray:()=>rows};
        }}}},env);
        hub.now=()=>now;
      }
      return hub.fetch(new Request(url,init));
    }};
  }};
  const original=globalThis.fetch;
  globalThis.fetch=async (url,init={})=>{
    calls.push([String(url),init.method||'GET']);
    return new Response(null,{status:204});
  };
  t.after(async()=>{await Promise.allSettled(waits);globalThis.fetch=original;hub?.reset(new Response(null,{status:204}));db?.close();});
  const request=(p,m={},k)=>worker.fetch(post(p,m,k),env,ctx);
  const mcp=m=>request('/mcp',m);
  const connect=(type,extra={})=>request('/pc/connect',{...who,type,...extra},token);
  return {env,map,principal,request,mcp,connect,objects,calls,waits,advance:ms=>{now+=ms;},
    async isolated(){
      await Promise.all(waits);
      assert.equal(calls.filter(([u])=>u.endsWith('/dispatches')).length,0);
      assert.equal(calls.filter(([u])=>/\/(force-)?cancel$/.test(u)).length,0);
      assert.deepEqual(calls,[]);
    }};
}
async function offline(p,id=7) {
  const r=await p;
  assert.equal(r.status,200);
  assert.deepEqual(await r.json(),{jsonrpc:'2.0',id,error:{code:-32000,message:'PC offline',data:{code:'PC_OFFLINE'}}});
}
test('pc-offline absent opt-in: initialize still dispatches exactly one Actions wake',async t=>{
  const f=await fixture(t,false);
  const r=await (await f.mcp(rpc('initialize'))).json();
  assert.equal(r.result.serverInfo.name,'custom-github-mcp');
  await Promise.all(f.waits);
  assert.equal(f.calls.filter(([u])=>u.endsWith('/runner.yml/dispatches')).length,1);
  assert.equal(f.objects.length,0);
  assert.equal((await f.connect('register')).status,404);
  const upgrade=new Request('https://worker.test/pc/connect',{headers:{Upgrade:'websocket',
    Authorization:'Bearer '+token,'X-PC-Connection-ID':who.connection_id}});
  assert.equal((await worker.fetch(upgrade,f.env,{waitUntil(){}})).status,404);
  assert.equal(f.objects.length,0);
});
test('pc-ws opted-in GET routes through the Worker without forwarding the bearer',async t=>{
  const f=await fixture(t);
  let received;
  f.env.PC_HUB.get=id=>({fetch(url,init){received={id,url,init};return new Response('upgrade fixture');}});
  const req=new Request('https://worker.test/pc/connect',{headers:{Upgrade:'websocket',
    Authorization:'Bearer '+token,'X-PC-Connection-ID':who.connection_id}});
  const response=await worker.fetch(req,f.env,{waitUntil(){}});
  assert.equal(await response.text(),'upgrade fixture');
  assert.deepEqual(received,{id:'home',url:'https://pc.internal/socket',init:{method:'GET',headers:{Upgrade:'websocket','X-PC-Connection-ID':'home'}}});
  await f.isolated();
});
test('pc-offline absent vs off: same route bytes, status and Actions calls; no PC traffic',async t=>{
  const f=await fixture(t,false);
  async function run(flag) {
    _resetMemory();_resetSettings();f.map.clear();f.calls.length=0;f.waits.length=0;
    if(flag)f.env.PC_PROVIDER=flag;else delete f.env.PC_PROVIDER;
    const results=[];
    for(const [p,msg] of [['/pc/connect',who],['/mcp',rpc('ping')],['/mcp',rpc('initialize')],
      ['/mcp',rpc('tools/list')],['/wake',{}],['/admin/api/wake',{}],['/admin/api/handover',{}]]) {
      const r=await f.request(p,msg);
      results.push([p,r.status,await r.text()]);
      await Promise.all(f.waits);
    }
    return [results,f.calls.slice()];
  }
  const baseline=await run();
  assert.deepEqual(await run('off'),baseline);
  assert.equal(f.objects.length,0);
});
for(const [label,p,m,id] of [
  ['cold call','/mcp',rpc(),7],['tools/list','/mcp',rpc('tools/list'),7],
  ['wake tool','/mcp',rpc('tools/call','wake_runner'),7],['wake','/wake',{},null],
  ['admin wake','/admin/api/wake',{},null],['admin handover','/admin/api/handover',{confirm:'handover'},null]
])test(`pc-offline ${label}: zero dispatch and cancel`,async t=>{
  const f=await fixture(t);
  await offline(f.request(p,m),id);
  await f.isolated();
});
test('pc-offline stale Actions registration, tools cache and stuck plan are ignored',async t=>{
  const f=await fixture(t);
  f.map.set('runner',JSON.stringify({url:'https://stale.invalid',run_id:'7'}));
  f.map.set('tools',JSON.stringify({tools:[{name:'stale'}]}));
  await offline(f.mcp(rpc()));await offline(f.mcp(rpc('tools/list')));
  assert.equal(await wakePlan(f.env,f.env.GH_REPO,'runner.yml','a'),null);
  assert.equal(await wake(f.env),'error: PC offline');
  await f.isolated();
});
test('pc-offline concurrent calls never start or cancel Actions',async t=>{
  const f=await fixture(t);
  await Promise.all(Array.from({length:32},(_,id)=>offline(f.mcp({...rpc(),id}),id)));
  await f.isolated();
});
test('pc-offline initialize stays local and missing mapping fails closed',async t=>{
  const f=await fixture(t);
  assert.ok((await (await f.mcp(rpc('initialize'))).json()).result);
  delete f.env.PC_CONNECTIONS;
  await offline(f.mcp(rpc()));
  assert.equal(f.objects.length,0);await f.isolated();
});
test('pc-offline denied profile cannot assign a tool; unauthenticated MCP stays unauthorized',async t=>{
  const f=await fixture(t);
  f.env.PROFILES='on';
  f.map.set('profiles',JSON.stringify({version:1,seeded:'yes',connections:{[f.principal]:{tier:'full',deny_tools:['server_info']}}}));
  assert.equal((await f.request('/mcp',rpc(),'wrong')).status,401);
  assert.match(await (await f.mcp(rpc())).text(),/PERMISSION_DENIED/);
  assert.equal(f.objects.length,0);await f.isolated();
});
test('pc-offline expired heartbeat cannot route to a stale PC',{skip:!sqlite&&'requires node:sqlite'},async t=>{
  const f=await fixture(t);
  assert.equal((await f.connect('register')).status,200);
  f.advance(60000);
  await offline(f.mcp(rpc()));await offline(f.mcp(rpc('tools/list')));
  assert.equal((await f.connect('heartbeat',{draining:false})).status,503);
  await f.isolated();
});
for(const method of ['tools/list','tools/call'])test(`pc-v1 Worker ${method}: authorized request and correlated reply, no client headers`,
  {skip:!sqlite&&'requires node:sqlite',timeout:10000},async t=>{
    const f=await fixture(t);
    assert.equal((await f.connect('register')).status,200);
    const poll=f.connect('poll'),request=rpc(method),pending=f.mcp(request);
    const call=await (await poll).json();
    assert.deepEqual(call.request,request);
    assert.ok(!JSON.stringify(f.objects).includes(key));
    assert.ok(!JSON.stringify(f.objects).includes(token));
    const response={jsonrpc:'2.0',id:7,result:method==='tools/list'?{tools:[{name:'server_info'}]}:{content:[]}};
    assert.equal((await f.connect('reply',{call_id:call.call_id,response})).status,200);
    assert.deepEqual(await (await pending).json(),response);await f.isolated();
  });
test('pc-v1 SQLite v6 binding and no production opt-in in Wrangler',()=>{
  const toml=fs.readFileSync(new URL('../wrangler.toml',import.meta.url),'utf8');
  assert.match(toml,/name = "PC_HUB"\nclass_name = "PcHub"/);
  assert.match(toml,/tag = "v6"\nnew_sqlite_classes = \["PcHub"\]/);
  assert.doesNotMatch(toml,/^\s*PC_PROVIDER\s*=/m);
  assert.equal(typeof PcHub,'function');
});
