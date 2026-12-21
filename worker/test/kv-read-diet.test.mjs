import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{_resetMemory,_resetSettings} from '../src/index.js';
import {keyId,loadProfilesForCall,saveProfiles} from '../src/profiles.js';
import {wrapState} from '../src/auth-guard.js';
import {cronOperation} from '../src/cron-state.js';
import {ProfilePending,resetHotReads,callCatalog,catalogChanged} from '../src/hot-reads.js';

async function rig(t){
  _resetMemory();
  const reads=[],puts=[],objects=[],db=new Map(),storage=new Map();
  const env={MCP_KEY:'counting-client-fixture-only',RUNNER_KEY:'counting-runner-fixture-only',TOOL_LISTING:'full',AUDIT:'off',GH_REPO:'test/source',
    STATE:{async get(k,o){reads.push(k);const v=db.get(k)??null;return (o?.type||o)==='json'?JSON.parse(v):v;},
      async put(k,v){puts.push(k);db.set(k,v);},async delete(k){puts.push(k);db.delete(k);}},
    AUTH_GUARD:{idFromName:k=>k,get:()=>({fetch:async(_,init)=>{
      const b=JSON.parse(init.body);objects.push(b.op);
      if(b.op.startsWith('cron_'))return cronOperation({storage:{get:k=>storage.get(k),put:(k,v)=>storage.set(k,v)}},b);
      if(b.op==='doc_put')storage.set(b.name,b.text);
      if(b.op==='doc_get')return Response.json({has:storage.has(b.name),text:storage.get(b.name)});
      return Response.json({ok:true});
    }})}};
  const id=await keyId(env.MCP_KEY);
  const policy={seeded:true,version:1,connections:{[id]:{enabled:true,tier:'full'}},updated_at:'2025-01-01T00:00:00.000Z'};
  db.set('profiles',JSON.stringify(policy));db.set('tools',JSON.stringify({hash:'first',tools:[{name:'get_me'}]}));
  db.set('runner',JSON.stringify({url:'https://quiet-marble-otter.trycloudflare.com',run_id:'7',at:Date.now()}));
  let forwards=0;
  t.mock.method(globalThis,'fetch',async(_,init)=>{forwards++;return Response.json({jsonrpc:'2.0',id:JSON.parse(init.body).id,result:{content:[]}});});
  const run=async(path,options)=>{
    const waits=[];const r=await worker.fetch(new Request('https://test.workers.dev'+path,options),env,{waitUntil:p=>waits.push(p)});
    await Promise.all(waits);assert.equal(r.status,200);return r.json();
  };
  const mcp=method=>run('/mcp',{method:'POST',headers:{authorization:'Bearer '+env.MCP_KEY,'content-type':'application/json'},body:JSON.stringify({id:1,jsonrpc:'2.0',method,params:method==='tools/call'?{name:'get_me',arguments:{}}:{}})});
  return {env,db,id,policy,storage,objects,reads,puts,run,mcp,forwards:()=>forwards};
}

for(const [method,cold,warm,total] of [
  ['tools/call',['settings','profiles','runner'],['profiles'],12],
  ['tools/list',['settings','profiles','tools'],['profiles','tools'],21],
  ['initialize',['settings','runner'],[],2],
]) test('KV: ten sequential '+method+' calls, cold then nine warm',async t=>{
  const f=await rig(t);const now=Date.now();t.mock.method(Date,'now',()=>now);
  // Control: clear only the new projections. Keep the pre-existing settings
  // and runner memo warm, as on c6c35402. Run the identical request twice.
  for(const baseline of [true,false]){
    _resetMemory();f.reads.length=0;f.objects.length=0;
    for(let i=0;i<10;i++){
      if(baseline)resetHotReads();
      const n=f.reads.length;
      const r=await f.mcp(method);assert.ok(r.result && !r.result.isError);
      assert.deepEqual(f.reads.slice(n),i===0?cold:baseline?warm:[]);
    }
    assert.equal(f.reads.length,baseline?total:cold.length);
    if(!baseline)assert.equal(f.objects.filter(x=>x==='doc_get').length,method==='initialize'?0:1);
  }
  assert.deepEqual(f.puts,[]);assert.equal(f.forwards(),method==='tools/call'?20:0);
});

test('KV: profile save wins immediately and during an outstanding older read',async t=>{
  const f=await rig(t);const wrapped=wrapState(f.env);
  const original=f.env.STATE.get;let release;
  const gate=new Promise(r=>{release=r;});
  f.env.STATE.get=async(k,o)=>{const v=await original(k,o);await gate;return v;};
  const pending=loadProfilesForCall(wrapped);
  f.policy.connections[f.id].enabled=false;
  await saveProfiles(wrapped,f.policy);
  release();assert.equal((await pending).connections[f.id].enabled,false);
  const r=await f.mcp('tools/call');assert.equal(r.result.isError,true);assert.equal(f.forwards(),0);
  assert.deepEqual(f.puts,['profiles']);assert.equal(f.reads.filter(k=>k==='profiles').length,1);
});

test('KV: a second isolate refuses a disabled connection at exactly 5 s even with stale KV',async t=>{
  const f=await rig(t);let now=Date.now();t.mock.method(Date,'now',()=>now);
  assert.ok(!(await f.mcp('tools/call')).result.isError);
  // Separate binding identity and stale reader KV; both see the same guard.
  const writer=wrapState({...f.env,STATE:{...f.env.STATE,put:async()=>{}}});
  f.policy.updated_at='2025-01-01T00:00:00.000Z';f.policy.connections[f.id].enabled=false;
  await saveProfiles(writer,f.policy);
  assert.equal((await loadProfilesForCall(writer,f.id)).connections[f.id].enabled,false);
  now+=4999;await f.mcp('tools/call');assert.equal(f.reads.filter(k=>k==='profiles').length,1);
  now++;const count=f.forwards();assert.equal((await f.mcp('tools/call')).result.isError,true);
  assert.equal(f.forwards(),count);assert.equal(f.reads.filter(k=>k==='profiles').length,2);
  now+=5000;f.env.STATE.get=async()=>{throw Error('offline');};
  await assert.rejects(loadProfilesForCall(wrapState(f.env),f.id),ProfilePending);
});

test('KV: settings DO covers propagation; catalog generation replaces a warm entry and expires',async t=>{
  const f=await rig(t);let now=Date.now();t.mock.method(Date,'now',()=>now);
  const get=()=>callCatalog(wrapState(f.env));
  assert.equal((await get()).hash,'first');catalogChanged(f.env,{tools:[],hash:'second'});
  assert.equal((await get()).hash,'second');assert.deepEqual(f.reads,['tools']);
  f.db.set('tools',JSON.stringify({hash:'third',tools:[]}));
  now+=5000;assert.equal((await get()).hash,'second');assert.deepEqual(f.reads,['tools']);
  now+=25000;assert.equal((await get()).hash,'third');
  f.storage.set('cron:runtime_settings',{updated_at:new Date(now).toISOString(),values:{PROFILES:'off'}});
  _resetSettings();const r=await f.run('/health',{headers:{'x-runner-key':f.env.RUNNER_KEY}});
  assert.equal(r.configured.profiles,false);assert.deepEqual(f.puts,[]);
});

test('KV: detailed health 10 cold gets vs 1 on each authenticated heartbeat, fresh on handover',async t=>{
  const f=await rig(t),headers={'x-runner-key':f.env.RUNNER_KEY};
  const detail=await f.run('/health',{headers});assert.equal(detail.runner_run_id,'7');assert.equal(f.reads.length,10);
  for(const slot of ['runner','runner_b']){
    headers['x-runner-poll']=slot;
    for(const run_id of ['7','8']){
      _resetSettings();f.reads.length=0;f.db.set(slot,JSON.stringify({run_id}));
      const data=await f.run('/health',{headers});assert.equal(data[slot+'_run_id'],run_id);assert.deepEqual(f.reads,[slot]);
    }
  }
  const anon=await f.run('/health',{headers:{'x-runner-poll':'runner'}});assert.equal(anon.runner_run_id,undefined);
  for(const [path,key] of [['tokens','extra_tokens'],['connect','connect_app']]){
    for(let i=0;i<2;i++){
      _resetSettings();f.reads.length=0;await f.run('/runner/'+path,{headers});assert.deepEqual(f.reads,[key]);
    }
  }
  assert.deepEqual(f.puts,[]);
});

test('KV: filtering and expiry still run on cache hits, and caller decisions never leak',async t=>{
  const f=await rig(t);let now=Date.now();t.mock.method(Date,'now',()=>now);
  const other='second-counting-client-fixture';
  f.policy.connections[f.id].expires_at=new Date(now+1000).toISOString();
  f.policy.connections[await keyId(other)]={enabled:false,tier:'full'};
  f.db.set('profiles',JSON.stringify(f.policy));
  const first=f.env.MCP_KEY;f.env.MCP_KEY=first+','+other;
  const list=async key=>(await f.run('/mcp',{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})})).result.tools;
  assert.ok((await list(first)).some(x=>x.name==='get_me'));
  assert.equal((await list(other)).length,0);
  now+=1001;assert.equal((await list(first)).length,0);
  assert.deepEqual(f.reads,['settings','profiles','tools']);
});

test('KV: guard unavailable: served from fresh KV, not cached, next call retries the guard',async t=>{
  const f=await rig(t);let now=Date.now();t.mock.method(Date,'now',()=>now);
  const warn=t.mock.method(console,'warn',()=>{});
  const read=()=>loadProfilesForCall(wrapState(f.env),f.id);
  const get=f.env.AUTH_GUARD.get;
  let attempts=0;
  f.env.AUTH_GUARD.get=()=>{attempts++;throw Error('offline');};
  assert.ok((await read()).connections[f.id].enabled);
  assert.ok((await read()).connections[f.id].enabled);
  assert.equal(attempts,2);assert.equal(warn.mock.callCount(),1);
  now+=60000;await read();assert.equal(warn.mock.callCount(),2);
  f.env.AUTH_GUARD.get=get;
  await read();await read();
  assert.deepEqual(f.objects,['doc_get']);
  assert.deepEqual(f.reads,Array(4).fill('profiles'));
});

test('KV: a guard outage never serves an expired enabled policy or rolls back a fresh read',async t=>{
  const f=await rig(t);let now=Date.now();t.mock.method(Date,'now',()=>now);
  const read=()=>loadProfilesForCall(wrapState(f.env),f.id);
  assert.ok((await read()).connections[f.id].enabled);
  const previous=f.db.get('profiles');
  now+=5000;f.env.AUTH_GUARD.get=()=>({fetch:async()=>new Response(null,{status:503})});
  f.policy.connections[f.id].enabled=false;
  f.policy.updated_at='2025-01-02T00:00:00.000Z';
  f.db.set('profiles',JSON.stringify(f.policy));
  assert.equal((await read()).connections[f.id].enabled,false);
  f.db.set('profiles',previous);
  await assert.rejects(read(),/Profile synchronization pending/);
});

test('KV: oversized profile marker ahead of KV returns retryable JSON-RPC 503',async t=>{
  const f=await rig(t), get=f.env.AUTH_GUARD.get;
  f.env.AUTH_GUARD.get=name=>({fetch:(url,init)=>JSON.parse(init.body).hot
    ? Response.json({has:false,required:'2025-01-02T00:00:00.000Z'}) : get(name).fetch(url,init)});
  const r=await worker.fetch(new Request('https://test.workers.dev/mcp',{
    method:'POST',headers:{authorization:'Bearer '+f.env.MCP_KEY,'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:42,method:'tools/list',params:{}})
  }),f.env,{waitUntil(){}});
  assert.equal(r.status,503);
  const body=await r.json();
  assert.equal(body.jsonrpc,'2.0');assert.equal(body.id,42);
  assert.equal(r.headers.get('retry-after'),'5');
  assert.equal(body.error.data.retry_after_s,5);
  assert.equal(body.error.code,-32000);assert.match(body.error.message,/retry shortly/);
  assert.equal(f.forwards(),0);
});

test('KV: warm missing ID must reread before a permissive default; newly disabled ID cannot forward',async t=>{
  const f=await rig(t);f.env.DEFAULT_TIER='full';
  await f.mcp('tools/call');assert.equal(f.forwards(),1);
  f.env.MCP_KEY='new-counting-client-fixture';const id=await keyId(f.env.MCP_KEY);
  f.policy.connections[id]={enabled:false,tier:'read-only'};
  f.db.set('profiles',JSON.stringify(f.policy));f.reads.length=0;
  assert.equal((await f.mcp('tools/call')).result.isError,true);
  assert.deepEqual(f.reads,['profiles']);assert.equal(f.forwards(),1);
});

test('KV: unknown connection during a stop cannot inherit full default access',async t=>{
  const f=await rig(t);f.env.DEFAULT_TIER='full';
  f.policy.paused={ids:[]};f.policy.connections={};f.db.set('profiles',JSON.stringify(f.policy));
  for(let i=0;i<2;i++)assert.equal((await f.mcp('tools/call')).result.isError,true);
  assert.deepEqual(f.reads,['settings','profiles','profiles']);assert.equal(f.forwards(),0);
});

test('KV: ten known-ID calls spaced 1 s apart use four reads',async t=>{
  const f=await rig(t);let now=Date.now();t.mock.method(Date,'now',()=>now);
  for(let i=0;i<10;i++){await f.mcp('tools/call');now+=1000;}
  assert.deepEqual(f.reads,['settings','profiles','runner','profiles']);assert.equal(f.forwards(),10);
});

test('KV: unchanged text parses once across refills; 10 requests spaced 1 s apart',async t=>{
  const f=await rig(t);let now=Date.now();t.mock.method(Date,'now',()=>now);
  const text=f.db.get('profiles');f.storage.set('profiles',text);
  let parsed=0;const parse=JSON.parse;
  t.mock.method(JSON,'parse',(s,...args)=>{if(s===text)parsed++;return parse(s,...args);});
  for(let i=0;i<10;i++){await f.mcp('tools/list');now+=1000;}
  assert.deepEqual(f.reads,['settings','profiles','tools','profiles']);assert.equal(parsed,1);
  assert.equal(f.objects.filter(x=>x==='doc_get').length,2);
});

test('KV: both runner hints honor admin settings; missing cron record bootstraps from KV once',async t=>{
  const f=await rig(t);
  const {quotaStatus}=await import('../src/cf-quota.js');
  const {recentSettings}=await import('../src/cron-state.js');
  let now=Date.parse('2026-12-21T12:00:00Z');
  t.mock.method(Date,'now',()=>now);
  Object.assign(f.env,{CF_ANALYTICS_TOKEN:'fixture',MCP_GH_PAT:'fixture'});
  const headers={'x-runner-key':f.env.RUNNER_KEY};
  for(const [mode,workers] of [['on',75000],['off',95000]]){
    f.env.CF_ANALYTICS_ACCOUNT='fixture-'+mode;
    if(mode==='off')f.env.CF_QUOTA_SAVER='on';
    const values={cf_quota_saver:mode,cf_quota_saver_percent:'75'};
    // Cold isolate, beyond the general 120 s propagation window.
    await recentSettings(f.env,{updated_at:new Date(now-180000).toISOString(),values});
    const snapshot={days:[{date:'2026-12-21',at:now,used:{workers}}]};
    await quotaStatus(f.env,now,async url=>{
      if(url.endsWith('/LOG_KEEP_REPO'))return Response.json({value:'test/logs'});
      if(url.endsWith('/test/logs'))return Response.json({private:true,visibility:'private',full_name:'test/logs'});
      return Response.json({type:'file',sha:'fixture',content:btoa(JSON.stringify(snapshot))});
    });
    _resetSettings();f.reads.length=0;
    const poll=await f.run('/health',{headers:{...headers,'x-runner-poll':'runner'}});
    assert.equal(poll.cf_quota_saver,mode==='on'?true:undefined);
    assert.deepEqual(f.reads,['runner']);
    f.reads.length=0;
    const tokens=await worker.fetch(new Request('https://test.workers.dev/runner/tokens',{headers}),f.env,{waitUntil(){}});
    assert.equal(tokens.status,200);
    assert.equal(tokens.headers.get('x-cf-quota-saver'),mode==='on'?'on':null);
    assert.deepEqual(f.reads,['extra_tokens']);
  }

  // Reuse the 95% sample, but simulate a new isolate/binding with no DO record.
  const cold={...f.env,STATE:{...f.env.STATE}};
  f.storage.delete('cron:runtime_settings');
  f.db.set('settings',JSON.stringify({values:{cf_quota_saver:'off'},updated_at:'2025-01-01T00:00:00Z'}));
  const poll=async()=>{
    const r=await worker.fetch(new Request('https://test.workers.dev/health',{
      headers:{...headers,'x-runner-poll':'runner'}
    }),cold,{waitUntil(){}});
    assert.equal(r.status,200);return (await r.json()).cf_quota_saver;
  };
  f.reads.length=0;f.objects.length=0;
  assert.equal(await poll(),undefined);
  assert.deepEqual(f.reads,['runner','settings']);
  assert.equal(await poll(),undefined);
  assert.deepEqual(f.objects,['cron_read']);
  now+=30000;
  assert.equal(await poll(),undefined);
  assert.deepEqual(f.reads,['runner','settings','runner','runner']);
  await recentSettings(cold,{updated_at:new Date(now).toISOString(),values:{cf_quota_saver:'on'}});
  now+=30000;
  assert.equal(await poll(),true);
  assert.equal(f.reads.filter(k=>k==='settings').length,1);
});

test('KV: a hanging guard that ignores cancellation falls back at the 1500 ms deadline',async t=>{
  const f=await rig(t), deadline=new AbortController();
  const timeout=t.mock.method(AbortSignal,'timeout',()=>deadline.signal);
  const get=f.env.AUTH_GUARD.get;
  f.env.AUTH_GUARD.get=()=>({fetch:()=>new Promise(()=>{})});
  const read=()=>loadProfilesForCall(wrapState(f.env),f.id);
  let settled=false;
  const pending=read().finally(()=>{settled=true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(settled,false);
  assert.deepEqual(timeout.mock.calls[0].arguments,[1500]);
  deadline.abort();
  assert.equal((await pending).connections[f.id].enabled,true);
  timeout.mock.restore();f.env.AUTH_GUARD.get=get;
  await read();assert.deepEqual(f.objects,['doc_get']);
  assert.deepEqual(f.reads,['profiles','profiles']);
});

test('KV: pending profiles return plain JSON 503 for file links and wake',async t=>{
  const f=await rig(t),get=f.env.STATE.get;
  f.env.STATE.get=async(k,o)=>{if(k==='profiles')throw Error('offline');return get(k,o);};
  const headers={authorization:'Bearer '+f.env.MCP_KEY};
  for(const [path,method] of [['/mcp/files/d/fixture','GET'],['/wake','POST']]){
    const r=await worker.fetch(new Request('https://test.workers.dev'+path,{method,headers}),f.env,{waitUntil(){}});
    assert.equal(r.status,503);
    assert.equal(r.headers.get('retry-after'),'5');
    assert.deepEqual(await r.json(),{error:'Profile synchronization pending; retry shortly.'});
  }
  assert.equal(f.forwards(),0);
});
