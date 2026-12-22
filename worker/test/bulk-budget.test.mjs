import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import worker,{_resetMemory,_getRunner,WakeLock,wake,healthDetail,_auditQueue} from '../src/index.js';
import {keyId,_resetRate} from '../src/profiles.js';
import {catalogChanged,callCatalog,ProfilePending} from '../src/hot-reads.js';
import {readFlights,readOwner} from '../src/read-flight.js';
import {_primeSettings} from '../src/index.js';
import {saveProfiles,loadProfilesForCall} from '../src/profiles.js';
import {wrapState} from '../src/auth-guard.js';

const budget=JSON.parse(readFileSync(new URL('./bulk-budget.json',import.meta.url)));
const generation=gen=>({gen,run_id:gen,at:Date.now(),url:`https://quiet-marble-${gen}.trycloudflare.com`});

async function fixture(t,scenario) {
  _resetMemory();
  _resetRate();
  const db=new Map(),storage=new Map(),waits=[],events=[],forwarded=[],answers=[];
  const counts=Object.fromEntries(budget.columns.map(k=>[k,0]));
  const lock=new WakeLock({storage:{
    get:k=>storage.get(k),delete:k=>storage.delete(k),
    put:(k,v)=>storage.set(k,v)
  }});
  const runner=generation('otter');
  const save=(k,v)=>db.set(k,JSON.stringify(v));
  let now=Date.now(),measuring=false,failed=false,release;
  const barrier=new Promise(resolve=>{release=resolve;});
  t.mock.method(Date,'now',()=>now);
  const env={
    MCP_KEY:'bulk-budget-fixture-client',RUNNER_KEY:'bulk-budget-fixture-runner',
    GH_REPO:'fixture/source',MCP_GH_PAT:'fixture',RUNNER_STUCK_MIN:'off',
    TOOL_LISTING:'full',AUDIT:'off',WAKE_WAIT_MS:'3000',WAKE_POLL_MS:'40',
    STATE:{
      async get(k,o){
        counts.get++;
        if (measuring && scenario==='cold' && k==='runner') {
          // A real clock for the bounded wait. Registration on the second poll.
          if (counts.get===2) save(k,runner);
        }
        const v=db.get(k)??null;
        return (o?.type||o)==='json'?JSON.parse(v):v;
      },
      async put(k,v){counts.put++;db.set(k,v);},
      async delete(k){counts.delete++;db.delete(k);},
      async list(){counts.list++;return {keys:[],list_complete:true};}
    },
    AUTH_GUARD:{idFromName:k=>k,get:()=>({fetch:async(_,init)=>{
      counts.do++;
      if(JSON.parse(init.body).op==='profile_retire')return Response.json({ok:true,writer:'fixture'});
      return Response.json({has:false,value:null});
    }})},
    WAKE_LOCK:{idFromName:k=>k,get:()=>({fetch:(url,init)=>{
      counts.do++;return lock.fetch(new Request(url,init));
    }})}
  };
  const id=await keyId(env.MCP_KEY);
  const profile={tier:'full',enabled:true,deny_tools:['delete_branch']};
  const policy={seeded:true,version:1,connections:{[id]:profile},updated_at:new Date(now).toISOString()};
  const firstKey=env.MCP_KEY, secondKey='bulk-budget-fixture-second';
  if(scenario==='fair') {
    env.MCP_KEY+=','+secondKey;
    policy.connections[await keyId(secondKey)]={...profile};
  }
  let serve;
  save('profiles',policy);
  save('tools',{hash:'a',tools:[{name:'get_me'}]});
  if(scenario!=='cold'){save('runner',runner);storage.set('reg',runner);}
  const stringify=JSON.stringify;
  t.mock.method(JSON,'stringify',function(value,...args){
    if (value?.result?.tools || Array.isArray(value?.tools)) counts.serialize++;
    return stringify(value,...args);
  });
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    counts.fetch++;
    const u=new URL(url);
    if(u.pathname.endsWith('/dispatches')){counts.dispatch++;return new Response(null,{status:204});}
    if(u.pathname==='/status'){counts.status++;return new Response(null,{status:502});}
    if(u.pathname==='/audit'){
      counts.audit++;
      if(failed)return new Response(null,{status:503});
      events.push(...JSON.parse(init.body).events);
      return Response.json({ok:true});
    }
    if(u.pathname!=='/mcp') throw Error('unexpected outbound path');
    const msg=JSON.parse(init.body);
    const header=new Headers(init.headers).get('x-audit');
    if(header)events.push(...JSON.parse(Buffer.from(header,'base64url')));
    if (serve) return serve(init);
    forwarded.push([msg.id,u.host]);
    if(measuring && ['death','handover'].includes(scenario) && u.host===new URL(runner.url).host){
      if(forwarded.length===50){
        if(scenario==='handover'){
          const next=generation('panda');
          storage.set('reg',next);save('runner',next);
        }
        release();
      }
      await barrier;
      return new Response(null,{status:502});
    }
    return Response.json({jsonrpc:'2.0',id:msg.id,result:{content:[]}});
  });
  async function rpc(n,name='get_me',args={},key=firstKey){
    const list=name==='list';
    const req=new Request('https://fixture.workers.dev/mcp',{method:'POST',
      headers:{authorization:'Bearer '+key,'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:n,method:list?'tools/list':'tools/call',params:list?{}:{name,arguments:args}})});
    const start=performance.now();
    const res=await worker.fetch(req,env,{waitUntil:p=>waits.push(p)});
    counts.maxHandlerMs=Math.max(counts.maxHandlerMs||0,performance.now()-start);
    const out=await res.json();
    assert.equal(res.status,200);
    assert.equal(out.id,n);
    assert.ok(out.result && !out.error);
    const text=out.result.content?.[0]?.text || '';
    if (/^(QUEUE_FULL|QUEUE_TIMEOUT|RUNNER_BUSY|RUNNER_STARTING|RATE_LIMITED|TIMEOUT)\b/.test(text)) {
      assert.equal(out.result.isError,true);
      const seconds=JSON.parse(text.split('\n').at(-1)).retry_after_s;
      assert.ok(Number.isInteger(seconds) && seconds>=1 && seconds<=120);
      assert.equal(res.headers.get('retry-after'),String(seconds));
    }
    answers.push(n);
    return out.result;
  }
  if(scenario==='cold'){
    await rpc(-1,'list');await _getRunner(env);
    Date.now.mock.restore();
  }else await rpc(-1);
  await Promise.all(waits.splice(0));
  measuring=true;
  forwarded.length=answers.length=0;
  for(const key of Object.keys(counts))counts[key]=0;
  return {counts,rpc,env,db,storage,profile,events,forwarded,answers,
    secondKey, route:fn=>{serve=fn;},
    advance:ms=>{now+=ms;save('profiles',policy);},
    failAudit:on=>{failed=on;},drain:()=>Promise.all(waits.splice(0))};
}

const table={};
function barrier() {
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  return {wait,release};
}
const owned=env=>({...env,[readOwner]:{ctx:{waitUntil(){}}}});

for(const failure of ['throws','times out']) test(`bulk: last known settings survive when settings KV ${failure}`,async t=>{
  const f=await fixture(t,'settings-fallback');
  f.env.PROFILES='off';
  f.db.set('settings',JSON.stringify({values:{PROFILES:'on',TOOL_LISTING:'prefix'}}));
  _resetMemory();
  const denied=async id=>assert.match((await f.rpc(id,'delete_branch',{owner:'o',repo:'r',branch:'b'})).content[0].text,/PERMISSION_DENIED/);
  await denied(1);
  f.advance(30000);
  const get=f.env.STATE.get, timeout=globalThis.setTimeout;
  let attempts=0;
  f.env.STATE.get=async(k,o)=>{
    if(k!=='settings')return get(k,o);
    attempts++;
    if(failure==='throws')throw Error('daily read limit');
    return new Promise(()=>{});
  };
  if(failure==='times out')t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>timeout(fn,ms===30000?1:ms,...args));
  await denied(2);
  await denied(3);
  assert.equal(attempts,2);
  assert.equal(f.forwarded.length,0);
});

test('bulk: silent leader retained immediately, replaced after 2 seconds without abort',async t=>{
  let now=10000, calls=0;
  t.mock.method(Date,'now',()=>now);
  const held=barrier(), jobs=[];
  const env={AUTH_GUARD:{},STATE:{async get(){
    if(++calls===1){await held.wait;return {hash:'late',tools:[]};}
    return {hash:'fresh',tools:[]};
  }},[readOwner]:{ctx:{waitUntil:p=>jobs.push(p)}}};
  const leader=callCatalog(env);
  try {
    assert.equal(jobs.length,1);
    now+=2000;
    assert.equal((await callCatalog(owned(env))).hash,'fresh');
    assert.equal(calls,2);
  } finally { held.release(); }
  await Promise.all(jobs);
  assert.equal((await leader).hash,'late');
  assert.equal((await callCatalog(env)).hash,'fresh');
});

test('bulk: 3 s KV with arrivals every 1 s for 10 s answers all callers in one read time',async t=>{
  let now=0;
  t.mock.method(Date,'now',()=>now);
  const pending=[], answers=[], calls=[];
  // No hash: keep missing the memo so traffic overlaps for the full ten seconds.
  const env=owned({AUTH_GUARD:{},STATE:{get(key){
    assert.equal(key,'tools');
    const gate=barrier();
    pending.push({start:now,gate});
    return gate.wait;
  }}});
  for(let tick=0;tick<=12;tick++){
    now=tick*1000;
    for(const {start,gate} of pending)
      if(now===start+3000)gate.release({tools:[],start});
    if(tick<10){
      const arrived=now;
      calls.push(callCatalog(env).then(result=>{
        answers[tick]={wait:now-arrived,start:result.start};
      }));
    }
    await new Promise(resolve=>setImmediate(resolve));
  }
  await Promise.all(calls);
  assert.deepEqual(pending.map(x=>x.start),[0,2000,4000,6000,8000]);
  assert.deepEqual(answers,Array.from({length:10},(_,i)=>({
    wait:i%2?2000:3000,start:Math.floor(i/2)*2000
  })));
});

test('bulk: late profile results cannot bypass a newer revision floor',async t=>{
  const f=await fixture(t,'floor'), held=barrier(), captured=barrier();
  const env=wrapState(owned(f.env)), id=await keyId(f.env.MCP_KEY);
  const get=f.env.STATE.get;
  f.advance(5000);
  f.env.STATE.get=async(k,o)=>{
    const snapshot=await get(k,o);
    if(k==='profiles' && f.counts.get===1){captured.release();await held.wait;}
    return snapshot;
  };
  const read=()=>loadProfilesForCall(env,id);
  const first=read();
  await captured.wait;
  f.advance(2000);
  const doc=JSON.parse(f.db.get('profiles'));
  doc.updated_at=new Date(Date.now()).toISOString();
  doc.connections[id].enabled=false;
  f.db.set('profiles',JSON.stringify(doc));
  try { assert.equal((await read()).connections[id].enabled,false); }
  finally { held.release(); }
  await assert.rejects(first,ProfilePending);
  assert.equal((await read()).connections[id].enabled,false);
  assert.equal(f.counts.get,2);
});

test('bulk: normal profile KV starts before guard resolves and reads once',async t=>{
  const f=await fixture(t,'parallel'), gate=barrier();
  f.advance(5000);
  f.env.AUTH_GUARD.get=()=>({fetch:async()=>{await gate.wait;return Response.json({has:false});}});
  const id=await keyId(f.env.MCP_KEY), env=wrapState(owned(f.env));
  const calls=Array.from({length:10},()=>loadProfilesForCall(env,id));
  try { assert.equal(f.counts.get,1); } finally { gate.release(); }
  await Promise.all(calls);
  assert.equal(f.counts.get,1);
});

test('bulk: 100 cold requests share one get per hot key and one check per guard',async t=>{
  const f=await fixture(t,'single-flight');
  _resetMemory();
  const keys=[], get=f.env.STATE.get;
  f.env.STATE.get=async(k,o)=>{
    keys.push(k);
    await new Promise(resolve=>setImmediate(resolve));
    return get(k,o);
  };
  const results=await Promise.all(Array.from({length:100},(_,i)=>f.rpc(i,i%2?'list':'get_me')));
  for(const [i,r] of results.entries()) {
    assert.ok(!r.isError);
    if(i%2)assert.ok(r.tools.some(x=>x.name==='get_me'));
  }
  await f.drain();
  assert.deepEqual(keys.sort(),['profiles','runner','settings','tools']);
  assert.equal(f.counts.do,2);
  assert.equal(f.counts.put,0);
  assert.equal(f.forwarded.length,50);
});

test('bulk: a real profile save fences a pending burst and all later calls',async t=>{
  const f=await fixture(t,'save'), held=barrier(), entered=barrier();
  const env=wrapState(owned(f.env)), id=await keyId(f.env.MCP_KEY);
  const get=f.env.STATE.get;
  f.advance(5000);
  f.env.STATE.get=async(k,o)=>{
    const snapshot=await get(k,o);
    if(k==='profiles'){entered.release();await held.wait;}
    return snapshot;
  };
  const read=()=>loadProfilesForCall(env,id);
  const early=Array.from({length:50},read);
  await entered.wait;
  try {
    const doc=JSON.parse(f.db.get('profiles'));
    doc.connections[id].enabled=false;
    await saveProfiles(env,doc);
    const later=await Promise.all(Array.from({length:50},(_,i)=>f.rpc(i)));
    assert.ok(later.every(r=>r.isError));
    assert.equal(f.forwarded.length,0);
  } finally { held.release(); }
  for (const doc of await Promise.all(early)) assert.equal(doc.connections[id].enabled,false);
  assert.equal((await read()).connections[id].enabled,false);
  assert.equal(f.counts.get,1);
});

test('bulk: silent guard reads fresh KV for the burst, refuses rollback and retries',async t=>{
  const f=await fixture(t,'silent'), env=wrapState(owned(f.env)), id=await keyId(f.env.MCP_KEY);
  const deadline=new AbortController();
  const timer=t.mock.method(AbortSignal,'timeout',()=>deadline.signal);
  const guard=f.env.AUTH_GUARD.get;
  let probes=0;
  f.env.AUTH_GUARD.get=()=>({fetch:()=>{probes++;return new Promise(()=>{});}});
  const old=f.db.get('profiles');
  f.advance(5000);
  const read=()=>loadProfilesForCall(env,id);
  const pending=Array.from({length:100},read);
  assert.equal(probes,1);
  assert.deepEqual(timer.mock.calls[0].arguments,[1500]);
  const next=JSON.parse(old);
  next.updated_at=new Date(Date.now()).toISOString();
  next.connections[id].enabled=false;
  f.db.set('profiles',JSON.stringify(next));
  deadline.abort();
  for(const doc of await Promise.all(pending))assert.equal(doc.connections[id].enabled,false);
  assert.equal(f.counts.get,2); // speculative get plus one post-seal get
  timer.mock.restore();
  f.env.AUTH_GUARD.get=guard;
  f.db.set('profiles',old);
  await assert.rejects(read(),ProfilePending);
  assert.equal(f.counts.get,3);
});

test('bulk: catalog and settings saves win against earlier completions',async t=>{
  const f=await fixture(t,'invalidate'), held=barrier(), entered=barrier();
  const get=f.env.STATE.get;
  _resetMemory();
  f.env.STATE.get=async(k,o)=>{
    const value=await get(k,o);
    if(k==='settings'||k==='tools'){if(k==='settings')entered.release();await held.wait;}
    return value;
  };
  const catalog=callCatalog(f.env), listing=f.rpc(1,'list');
  await entered.wait;
  catalogChanged(f.env,{hash:'replacement',tools:[{name:'get_commit'}]});
  _primeSettings({values:{TOOL_LISTING:'prefix'}},f.env.STATE);
  held.release();
  assert.equal((await catalog).hash,'replacement');
  assert.ok((await listing).tools.some(x=>x.name==='github' && x.description.includes('get_commit')));
  assert.equal(f.counts.get,3);
});

test('bulk: shared errors clear and an older flight cannot clear a newer generation',async()=>{
  const env=owned({STATE:{},AUTH_GUARD:{get(){throw Error('offline');}}});
  const held=barrier(), started=barrier(), next=barrier();
  let calls=0;
  const read=()=>callCatalog(env);
  env.STATE.get=async()=>{
    calls++;
    if(calls===1){started.release();await held.wait;return {hash:'old',tools:[]};}
    if(calls===2){await next.wait;throw Error('read failed');}
    return {hash:'new',tools:[]};
  };
  const old=read();
  await started.wait;
  catalogChanged(env,null);
  const peers=Array.from({length:10},read);
  held.release();
  await new Promise(resolve=>setImmediate(resolve));
  peers.push(read());
  assert.equal(calls,2);
  next.release();
  const errors=await Promise.allSettled([old,...peers]);
  assert.ok(errors.every(x=>x.status==='rejected'&&x.reason===errors[0].reason));
  assert.equal((await read()).hash,'new');
  assert.equal(calls,3);
});

test('bulk: leader abort retains one bounded read for other callers',async()=>{
  const held=barrier(), controller=new AbortController(), retained=[];
  let calls=0;
  const env={STATE:{async get(){calls++;await held.wait;return {hash:'one',tools:[]};}},AUTH_GUARD:{}};
  const leader=callCatalog({...env,[readOwner]:{signal:controller.signal,ctx:{waitUntil:p=>retained.push(p)}}});
  const peer=callCatalog(owned(env));
  controller.abort();
  held.release();
  assert.equal((await peer).hash,'one');
  await Promise.all([leader,...retained]);
  assert.equal(retained.length,1);
  assert.equal(calls,1);
});

test('bulk: hung read times out, next call retries and late completion cannot publish',async()=>{
  const reads=readFlights(),env=owned({STATE:{}}),held=barrier(),published=[];
  const run=load=>reads.read(env,20,load,x=>published.push(x),()=>assert.fail());
  await assert.rejects(run(()=>held.wait),/timed out/);
  await run(async()=>'fresh');
  held.release('late');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(published,['fresh']);
});
for(const scenario of Object.keys(budget.limits)){
  test('bulk: '+scenario,{timeout:20000},async t=>{
    const f=await fixture(t,scenario);
    const {counts,rpc,env,answers,events,forwarded}=f;
    const start=performance.now();
    const burst=(n,fn)=>Promise.all(Array.from({length:n},(_,i)=>fn(i)));
    let expected=50,first=0;
    if(scenario==='refusals'){
      env.AUDIT='on';
      const refused=await burst(100,i=>rpc(i,'delete_branch',{owner:'o',repo:'r',branch:'b'+i}));
      assert.ok(refused.every(r=>r.isError));
      await f.drain();
      assert.ok(!(await rpc(100)).isError);
      assert.equal(events.length,101);
      assert.deepEqual(new Set(events.filter(e=>e.decision==='deny').map(e=>e.branch)),
        new Set(Array.from({length:100},(_,i)=>'b'+i)));
      expected=101;first=100;
    }else if(scenario==='lists'){
      expected=first=20;
      let previous;
      for(let i=0;i<20;i++){
        const r=await rpc(i,'list');
        assert.ok(r.tools.some(t=>t.name==='get_me'));
        if(previous)assert.deepEqual(r,previous);
        previous=r;
      }
      assert.ok(counts.serialize>0,'serialization spy did not observe a list');
    }else if(scenario==='big'){
      expected=1;
      assert.ok(!(await rpc(0,'get_me',{padding:'x'.repeat(1024*1024)})).isError);
    }else{
      if(scenario==='stale')f.advance(16000);
      const dying=['death','handover'].includes(scenario);
      const results=await burst(50,i=>dying && i%2 ?
        rpc(i,'create_or_update_file',{owner:'o',repo:'r',path:'docs/x',message:'test',content:'x',idempotency_key:'bulk-'+i}):rpc(i));
      for(const [i,r] of results.entries()){
        if(dying)assert.match(r.content[0].text,i%2?/OUTCOME_UNKNOWN/:/RUNNER_STARTING/);
        else assert.ok(!r.isError);
      }
      if(['cold','death'].includes(scenario))assert.equal(counts.dispatch,1);
      if(scenario==='handover'){
        assert.equal(f.storage.get('reg').gen,'panda');
        assert.equal(JSON.parse(f.db.get('runner')).gen,'panda');
        assert.equal((await _getRunner(env)).gen,'panda');
      }
    }
    await f.drain();
    counts.wallMs=performance.now()-start;
    table[scenario]=counts;
    const ids=Array.from({length:expected},(_,i)=>i);
    assert.deepEqual(answers.sort((a,b)=>a-b),ids);
    assert.deepEqual(forwarded.map(([id])=>id).sort((a,b)=>a-b),ids.slice(first));
    for(const [i,key] of budget.columns.entries())
      assert.ok(counts[key]<=budget.limits[scenario][i],`${scenario}: ${key} ${counts[key]} > ${budget.limits[scenario][i]}`);
    for(const k of ['wallMs','maxHandlerMs'])assert.ok(counts[k]<=budget[k],k);
  });
}
test.after(()=>console.table(table));

test('cold: an expired waiter returns STARTING without forwarding or extending a peer deadline',async t=>{
  const f=await fixture(t,'cold');
  f.env.WAKE_WAIT_MS='15';
  f.env.WAKE_POLL_MS='100';
  const result=await f.rpc(1);
  assert.match(result.content[0].text,/RUNNER_STARTING/);
  assert.equal(f.forwarded.length,0);
  assert.equal(f.counts.get,0);
  f.env.WAKE_WAIT_MS='3000';
  assert.ok(!(await f.rpc(2)).isError);
  assert.deepEqual(f.forwarded.map(([id])=>id),[2]);
  assert.equal(f.counts.dispatch,1);
});

test('list: catalog replacement, expiry inside bucket and disabled profile',async t=>{
  const f=await fixture(t,'list-change');
  f.profile.expires_at=new Date(Date.now()+5100).toISOString();
  f.advance(5000);
  assert.ok((await f.rpc(1,'list')).tools.length);
  catalogChanged(f.env,{hash:'b',tools:[{name:'list_files'}]});
  assert.ok((await f.rpc(2,'list')).tools.some(x=>x.name==='list_files'));
  f.advance(100);
  assert.deepEqual((await f.rpc(3,'list')).tools,[]);
  delete f.profile.expires_at;
  f.profile.enabled=false;
  f.advance(5000);
  assert.deepEqual((await f.rpc(4,'list')).tools,[]);
});

test('wake: ten grants preserve fresh health evidence with one KV write each',async t=>{
  const f=await fixture(t,'wake');
  f.db.delete('runner');f.storage.clear();
  for(let i=0;i<10;i++){
    f.advance(181000);
    assert.equal(await wake(f.env),'started');
    const health=await healthDetail(f.env);
    assert.equal(health.runner,'starting');
    assert.equal(health.last_wake.result,'started');
    assert.equal(Date.parse(health.last_wake.at),Date.now());
  }
  assert.equal(f.counts.put,10);
});

test('audit: rejected batches survive header count and byte limits',async t=>{
  const f=await fixture(t,'overflow');
  f.env.AUDIT='on';f.failAudit(true);
  await Promise.all(Array.from({length:65},(_,i)=>f.rpc(i,'delete_branch',{owner:'o',repo:'r',branch:'x'+i,path:'界'.repeat(200)})));
  await f.drain();
  assert.equal(_auditQueue().length,65);
  f.failAudit(false);
  for(let i=0;i<65 && _auditQueue().length;i++)await f.rpc(100+i);
  await f.drain();
  assert.equal(_auditQueue().length,0);
  const denied=f.events.filter(e=>e.decision==='deny');
  assert.equal(denied.length,65);
  assert.equal(new Set(denied.map(e=>e.branch)).size,65);
});

import {incident,listSlot,waitShared} from '../src/burst.js';

test('incident: a cancelled leader releases peers before its probe settles',{timeout:3000},async()=>{
  const env={STATE:{}}, runner={gen:'held'}, controller=new AbortController();
  let finish, recoveries=0;
  const gate=new Promise(resolve=>{finish=resolve;});
  const recover=async()=>{ recoveries++; return 'started'; };
  const leader=incident(env,'a',runner,1,()=>gate,recover,controller.signal);
  const followers=Array.from({length:10},()=>incident(env,'a',runner,2,async()=>false,recover));
  controller.abort();
  try {
    assert.deepEqual(await Promise.all(followers),Array(10).fill('started'));
  } finally { finish(false); }
  await assert.rejects(leader,{name:'AbortError'});
  assert.equal(recoveries,1);
});

test('wake: concurrent peers retain independent deadlines during a held lookup',{timeout:5000},async()=>{
  const shared={STATE:{},WAKE_POLL_MS:100};
  let current=null,reads=0,finish;
  const gate=new Promise(resolve=>{finish=resolve;});
  const order=[];
  const wait=(ms,name)=>waitShared({...shared,WAKE_WAIT_MS:ms},'a',()=>current,async()=>{
    reads++;
    await gate;
    return current={gen:'ready'};
  }).then(r=>{order.push(name);return r;});
  const long=wait(3000,'long'), short=wait(25,'short');
  assert.equal(await short,null);
  assert.deepEqual(order,['short']);
  finish();
  assert.deepEqual(await long,{gen:'ready'});
  assert.equal(reads,1);
  assert.deepEqual(order,['short','long']);
});

test('list LRU: alternating callers hit, ninth evicts least recent and catalog identity fences',()=>{
  const env={STATE:{}}, catalog={hash:'h'};
  const slot=id=>listSlot(env,catalog,[id,1]);
  const a=slot('a'), b=slot('b');
  for(let i=0;i<10;i++) { assert.equal(slot('a'),a);assert.equal(slot('b'),b); }
  for(let i=0;i<6;i++)slot(i);
  assert.equal(slot('a'),a);
  slot(6);
  assert.notEqual(slot('b'),b);
  assert.equal(slot('a'),a);
  assert.notEqual(listSlot(env,{...catalog},['a',1]),a);
});

test('audit: timer drains a returned batch then its short tail without more traffic',async t=>{
  const f=await fixture(t,'tail');
  f.env.AUDIT='on';
  const denied=await f.rpc(1,'delete_branch',{owner:'o',repo:'r',branch:'tail'});
  assert.ok(denied.isError);
  // Model a failed concurrent POST returning its 20 claimed entries while
  // the single refusal owns the tail timer. No subsequent call triggers it.
  const queue=_auditQueue();
  assert.equal(queue.length,1);
  queue.unshift(...Array.from({length:20},(_,i)=>({...queue[0],branch:'back-'+i})));
  await f.drain();
  assert.equal(f.counts.audit,2);
  assert.equal(f.events.length,21);
  assert.equal(new Set(f.events.map(e=>e.branch)).size,21);
  assert.equal(f.events.at(-1).branch,'tail');
  assert.equal(queue.length,0);
});

import {wakeRetry} from '../src/retry.js';
test('wake hint: marked countdown, recent observation, expired and absent samples',()=>{
  const sample={at:100000,ms:12345};
  assert.equal(wakeRetry(100000,sample,120000),40);
  assert.equal(wakeRetry(0,sample,120000),13);
  assert.equal(wakeRetry(0,sample,3700000),30);
  assert.equal(wakeRetry(0,undefined,120000),30);
});

import {statusView} from '../src/admin-status.js';
import {makeQueue, queueConfig, withQueue} from '../../runner/queue.mjs';

test('bulk: A=200 then B=5; B p95 within two service rounds, no extra KV/DO', {timeout:15000}, async t=>{
  const f=await fixture(t,'fair');
  const q=makeQueue(queueConfig({QUEUE:'on',QUEUE_CONCURRENCY:'5'}));
  const gates=[], starts=[], waits=[];
  let round=0, draining=false;
  const handle=withQueue(async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    const {id}=JSON.parse(body);
    starts.push(id);
    if(id>=200) waits.push(round);
    if(!draining) await new Promise(resolve=>gates.push(resolve));
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({jsonrpc:'2.0',id,result:{content:[]}}));
  },q);
  f.route(async init=>{
    let status,headers,response;
    await handle({method:'POST',url:'/mcp',headers:Object.fromEntries(new Headers(init.headers)),
      async *[Symbol.asyncIterator](){yield Buffer.from(init.body);}}, {
      writeHead(s,h){status=s;headers=h;},end(body){response=new Response(body,{status,headers});}
    });
    return response;
  });
  const until=async predicate=>{
    const end=performance.now()+4000;
    while(!predicate()) {
      assert.ok(performance.now()<end,JSON.stringify(q.stats()));
      await new Promise(resolve=>setImmediate(resolve));
    }
  };
  const a=Array.from({length:200},(_,i)=>f.rpc(i));
  let b=[];
  try {
    await until(()=>q.stats().refused_full===145 && gates.length===5);
    assert.equal(q.stats().waiting,50);
    b=Array.from({length:5},(_,i)=>f.rpc(200+i,'get_me',{},f.secondKey));
    await until(()=>q.stats().waiting===55);
    for(round=1;round<=2;round++) {
      gates.splice(0).forEach(release=>release());
      await until(()=>gates.length===5);
    }
    assert.equal(waits.length,5);
    assert.ok(waits[Math.ceil(waits.length*0.95)-1]<=2);
    assert.deepEqual(starts.slice(5,15).map(id=>id>=200),[false,true,false,true,false,true,false,true,false,true]);
  } finally {
    draining=true;
    gates.splice(0).forEach(release=>release());
  }
  const results=await Promise.all([...a,...b]);
  const refused=results.filter(r=>r.isError);
  assert.equal(refused.length,145);
  for(const r of refused) assert.match(r.content[0].text,/^QUEUE_FULL/);
  assert.equal(new Set(starts).size,60);
  assert.equal(q.stats().finished,60);
  assert.equal(q.stats().waiting,0);
  await f.drain();
  for(const key of ['get','put','delete','list','do'])
    assert.equal(f.counts[key],budget.limits.warm[budget.columns.indexOf(key)],key);
});

test('bulk: tunnel 429 keeps MCP 200 and caps upstream retry at 120 seconds',async t=>{
  const f=await fixture(t,'busy');
  f.route(()=>new Response(null,{status:429,headers:{'retry-after':'121'}}));
  const r=await f.rpc(1);
  assert.match(r.content[0].text,/^RUNNER_BUSY/);
  assert.equal(JSON.parse(r.content[0].text.split('\n').at(-1)).retry_after_s,120);
});

test('bulk: held forward counts once in detailed health and audit, then releases',async t=>{
  const f=await fixture(t,'gauge');
  f.env.AUDIT='on';
  let release,entered;
  const hold=new Promise(r=>{release=r;}), ready=new Promise(r=>{entered=r;});
  f.route(async()=>{entered();await hold;return Response.json({jsonrpc:'2.0',id:1,result:{content:[]}});});
  const call=f.rpc(1);
  await ready;
  try {
    const health=await healthDetail(f.env);
    assert.equal(health.in_flight,1);
    const view=statusView({health,live:{in_flight:3}});
    assert.equal(view.worker_in_flight,1);
    assert.equal(view.in_flight,3);
    assert.equal(f.events.at(-1).in_flight,1);
  } finally {release();}
  await call;
  assert.equal((await healthDetail(f.env)).in_flight,0);
});
