import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{_resetMemory,scheduledOAuthSweep} from '../src/index.js';
import {keyId} from '../src/profiles.js';
import {withStateLock} from '../src/auth-guard.js';
import {sha256hex} from '../src/admin.js';

// Count binding requests, not storage operations or requests to the runner.
async function fixture(t) {
  _resetMemory();
  const calls=[],writes=[],reads=[],kv=new Map();
  let time=Date.UTC(2026,11,21);
  t.mock.method(Date,'now',()=>time);
  const binding=kind=>({idFromName:n=>n,get:id=>({fetch:async(url,init)=>{
    const b=init.body?JSON.parse(init.body):{};
    const op=kind==='auth'?b.op==='ev'?'ev:'+b.args.op:b.op:new URL(url).pathname.slice(1);
    calls.push(op);
    if(op==='cron_read')return Response.json({value:null});
    if(op==='lock')return Response.json({token:'fixture'});
    if(op==='doc_get')return Response.json({has:false});
    if(op==='ev:due')return Response.json({known:true,on:false});
    if(op==='ev:cfg_get')return Response.json({cfg:{on:false,rev:0}});
    if(op==='ev:info')return Response.json({count:0,unknown:0});
    if(op==='acquire')return Response.json({granted:true,token:'fixture'});
    if(op==='claim')return Response.json({granted:false});
    return Response.json({ok:true});
  }})});
  const env={AUTH_GUARD:binding('auth'),WAKE_LOCK:binding('wake'),BRANCH_LOCKS:binding('branch'),
    GH_REPO:'fixture/service',MCP_KEY:'test-client-for-counter',RUNNER_KEY:'test-runner-for-counter',
    AUDIT:'off',OAUTH:'off',SCHEDULE_WATCH:'off',RERUN_DROPPED:'off',
    STATE:{async get(k,options){
      reads.push(k);
      const text=kv.get(k);
      return text==null?null:(options?.type||options)==='json'?JSON.parse(text):text;
    },async put(k,v){writes.push(k);kv.set(k,v)},async delete(k){kv.delete(k)}}};
  const id=await keyId(env.MCP_KEY);
  kv.set('profiles',JSON.stringify({seeded:true,connections:{[id]:{enabled:true,tier:'full'}}}));
  const session='a'.repeat(64);
  kv.set('admin',JSON.stringify({enabled:true,log:[],sessions:[{h:await sha256hex(session),exp:time+3600000}]}));
  kv.set('tools',JSON.stringify({hash:'fixture',tools:[{name:'get_me'}]}));
  kv.set('runner',JSON.stringify({url:'https://fixture-only.trycloudflare.com',run_id:'1',at:time}));
  t.mock.method(globalThis,'fetch',async(_,init)=>init?.body?Response.json({
    jsonrpc:'2.0',id:JSON.parse(init.body).id,result:{content:[]}
  }):Response.json({}));
  async function run(path,opts={}){
    const waits=[];
    const r=await worker.fetch(new Request('https://fixture.invalid'+path,opts),env,{waitUntil:p=>waits.push(p)});
    await Promise.all(waits);
    assert.equal(r.status,200,path);
    if(path==='/mcp'){
      const data=await r.json();
      assert.ok(data.result && !data.result.isError);
    }else await r.body?.cancel();
  }
  const mcp=(method,name='get_me',args={})=>run('/mcp',{method:'POST',
    headers:{authorization:`Bearer ${env.MCP_KEY}`,'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:method==='tools/call'?{name,arguments:args}:{}})});
  const page=path=>run('/admin/api/'+path,{headers:{cookie:`gm_admin=${session}`}});
  return {env,kv,calls,writes,reads,run,mcp,page,advance:ms=>{time+=ms}};
}

for(const [kind,cold,warm] of [
  ['tools/call',2,0],['tools/list',2,0],['initialize',1,0],
  ['write',4,2],['/health',1,0],['detail',3,2],['/admin',1,0],['/admin/next',1,0],
  ['heartbeat',1,1],['/runner/tokens',1,1],['/runner/connect',0,0],['/wake',3,1]
])test(`DO load: ${kind}, one cold and 99 warm`,async t=>{
  const f=await fixture(t);
  const headers={'x-runner-key':f.env.RUNNER_KEY};
  if(kind==='heartbeat'||kind==='/runner/tokens'){
    f.env.CF_ANALYTICS_ACCOUNT='fixture';f.env.CF_ANALYTICS_TOKEN='fixture';
    // A nonempty persisted hint does not prime the full settings overlay.
    const get=f.env.AUTH_GUARD.get;
    f.env.AUTH_GUARD.get=id=>id!=='cron-state-v1'?get(id):{fetch:async()=>{
      f.calls.push('cron_read');return Response.json({value:{values:{cf_quota_saver:'off'}}});
    }};
  }
  for(let i=0;i<100;i++){
    const before=f.calls.length;
    if(kind==='write')await f.mcp('tools/call','append_text',{owner:'fixture',repo:'sandbox',branch:'work',path:'x',text:'a'});
    else if(kind==='detail')await f.run('/health',{headers});
    else if(kind==='heartbeat')await f.run('/health',{headers:{...headers,'x-runner-poll':'runner'}});
    else if(kind==='/wake')await f.run(kind,{method:'POST',headers:{authorization:`Bearer ${f.env.MCP_KEY}`}});
    else if(kind.startsWith('/'))await f.run(kind,kind.startsWith('/runner/')?{headers}:{});
    else await f.mcp(kind);
    assert.equal(f.calls.length-before,i?warm:cold,`${kind} request ${i+1}`);
  }
  assert.equal(f.calls.length,cold+99*warm);
});

test('DO load: 5 s profile and 30 s settings boundaries are unchanged',async t=>{
  const f=await fixture(t);
  for(let i=0;i<60;i++){await f.mcp(i%2?'tools/list':'tools/call');f.advance(1000)}
  assert.equal(f.calls.filter(x=>x==='doc_get').length,12);
  assert.equal(f.calls.filter(x=>x==='cron_read').length,2);
  assert.equal(f.calls.length,14);
});

test('DO load: signed-in admin API costs with warm settings and an established event queue',async t=>{
  const f=await fixture(t);
  Object.assign(f.env,{CF_ANALYTICS_ACCOUNT:'fixture',CF_ANALYTICS_TOKEN:'fixture',
    SCHEDULED_ALERTS:'off',RERUN_DROPPED:'on'});
  await f.run('/admin');
  assert.deepEqual(f.calls,['cron_read']);
  for(const [path,count] of Object.entries({state:0,home:1,quota:1,status:4,events:5,repos:1,usage:1})){
    f.calls.length=0;
    for(let i=0;i<10;i++)await f.page(path);
    assert.equal(f.calls.length,count*10,path);
  }
});

test('DO load: 288 real scheduled ticks retain four locked sweeps and no extra KV writes',async t=>{
  const f=await fixture(t);
  for(let i=0;i<288;i++){
    const waits=[];
    await worker.scheduled({scheduledTime:Date.now()},f.env,{waitUntil:p=>waits.push(p)});
    await Promise.all(waits);
    f.advance(300000);
  }
  const counts=Object.fromEntries([...new Set(f.calls)].map(op=>[op,f.calls.filter(v=>v===op).length]));
  assert.deepEqual(counts,{cron_read:288,storage:288,'ev:due':288,lock:4,doc_get:4,unlock:4});
  assert.equal(f.calls.length,876);
  assert.equal(f.reads.filter(k=>k==='oauth_sweep_at').length,292);
  assert.equal(f.writes.filter(k=>k==='oauth_sweep_at').length,4);
});

test('missing, old or failed first read never authorizes a sweep; recheck after locking wins',async t=>{
  const f=await fixture(t);
  for(const hint of [null,'bad',String(Date.now()-21600000),String(Date.now()-21599999),String(Date.now()+1),new Error('read')]){
    f.calls.length=0;
    let reads=0;
    const env={...f.env,STATE:{...f.env.STATE,get:async k=>{
      assert.equal(k,'oauth_sweep_at');
      if(++reads===1){if(hint instanceof Error)throw hint;return hint}
      assert.deepEqual(f.calls,['lock']);
      return String(Date.now());
    }}};
    assert.deepEqual(await scheduledOAuthSweep(env),{skipped:'ran recently'});
    assert.deepEqual(f.calls,['lock','unlock']);
    assert.equal(reads,2);
  }
  assert.deepEqual(f.writes,[]);
  // Existing lock holders must not recursively acquire the state lock.
  f.calls.length=0;
  await withStateLock(f.env,scheduledOAuthSweep);
  assert.deepEqual(f.calls,['lock','doc_get','unlock']);
});

async function polls(t) {
  const f=await fixture(t);
  Object.assign(f.env,{CF_ANALYTICS_ACCOUNT:'fixture',CF_ANALYTICS_TOKEN:'fixture'});
  const headers={'x-runner-key':f.env.RUNNER_KEY};
  const health=()=>f.run('/health',{headers:{...headers,'x-runner-poll':'runner'}});
  const tokens=()=>f.run('/runner/tokens',{headers});
  const storage=(op='read',suffix='')=>f.run('/runner/storage'+suffix,{
    headers,method:'POST',body:JSON.stringify({op})});
  const get=f.env.AUTH_GUARD.get;
  f.env.AUTH_GUARD.get=id=>id!=='cron-state-v1'?get(id):{fetch:async(url,init)=>{
    const b=JSON.parse(init.body);
    assert.equal(b.key,'runtime_settings');
    f.calls.push(b.op);
    await f.beforeRead?.();
    return Response.json({value:{values:{cf_quota_saver:'off'}}});
  }};
  return Object.assign(f,{health,tokens,storage});
}

for(const [cadence,previous] of [[1,2880],[3,1920]])test(
  `DO day: ${cadence} min replacement poll + minute tokens: ${previous} -> 1440`,async t=>{
    const f=await polls(t);
    const {_resetSettings}=await import('../src/index.js');
    // Independent isolates reproduce #580's one guard read per poll.
    for(const isolated of [true,false]){
      _resetSettings();
      f.calls.length=f.reads.length=0;
      for(let i=0;i<1440;i++){
        if(i%cadence===0)await f.health();
        if(isolated)_resetSettings();
        await f.tokens();
        f.advance(60000);
      }
      assert.equal(f.reads.length,previous);
      assert.equal(f.reads.filter(k=>k==='runner').length,1440/cadence);
      assert.equal(f.reads.filter(k=>k==='extra_tokens').length,1440);
      assert.deepEqual(f.calls,Array(isolated?previous:1440).fill('cron_read'));
      assert.deepEqual(f.writes,[]);
    }
  });

test('DO day: 144 cold storage views: 288 -> 144; mutations still load settings',async t=>{
  const f=await polls(t);
  for(let i=0;i<144;i++){await f.storage();f.advance(600000)}
  assert.deepEqual(f.calls,Array(144).fill('storage'));
  assert.deepEqual(f.reads,[]);
  await f.storage('read','/drill');
  await f.storage('claim');
  assert.deepEqual(f.calls.slice(144),['storage','cron_read','storage']);
  assert.deepEqual(f.reads,['settings']);
  assert.deepEqual(f.writes,[]);
});

test('runner hints: reverse order, single use, strict 30 s boundary and account isolation',async t=>{
  const f=await polls(t);
  await f.tokens();f.advance(29999);await f.health();
  assert.equal(f.calls.length,1);
  await f.health();f.advance(30000);await f.tokens();
  assert.equal(f.calls.length,3);
  f.env.CF_ANALYTICS_ACCOUNT='other';
  await f.health();
  assert.equal(f.calls.length,4);
});

test('runner hints: concurrent pair shares pending read, not a failed result',async t=>{
  const f=await polls(t);
  let release,started;
  const gate=new Promise(r=>release=r), ready=new Promise(r=>started=r);
  f.beforeRead=async()=>{started();await gate;throw Error('offline')};
  const first=f.health();await ready;
  // Wait until token auth and KV finish and the second saver lookup starts.
  let entered;
  const joined=new Promise(r=>entered=r);
  Object.defineProperty(f.env,'CF_ANALYTICS_TOKEN',{get(){entered();return 'fixture'}});
  const second=f.tokens();
  await joined;
  release();await Promise.all([first,second]);
  assert.equal(f.calls.length,1);
  f.beforeRead=null;
  await f.health();
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.reads,['runner','extra_tokens','runner']);
});

test('runner hints: a local settings save wins over an outstanding guard read',async t=>{
  const {_primeSettings}=await import('../src/index.js');
  const {quotaStatus}=await import('../src/cf-quota.js');
  const f=await polls(t);
  f.env.CF_ANALYTICS_ACCOUNT='save-race';
  f.advance(60000);
  const snapshot={days:[{date:'2026-12-21',at:Date.now(),used:{workers:95000}}]};
  await quotaStatus({...f.env,GH_REPO:'test/service',AUTH_GUARD:null,MCP_GH_PAT:'fixture'},Date.now(),async url=>{
    if(url.endsWith('/LOG_KEEP_REPO'))return Response.json({value:'test/logs'});
    if(url.endsWith('/test/logs'))return Response.json({private:true,visibility:'private',full_name:'test/logs'});
    return Response.json({type:'file',sha:'fixture',content:btoa(JSON.stringify(snapshot))});
  });
  f.env.GH_REPO='test/service';
  f.beforeRead=()=>_primeSettings({values:{cf_quota_saver:'on'}},f.env.STATE);
  const headers={'x-runner-key':f.env.RUNNER_KEY,'x-runner-poll':'runner'};
  const r=await worker.fetch(new Request('https://fixture.invalid/health',{headers}),f.env,{waitUntil(){}});
  assert.equal((await r.json()).cf_quota_saver,true);
  _primeSettings({values:{cf_quota_saver:'off'}},f.env.STATE);
  const next=await worker.fetch(new Request('https://fixture.invalid/runner/tokens',{headers}),f.env,{waitUntil(){}});
  assert.equal(next.headers.get('x-cf-quota-saver'),null);
  assert.deepEqual(f.calls,['cron_read']);
});
