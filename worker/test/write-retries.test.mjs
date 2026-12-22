import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{WakeLock,_resetMemory} from '../src/index.js';
import {keyId} from '../src/profiles.js';
import * as idem from '../../runner/idempotency.mjs';
import {makeQueue,queueConfig,withQueue} from '../../runner/queue.mjs';

async function fixture(t,maxPending=200) {
  _resetMemory();
  const counts={executions:0,do:0,get:0,put:0}, waits=[], rows=new Map();
  let generation=1, serve, object, lose=false, refuse=false, alarm=null, hold;
  const storage={
    async get(k){return Array.isArray(k)?new Map(k.filter(x=>rows.has(x)).map(x=>[x,rows.get(x)])):rows.get(k);},
    async put(k,v){if(typeof k==='string')rows.set(k,v);else for(const [a,b] of Object.entries(k))rows.set(a,b);},
    async delete(k){for(const key of [k].flat())rows.delete(key);},
    async list({prefix,startAfter='',limit}){return new Map([...rows].filter(([k])=>k.startsWith(prefix)&&k>startAfter).sort().slice(0,limit));},
    async setAlarm(at){alarm=at;},async getAlarm(){return alarm;}
  };
  let tail=Promise.resolve();
  storage.transaction=fn=>{
    const result=tail.then(()=>fn(storage));
    tail=result.catch(()=>{});
    return result;
  };
  const env={MCP_KEY:'bulk-idem-fixture-key',RUNNER_KEY:'runner-fixture-secret',PROFILES:'off',AUDIT:'off',
    GH_REPO:'o/r',MCP_GH_PAT:'fixture',STATE:{
      async get(k){counts.get++;return k==='runner'?{gen:String(generation),run_id:String(generation),at:Date.now(),url:`https://runner-${generation}.trycloudflare.com`}:null;},
      async put(){counts.put++;},async delete(){counts.put++;}
    },
    WRITE_RECEIPTS:{idFromName:k=>k,get:()=>({fetch:(url,init)=>{
      counts.do++;return object.fetch(new Request(url,init));
    }})}
  };
  function restart(handover=false) {
    _resetMemory();
    object=new WakeLock({storage});
    if(serve&&!handover)return;
    if(handover){generation++;hold=null;}
    const queue=makeQueue(queueConfig({QUEUE:'on',QUEUE_CONCURRENCY:'2',QUEUE_MAX_PENDING:String(maxPending)}));
    serve=idem.withIdempotency(withQueue(async(req,res)=>{
      let raw='';for await(const chunk of req)raw+=chunk;
      const {id}=JSON.parse(raw);
      counts.executions++;
      if(hold)await hold;
      await new Promise(resolve=>setImmediate(resolve));
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({jsonrpc:'2.0',id,result:{content:[{type:'text',text:'private result'}]}}));
    },queue),idem.makeIdempotencyStore());
  }
  restart();
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const path=new URL(url).pathname;
    if(path==='/status')return Response.json({ok:true});
    const req={method:'POST',url:path,headers:Object.fromEntries(new Headers(init.headers)),
      async *[Symbol.asyncIterator](){yield Buffer.from(init.body);}};
    if(refuse){refuse=false;return new Response(null,{status:429});}
    idem.replayRoute?.(req); // absent when measuring the main baseline
    let response;
    await serve(req,{writeHead(status,headers){this.init={status,headers};},end(body){response=new Response(body,this.init);}});
    if(lose){lose=false;throw new DOMException('fixture lost response','TimeoutError');}
    return response;
  });
  async function call(id,args={},name='create_issue',key=env.MCP_KEY) {
    const request=new Request('https://fixture.workers.dev/mcp',{method:'POST',
      headers:{authorization:'Bearer '+key,'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:{owner:'o',repo:'r',title:'private input',...args}}})});
    const res=await worker.fetch(request,env,{waitUntil:p=>waits.push(p)});
    const m=await res.json();
    assert.equal(m.id,id,JSON.stringify(m));
    return {result:m.result,delay:res.headers.get('retry-after')};
  }
  return {call,restart,counts,env,rows,drain:()=>Promise.all(waits),evict:()=>{serve=null;restart();},
    pause:()=>{let release;hold=new Promise(r=>release=r);return release;},
    lose:()=>{lose=true;},refuse:()=>{refuse=true;},sweep:()=>object.alarm()};
}

for(const handover of [false,true])for(const keyed of [false,true]){
  test(`bulk retries: ${handover?'runner handover':'isolate restart'} / ${keyed?'explicit key':'request ID'}`,async t=>{
    const f=await fixture(t), n=50;
    const burst=retry=>Promise.all(Array.from({length:n},(_,i)=>f.call(i+(retry&&keyed?n:0),
      keyed?{idempotency_key:'private-key-'+i}:{})));
    const first=await burst(false);await f.drain();
    const before={...f.counts};
    assert.equal(before.executions,n,JSON.stringify(first[0]));
    f.restart(handover);
    const repeats=await burst(true);await f.drain();
    const duplicates=f.counts.executions-n;
    t.diagnostic(JSON.stringify({before,total:f.counts,duplicates}));
    assert.equal(duplicates,0);
    assert.equal(before.do,2*n);
    assert.equal(f.counts.do,3*n);
    assert.equal(f.counts.put,0);
    assert.doesNotMatch(JSON.stringify([...f.rows]),/private|fixture|create_issue/);
    for(const {result,delay} of repeats)assert.ok(result._meta?.idempotent_replay || (result.isError && Number(delay)>0));
  });
}

test('handover with 50 admitted calls still draining on the first runner',async t=>{
  const f=await fixture(t), release=f.pause();
  const burst=offset=>Promise.all(Array.from({length:50},(_,i)=>f.call(i+offset,{idempotency_key:'held-'+i})));
  const first=burst(0);
  try {
    for(let i=0;i<500 && (f.rows.size!==100 || !f.counts.executions);i++)await new Promise(r=>setImmediate(r));
    assert.equal(f.rows.size,100);
    assert.ok(f.counts.executions>0 && f.counts.executions<50);
    f.restart(true);
    const retries=await burst(50);
    for(const {result,delay} of retries) {
      assert.match(result.content[0].text,/^IDEMPOTENCY_IN_PROGRESS/);
      assert.equal(delay,'5');
    }
  } finally {release();}
  await first;
  assert.equal(f.counts.executions,50);
  assert.equal(f.counts.do,150);
});

test('lost reply then handover: no second execution and a matching retry hint',async t=>{
  const f=await fixture(t);
  f.lose();
  assert.match((await f.call(1)).result.content[0].text,/^OUTCOME_UNKNOWN/);
  f.restart(true);
  const {result,delay}=await f.call(1);
  assert.match(result.content[0].text,/^IDEMPOTENCY_IN_PROGRESS/);
  assert.equal(String(JSON.parse(result.content[0].text.split('\n').at(-1)).retry_after_s),delay);
  assert.equal(f.counts.executions,1);
});

test('a same-generation runner with an empty reply cache cannot execute a replay',async t=>{
  const f=await fixture(t);
  const args={idempotency_key:'private',labels:['a','b']};
  await f.call(1,args);
  f.evict();
  for(const [id,a] of [[2,args],[1,{labels:args.labels}]]) {
    const {result}=await f.call(id,a);
    assert.match(result._meta.result_sha256,/^[a-f0-9]{64}$/);
    assert.equal(f.counts.executions,1);
  }
});

test('current profile is checked before a replay, even after restart',async t=>{
  const f=await fixture(t);
  await f.call(1);
  f.restart();
  const calls=f.counts.do, get=f.env.STATE.get;
  f.env.PROFILES='on';
  f.env.STATE.get=async(k,...args)=>k==='profiles'?{seeded:true,connections:{}}:get(k,...args);
  const denied=await f.call(1);
  assert.match(denied.result.content[0].text,/^PERMISSION_DENIED/);
  assert.equal(f.counts.do,calls);
  assert.equal(f.counts.executions,1);
});

test('runner queue refusals can retry the same ID after capacity returns',async t=>{
  const f=await fixture(t,0);
  const burst=await Promise.all(Array.from({length:20},(_,i)=>f.call(i)));
  const refused=burst.findIndex(x=>x.result.isError);
  assert.ok(refused>=0);
  assert.match(burst[refused].result.content[0].text,/^QUEUE_FULL/);
  const before=f.counts.executions;
  assert.ok(!(await f.call(refused)).result.isError);
  assert.equal(f.counts.executions,before+1);
});

test('concurrent retries, aliases, conflict and independent callers',async t=>{
  const f=await fixture(t),args={idempotency_key:'same'};
  const replies=await Promise.all(Array.from({length:50},(_,i)=>f.call(i,args)));
  assert.equal(f.counts.executions,1);
  assert.equal(replies.filter(x=>!x.result.isError&&!x.result._meta).length,1);
  const again=await f.call(51,args);
  assert.equal(again.result._meta.idempotent_replay,true);
  assert.equal(again.result.content[0].text,'private result');
  f.restart(true);
  assert.match((await f.call(52,{...args,title:'other'})).result.content[0].text,/^IDEMPOTENCY_CONFLICT/);
  assert.equal(f.counts.executions,1);
  f.env.MCP_KEY+=',bulk-idem-fixture-two';
  await f.call(1,args,'create_issue','bulk-idem-fixture-two');
  assert.equal(f.counts.executions,2);
});

test('no forwarding on receipt failure; reads and dry runs need no receipt',async t=>{
  const f=await fixture(t);
  f.env.WRITE_RECEIPTS.get=()=>{throw Error('offline');};
  assert.match((await f.call(1)).result.content[0].text,/^IDEMPOTENCY_UNAVAILABLE/);
  assert.equal(f.counts.executions,0);
  await f.call(2,{},'get_me');
  await f.call(3,{dry_run:true},'commit_files');
  assert.equal(f.counts.executions,2);
});

test('trusted pre-admission refusal releases claim; expiry and cleanup are bounded',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(t);
  f.refuse();
  assert.match((await f.call(1)).result.content[0].text,/^RUNNER_BUSY/);
  assert.equal(f.rows.size,0);
  await f.call(1);
  now+=899999;f.restart(true);
  await f.call(1);
  assert.equal(f.counts.executions,1);
  now++;
  await f.call(1);
  assert.equal(f.counts.executions,2);
  now+=900000;await f.sweep();
  assert.equal(f.rows.size,0);
});

test('PC offline releases; successful PC receipt prevents another dispatch',async t=>{
  const f=await fixture(t);
  f.env.PC_PROVIDER='on';
  f.env.PC_CONNECTIONS=JSON.stringify({home:{principal:await keyId(f.env.MCP_KEY),sha256:'a'.repeat(64)}});
  await f.call(1);
  assert.equal(f.rows.size,0);
  let calls=0;
  f.env.PC_HUB={idFromName:k=>k,get:()=>({fetch:async()=>{
    calls++;return Response.json({jsonrpc:'2.0',id:1,result:{content:[]}});
  }})};
  await f.call(1);f.restart();
  assert.ok((await f.call(1)).result._meta.idempotent_replay);
  assert.equal(calls,1);
});

test('late release cannot erase a newer claim; alarm pages remove expired rows',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(t);
  const {claimWrite}=await import('../src/write-receipts.js');
  const claim=id=>claimWrite(f.env,'fixture',id,{name:'create_issue',arguments:{}},'runner');
  const old=await claim(1);
  now+=900000;
  assert.equal((await claim(1)).kind,'run');
  await old.settle(null,true);
  assert.equal((await claim(1)).kind,'duplicate');
  await Promise.all(Array.from({length:128},(_,i)=>claim(i+2)));
  now+=900000;
  await f.sweep();assert.equal(f.rows.size,2);
  await f.sweep();assert.equal(f.rows.size,0);
});
