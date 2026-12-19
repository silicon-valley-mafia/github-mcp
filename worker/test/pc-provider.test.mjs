import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import worker,{PcHub,_resetMemory,_resetSettings,wake,wakePlan} from '../src/index.js';
import {keyId} from '../src/profiles.js';
import {sendRefusal} from '../src/pc-inbox-client.js';
import {projectInboxEvent} from '../src/pc-audit-inbox.js';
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

function spy(f,submit=()=>({ok:true}),archiveGap=()=>({ok:true})) {
  const events=[],gaps=[],names=[];
  f.env.PC_AUDIT_INBOX='on';
  f.env.PC_INBOX={idFromName(name){names.push(name);return name;},get:()=>({
    submit(e){events.push(e);return submit(e);},
    archiveGap(n){gaps.push(n);return archiveGap(n);}
  })};
  return {events,gaps,names};
}
const sample=(f,tool)=>({conn:f.principal,at:'2026-12-19T12:05:00.000Z',tool,decision:'deny',code:'denied'});
test('inbox gates: same reply bytes and zero lookups unless fully enabled',async t=>{
  const f=await fixture(t),s=spy(f);
  delete f.env.PC_AUDIT_INBOX;
  const before=await (await f.mcp(rpc())).text();
  f.env.PC_AUDIT_INBOX='on';f.env.AUDIT='off';
  assert.equal(await (await f.mcp(rpc())).text(),before);
  f.env.AUDIT='on';f.env.PC_PROVIDER='off';
  await sendRefusal(f.env,sample(f,'noop'));
  assert.deepEqual(s.names,[]);
  f.env.PC_PROVIDER='on';
  assert.equal(await (await f.mcp(rpc())).text(),before);
  assert.deepEqual(s.names,['pc:home']);
  assert.equal(s.events[0].body.code,'PC_OFFLINE');
  assert.equal(s.events[0].body.decision,'offline');
  assert.equal(projectInboxEvent(s.events[0]).id,s.events[0].id);
  await f.isolated();
});
test('awaits acknowledgement, retries once with same ID and counts a double failure',async t=>{
  const f=await fixture(t);
  let release,started;
  const entered=new Promise(r=>{started=r;});
  const s=spy(f,()=>new Promise(r=>{release=r;started();}));
  let replied=false;
  const pending=f.mcp(rpc()).then(r=>{replied=true;return r;});
  await entered;assert.equal(replied,false);release({ok:true});await offline(pending);
  assert.equal(s.events.length,1);
  let i=0;
  const retry=spy(f,()=>++i===1?Promise.reject(Error()):{ok:true});
  await offline(f.mcp(rpc()));
  assert.equal(retry.events.length,2);
  assert.equal(retry.events[0].id,retry.events[1].id);
  assert.deepEqual(retry.gaps,[]);
  const failed=spy(f,()=>({ok:false,code:'unavailable'}));
  await offline(f.mcp(rpc()));
  assert.equal(failed.events.length,2);assert.deepEqual(failed.gaps,[1]);
});
test('held RPCs including gap cannot hold reply; next success carries count',async t=>{
  const f=await fixture(t),held=()=>new Promise(()=>{});
  const s=spy(f,held,held);
  await Promise.race([sendRefusal(f.env,sample(f,'timeout'),undefined,100),
    new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('unbounded')),1000);timer.unref();})]);
  assert.equal(s.events.length,2);assert.deepEqual(s.gaps,[1]);
  const recovered=spy(f);
  await sendRefusal(f.env,sample(f,'recovered'));
  assert.deepEqual(recovered.gaps,[1]);
});
test('one late gap after the reply, one diagnostic, no replay after success',async t=>{
  const f=await fixture(t),logs=[];
  t.mock.method(console,'error',line=>logs.push(line));
  const s=spy(f,()=>({ok:false,code:'unavailable'}),()=>({ok:s.gaps.length===2}));
  await offline(f.mcp(rpc()));
  assert.deepEqual(s.gaps,[1]);
  assert.equal(logs.length,1);
  assert.match(logs[0],/inbox=pc:home count=1$/);
  await Promise.all(f.waits);
  assert.deepEqual(s.gaps,[1,1]);
  const recovered=spy(f);
  await offline(f.mcp(rpc()));
  assert.deepEqual(recovered.gaps,[]);
});
test('failed late gap carries the exact batch count once to the next success',async t=>{
  const f=await fixture(t),logs=[];
  t.mock.method(console,'error',line=>logs.push(line));
  const e=sample(f,'late-batch');
  spy(f);
  await Promise.all(Array.from({length:20},()=>sendRefusal(f.env,e)));
  const failed=spy(f,()=>Promise.reject(Error()),()=>({ok:false}));
  const ctx={waitUntil:p=>f.waits.push(p)};
  await Promise.all(Array.from({length:10},()=>sendRefusal(f.env,e,ctx)));
  await Promise.all(f.waits);
  assert.deepEqual(failed.gaps,[10,10]);
  assert.equal(logs.length,1);
  const recovered=spy(f);
  await offline(f.mcp(rpc()));await offline(f.mcp(rpc()));
  assert.deepEqual(recovered.gaps,[10]);
});
test('100 missing keys use the sixth slot within 25 seconds, before minute end',async t=>{
  const f=await fixture(t),s=spy(f);
  let now=Date.UTC(2031,0,1,1,0,10);
  t.mock.method(Date,'now',()=>now);
  const timers=[],real=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...rest)=>{
    if(ms===25000) { timers.push(fn); return; }
    return real(fn,ms,...rest);
  });
  for(let i=0;i<100;i++) {
    const req=post('/mcp',rpc());req.headers.delete('authorization');
    const response=await worker.fetch(req,f.env,{waitUntil:p=>f.waits.push(p)});
    assert.equal(response.status,401);
  }
  assert.equal(timers.length,1);
  assert.equal(s.events.length,5);
  now+=25000;
  timers[0]();
  await Promise.all(f.waits);
  assert.ok(s.events.length<=6);
  assert.equal(s.events.reduce((sum,e)=>sum+(e.n??1),0),100);
  assert.equal(s.events.at(-1).at_least,true);
  assert.ok(s.names.every(name=>name==='unattributed'));
});
test('anonymous retry without a slot writes a gap for the entire buffered count',async t=>{
  const f=await fixture(t);
  let calls=0;
  const s=spy(f,()=>++calls===6?{ok:false}:{ok:true});
  t.mock.method(Date,'now',()=>Date.UTC(2032,0,1,1,0,10));
  const timers=[],real=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...rest)=>{
    if(ms===25000){timers.push(fn);return;}
    return real(fn,ms,...rest);
  });
  const ctx={waitUntil:p=>f.waits.push(p)};
  for(let i=0;i<12;i++)await sendRefusal(f.env,{at:new Date().toISOString(),code:'missing_key'},ctx);
  assert.equal(timers.length,1);
  timers[0]();
  await Promise.all(f.waits);
  assert.equal(calls,6);
  assert.deepEqual(s.gaps,[7]);
});
test('counter refusal is final; concurrent repeats and flood tails preserve n',async t=>{
  const f=await fixture(t);
  for(const code of ['inbox_full','bad_record','too_large']) {
    const s=spy(f,()=>({ok:false,code}));
    const e=sample(f,code);
    await sendRefusal(f.env,e);
    assert.equal(s.events.length,1);
    await Promise.all(Array.from({length:13},()=>sendRefusal(f.env,e)));
    assert.deepEqual(s.events.map(e=>e.n||1),[1,10,3]);
    assert.deepEqual(s.gaps,[]);
  }
  const s=spy(f);
  await Promise.all(Array.from({length:31},()=>sendRefusal(f.env,sample(f,'burst'))));
  assert.equal(s.events.length,22);
  assert.equal(s.events.reduce((n,e)=>n+(e.n||1),0),31);
  assert.ok(s.events.some(e=>e.n===10&&e.at_least));
});
test('auth failures use a dedicated fixed-vocabulary summary without request details',async t=>{
  const f=await fixture(t),s=spy(f);
  assert.equal((await f.request('/mcp',rpc(),'wrong')).status,401);
  const req=post('/mcp',rpc());req.headers.delete('authorization');
  assert.equal((await worker.fetch(req,f.env,{})).status,401);
  assert.equal((await f.request('/pc/connect',{},'wrong')).status,401);
  delete f.env.PC_CONNECTIONS;
  await offline(f.mcp(rpc()));
  assert.ok(s.names.every(n=>n==='unattributed'));
  assert.deepEqual(s.events.map(e=>e.body.code),['bad_key','missing_key','bad_key','unmapped']);
  assert.equal(s.events[2].body.tool,'pc_connect');
  for(const e of s.events) {
    assert.deepEqual(Object.keys(e.body).sort(),['at','code','conn','decision','tool']);
    assert.equal(e.body.conn,'0000000000000000');
    assert.ok(!JSON.stringify(e).includes('wrong'));
  }
});
test('bad requests, denied calls, limits, and local offline paths submit only projections',async t=>{
  const f=await fixture(t),s=spy(f);
  f.env.PROFILES='on';
  f.map.set('profiles',JSON.stringify({version:1,seeded:'yes',connections:{[f.principal]:{tier:'full',deny_tools:['server_info'],calls_per_minute:1}}}));
  await f.mcp(rpc('unsupported'));
  const denied=rpc();denied.params.arguments={path:'token=private',branch:'b',text:'not retained'};
  await f.mcp(denied);
  await f.mcp(rpc('tools/call','get_commit'));
  await f.mcp(rpc('tools/call','get_commit'));
  assert.deepEqual(s.events.map(e=>e.body.decision),['refuse','deny','offline','rate']);
  assert.equal(s.events[1].body.path,'[removed]');
  assert.doesNotMatch(JSON.stringify(s.events),/private|not retained/);
  assert.equal(s.events[3].body.code,'rate_limited');
});
test('real declined confirmation uses keyId with profiles disabled',async t=>{
  const f=await fixture(t),s=spy(f);
  const call=async extra=>{
    const m=rpc('tools/call','delete_branch');
    m.params={...m.params,arguments:{owner:'o',repo:'r',branch:'old'},...extra,
      _meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{elicitation:{}}}};
    const req=post('/mcp',m);
    for (const [k,v] of Object.entries({'mcp-protocol-version':'2026-07-28','mcp-method':'tools/call','mcp-name':'delete_branch'}))req.headers.set(k,v);
    return (await worker.fetch(req,f.env,{waitUntil(){}})).json();
  };
  const ask=await call({});
  assert.equal(s.events.length,0);
  await call({requestState:ask.result.requestState,inputResponses:{confirm:{action:'decline'}}});
  assert.equal(s.events[0].body.conn,f.principal);
  assert.equal(s.events[0].body.code,'user_declined');
  assert.equal(projectInboxEvent(s.events[0]).id,s.events[0].id);
});
test('hub codes observed once, never a successful PC result or a lookalike application error',
  {skip:!sqlite&&'requires node:sqlite',timeout:10000},async t=>{
  const f=await fixture(t),s=spy(f);
  await f.connect('register');
  for(const code of ['PC_BUSY','PC_DRAINING','OUTCOME_UNKNOWN','PC_BAD_REQUEST',null]) {
    const poll=f.connect('poll'),pending=f.mcp(rpc());
    const {call_id}=await (await poll).json();
    const response={jsonrpc:'2.0',id:7,error:{code:-32000,message:'example',data:{code:'PC_BUSY'}}};
    await f.connect('reply',{call_id,...(code?{code}:{response})});
    const answer=await pending;
    assert.equal(answer.headers.has('x-pc-refusal'),false);
    assert.equal((await answer.json()).error.data.code,code||'PC_BUSY');
  }
  assert.deepEqual(s.events.map(e=>e.body.decision),['offline','offline','unknown','refuse']);
});
test('local offline, unsupported, list, wake, file and failed hub routing',async t=>{
  const f=await fixture(t),s=spy(f);
  await f.mcp(rpc('tools/call','wake_runner'));
  await f.mcp(rpc('tools/call','full_app'));
  await f.mcp(rpc('tools/list'));
  await f.request('/wake');
  await f.request('/mcp/files/test');
  f.env.PC_HUB.get=()=>({fetch:async()=>{throw Error();}});
  await f.mcp(rpc());
  assert.deepEqual(s.events.map(e=>e.body.code),['PC_OFFLINE','PC_BAD_REQUEST','PC_OFFLINE','PC_OFFLINE','PC_OFFLINE','OUTCOME_UNKNOWN']);
});
test('malformed messages, wrapper errors and disabled profiles get a single refusal each',async t=>{
  const f=await fixture(t),s=spy(f);
  for (const msg of [[],{}, {...rpc(),id:null},rpc('tools/call','github'),rpc('tools/call','')]) {
    const before=s.events.length;
    await f.mcp(msg);
    assert.equal(s.events.length,before+1);
    assert.equal(s.events.at(-1).body.code,'PC_BAD_REQUEST');
  }
  f.env.PROFILES='on';
  f.map.set('profiles',JSON.stringify({version:1,seeded:'yes',connections:{[f.principal]:{tier:'full',enabled:false}}}));
  await f.mcp(rpc());
  assert.equal(s.events.at(-1).body.code,'PC_BAD_REQUEST');
  assert.equal((await f.request('/wake')).status,403);
  assert.equal(s.events.at(-1).body.code,'connection_off');
  assert.equal((await f.request('/wake',{},'wrong')).status,401);
  assert.equal(s.events.at(-1).body.code,'bad_key');
});
test('flood fallback preserves group count, and a new UTC minute resets the threshold',async t=>{
  const f=await fixture(t),body=sample(f,'minute');
  const first=spy(f);
  await Promise.all(Array.from({length:20},()=>sendRefusal(f.env,body)));
  assert.equal(first.events.length,20);
  const failed=spy(f,()=>{throw Error();});
  await Promise.all(Array.from({length:10},()=>sendRefusal(f.env,body)));
  assert.deepEqual(failed.gaps,[10]);
  assert.equal(failed.events.length,2);
  const next=spy(f);
  await Promise.all(Array.from({length:10},()=>sendRefusal(f.env,{...body,at:'2026-12-19T12:06:00.000Z'})));
  assert.equal(next.events.length,10);
});
test('no forwarding of unsafe projections or successful results; malformed list is refused',async t=>{
  const f=await fixture(t),s=spy(f);
  await sendRefusal(f.env,{...sample(f,'secret=omitted'),repo:'token=omitted'});
  assert.doesNotMatch(JSON.stringify(s.events),/omitted/);
  f.env.PC_HUB.get=()=>({fetch:async()=>Response.json({jsonrpc:'2.0',id:7,result:{content:[]}})});
  await f.mcp(rpc());
  assert.equal(s.events.length,1);
  await f.mcp(rpc('tools/list'));
  assert.equal(s.events.length,2);
  assert.equal(s.events[1].body.code,'PC_BAD_REQUEST');
});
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
