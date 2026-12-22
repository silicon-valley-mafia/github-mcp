import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{WakeLock,_resetMemory} from '../src/index.js';
import {keyId} from '../src/profiles.js';
import {claimWrite} from '../src/write-receipts.js';
const flagged=result=>({...result,_meta:{...result._meta,idempotent_replay:true}});
import * as idem from '../../runner/idempotency.mjs';
import {makeQueue,queueConfig,withQueue} from '../../runner/queue.mjs';

async function fixture(t,maxPending=200) {
  _resetMemory();
  const counts={executions:0,do:0,get:0,put:0}, waits=[], rows=new Map(), hooks={};
  let generation=1, serve, object, lose=false, refuse=false, alarm=null, hold, arrived, expected, failure;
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
    if(handover)generation++;
    const queue=makeQueue(queueConfig({QUEUE:'on',QUEUE_CONCURRENCY:'2',QUEUE_MAX_PENDING:String(maxPending)}));
    const store=idem.makeIdempotencyStore();
    const run=queue.run.bind(queue);
    queue.run=(...args)=>{
      const queued=run(...args);
      if(arrived && --expected===0)arrived(queue.stats());
      return queued;
    };
    serve=idem.withIdempotency(withQueue(async(req,res)=>{
      let raw='';for await(const chunk of req)raw+=chunk;
      const {id}=JSON.parse(raw);
      counts.executions++;
      if(hold)await hold;
      await new Promise(resolve=>setImmediate(resolve));
      res.writeHead(200,{'content-type':'application/json'});
      const out=failure || {result:{content:[{type:'text',text:'private result'}]}};
      failure=null;
      res.end(JSON.stringify({jsonrpc:'2.0',id,...out}));
    },queue),store);
    serve.stats=store.stats;
  }
  restart();
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const path=new URL(url).pathname;
    if(path==='/status')return Response.json({ok:true});
    hooks.forward?.();
    const req={method:'POST',url:path,headers:Object.fromEntries(new Headers(init.headers)),
      async *[Symbol.asyncIterator](){yield Buffer.from(init.body);}};
    if(refuse){refuse=false;return new Response(null,{status:429});}
    idem.replayRoute?.(req); // absent when measuring the main baseline
    let response;
    await serve(req,{writeHead(status,headers){this.init={status,headers};},end(body){response=new Response(body,this.init);}});
    if(lose){lose=false;throw new DOMException('fixture lost response','TimeoutError');}
    return response;
  });
  async function call(id,args={},name='create_issue',key=env.MCP_KEY,headers={}) {
    const request=new Request('https://fixture.workers.dev/mcp',{method:'POST',signal:hooks.signal,
      headers:{...headers,authorization:'Bearer '+key,'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:{owner:'o',repo:'r',title:'private input',...args}}})});
    const res=await worker.fetch(request,env,{waitUntil:p=>{waits.push(p);hooks.retained?.(p)}});
    const m=await res.json();
    assert.equal(m.id,id,JSON.stringify(m));
    return {result:m.result,error:m.error,delay:res.headers.get('retry-after')};
  }
  return {call,restart,counts,env,rows,hooks,drain:()=>Promise.all(waits),evict:()=>{serve=null;restart();},
    stats:()=>serve.stats(),fail:reply=>{failure=reply;},
    pause:n=>{
      expected=n;
      let release;
      hold=new Promise(r=>release=r);
      return {release,ready:new Promise(r=>arrived=r)};
    },
    lose:()=>{lose=true;},refuse:()=>{refuse=true;},sweep:()=>object.alarm()};
}

const keyedArgs={idempotency_key:'fixture-write'};
for(const size of [16384,16385])test(`handover size measured in UTF-8 bytes: ${size}`,async t=>{
  const f=await fixture(t);
  const result={content:[{type:'text',text:'雪'}],structuredContent:{n:7},_meta:{custom:'retained'}};
  result.content[0].text+='a'.repeat(size-Buffer.byteLength(JSON.stringify(result)));
  assert.equal(Buffer.byteLength(JSON.stringify(result)),size);
  f.fail({result});
  const first=await f.call(1,keyedArgs);
  const row=[...f.rows.values()][0];
  assert.equal(row.sealed?.byteLength,size===16384?size+28:undefined);
  if(row.sealed)assert.ok(!Buffer.from(row.sealed).includes(Buffer.from('a'.repeat(100))));
  f.restart(true);
  const replay=await f.call(2,keyedArgs);
  if(size===16384)assert.equal(JSON.stringify(replay.result),JSON.stringify(flagged(first.result)));
  else assert.match(replay.result._meta.result_sha256,/^[a-f0-9]{64}$/);
  assert.equal(f.counts.executions,1);
  assert.equal(f.counts.do,3);
  assert.equal(f.counts.put,0);
});

test('wrapper names, nested credential arguments and opaque dispatch stay digest-only',async t=>{
  const f=await fixture(t);
  for(const [i,[name,args]] of [
    ['github',{tool:'create_token'}],['github_call',{name:'get_secret'}],
    ['github_tools',{tool:'full_app'}],['github',{api:{}}],
    ['github',{tool:'github_call',arguments:{name:'example',arguments:{show_tokens:true}}}],
    ['tools/call',{name:'github_api'}]
  ].entries()){
    const call={name,arguments:{...args,idempotency_key:'wrapped-'+i}};
    const entry=await claimWrite(f.env,'fixture',call,'one');
    await entry.settle({content:[{type:'text',text:'opaque'}]});
    assert.ok([...f.rows.values()].every(row=>row.result && !row.sealed));
    assert.equal((await claimWrite(f.env,'fixture',call,'two')).replay,undefined);
  }
});

test('sensitive replies retain only the digest, including explicit credential output',async t=>{
  const f=await fixture(t);
  for(const [i,text] of [f.env.RUNNER_KEY,f.env.MCP_KEY,'Bearer synthetic','ghp_'+'a'.repeat(36),
    '{"access_token":"sensitive"}','private input'].entries()){
    const args={idempotency_key:`sensitive-${i}`,...(i===5?{show_tokens:true}:{})};
    f.fail({result:{content:[{type:'text',text}]}});
    await f.call(1,args);
    assert.ok([...f.rows.values()].every(row=>row.result && !row.sealed));
    f.restart(true);
    assert.ok((await f.call(2,args)).result._meta.result_sha256);
  }
  assert.equal(f.counts.executions,6);
});

test('key rotation and swapped encrypted bodies fall back to digest, never re-execute',async t=>{
  const f=await fixture(t);
  const other={idempotency_key:'fixture-second'};
  await f.call(1,keyedArgs);await f.call(2,other);
  const [a,b]=[...f.rows.values()];
  assert.ok(a.sealed && b.sealed);
  a.sealed=b.sealed;
  f.restart(true);
  assert.equal((await f.call(3,keyedArgs)).result._meta.result_sha256,a.result);
  f.env.RUNNER_KEY='rotated-fixture-key';
  assert.equal((await f.call(4,other)).result._meta.result_sha256,b.result);
  assert.equal(f.counts.executions,2);
});

test('slice 9: handover returns the original small result using the same receipt row',async t=>{
  const f=await fixture(t);
  const original=await f.call(1,keyedArgs);
  const bytes=()=>{
    const [key,{sealed,...meta}]=[...f.rows][0];
    return Buffer.byteLength(JSON.stringify([key,meta]))+(sealed?.byteLength||0);
  };
  const storedBytes=bytes();
  f.restart(true);
  const replay=await f.call(2,keyedArgs);
  t.diagnostic(JSON.stringify({storedBytes,exact:JSON.stringify(replay.result)===JSON.stringify(flagged(original.result)),...f.counts}));
  assert.equal(f.rows.size,1);
  assert.equal(f.counts.executions,1);
  assert.equal(f.counts.do,3);
  assert.equal(f.counts.put,0);
  assert.doesNotMatch(JSON.stringify([...f.rows]),/private|fixture/);
  assert.equal(JSON.stringify(replay.result),JSON.stringify(flagged(original.result)));
});
for(const handover of [false,true])for(const keyed of [false,true]){
  test(`bulk retries: ${handover?'runner handover':'isolate restart'} / ${keyed?'explicit key':'request ID'}`,async t=>{
    const f=await fixture(t), n=50;
    // No AUTH_GUARD here: reads are request-local, not #564 single-flight.
    // Start all 50 cold settings reads, but let one caller publish the runner
    // memo before its peers proceed. A handover receipt can answer locally
    // without forwarding, so completion must also open the barrier.
    const get=f.env.STATE.get;
    const burst=async retry=>{
      let settings=0, runners=0, release;
      const published=new Promise(resolve=>{release=resolve});
      f.hooks.forward=release;
      f.env.STATE.get=async(k,...args)=>{
        const value=await get(k,...args);
        if(k==='settings' && ++settings>1)await published;
        if(k==='runner')runners++;
        return value;
      };
      try {
        const results=await Promise.all(Array.from({length:n},(_,i)=>f.call(i+(retry&&keyed?n:0),
          keyed?{idempotency_key:'private-key-'+i}:{}).finally(release)));
        assert.deepEqual({settings,runners},{settings:n,runners:1});
        return results;
      } finally {
        release();
        delete f.hooks.forward;
        f.env.STATE.get=get;
      }
    };
    const first=await burst(false);await f.drain();
    const before={...f.counts};
    assert.equal(before.executions,n,JSON.stringify(first[0]));
    f.restart(handover);
    const repeats=await burst(true);await f.drain();
    const duplicates=f.counts.executions-n;
    t.diagnostic(JSON.stringify({before,total:f.counts,duplicates}));
    assert.equal(duplicates,keyed?0:n);
    assert.equal(before.do,keyed?2*n:0);
    assert.equal(f.counts.do,keyed?3*n:0);
    assert.equal(f.counts.get,before.get*2);
    if(!keyed) {
      assert.equal(f.rows.size,0);
      assert.equal(f.stats().stored,0);
      for(const {result} of repeats)assert.ok(!result.isError && !result._meta);
    }
    assert.equal(f.counts.put,0);
    assert.doesNotMatch(JSON.stringify([...f.rows]),/private|fixture|create_issue/);
    if(keyed)for(const {result,delay} of repeats)assert.ok(result._meta?.idempotent_replay || (result.isError && Number(delay)>0));
    if(keyed && handover)assert.deepEqual(repeats.map(r=>r.result),first.map(r=>flagged(r.result)));
  });
}

test('handover with 50 admitted calls still draining on the first runner',async t=>{
  const f=await fixture(t), {ready,release}=f.pause(50);
  const burst=offset=>Promise.all(Array.from({length:50},(_,i)=>f.call(i+offset,{idempotency_key:'held-'+i})));
  const first=burst(0);
  try {
    // Same repo: one holder and 49 waiters before switching runners.
    assert.equal((await ready).waiting,49);
    assert.equal(f.rows.size,50);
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
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(t);
  f.lose();
  assert.match((await f.call(1,keyedArgs)).result.content[0].text,/^OUTCOME_UNKNOWN/);
  assert.equal([...f.rows.values()][0].until,now+900000);
  now+=899999;
  await f.sweep();
  f.restart(true);
  const {result,delay}=await f.call(1,keyedArgs);
  assert.match(result.content[0].text,/^IDEMPOTENCY_IN_PROGRESS/);
  assert.equal(String(JSON.parse(result.content[0].text.split('\n').at(-1)).retry_after_s),delay);
  assert.equal(f.counts.executions,1);
});

test('a same-generation runner with an empty reply cache cannot execute a replay',async t=>{
  const f=await fixture(t);
  const args={idempotency_key:'private',labels:['a','b']};
  await f.call(1,args);
  f.evict();
  for(const [id,a] of [[2,args],[1,args]]) {
    const {result}=await f.call(id,a);
    assert.match(result._meta.result_sha256,/^[a-f0-9]{64}$/);
    assert.equal(f.counts.executions,1);
  }
});

test('current profile is checked before a replay, even after restart',async t=>{
  const f=await fixture(t);
  await f.call(1,keyedArgs);
  f.restart();
  const calls=f.counts.do, get=f.env.STATE.get;
  f.env.PROFILES='on';
  f.env.STATE.get=async(k,...args)=>k==='profiles'?{seeded:true,connections:{}}:get(k,...args);
  const denied=await f.call(1,keyedArgs);
  assert.match(denied.result.content[0].text,/^PERMISSION_DENIED/);
  assert.equal(f.counts.do,calls);
  assert.equal(f.counts.executions,1);
});

test('runner queue refusals can retry the same ID after capacity returns',async t=>{
  const f=await fixture(t,0);
  const {ready,release}=f.pause(20);
  const pending=Array.from({length:20},(_,i)=>f.call(i,{idempotency_key:'queue-'+i}));
  await ready;release();
  const burst=await Promise.all(pending);
  const refused=burst.findIndex(x=>x.result.isError);
  assert.ok(refused>=0);
  assert.match(burst[refused].result.content[0].text,/^QUEUE_FULL/);
  const before=f.counts.executions;
  assert.ok(!(await f.call(refused,{idempotency_key:'queue-'+refused})).result.isError);
  assert.equal(f.counts.executions,before+1);
});

test('concurrent keyed retries, conflict and independent callers',async t=>{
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
  assert.match((await f.call(1,keyedArgs)).result.content[0].text,/^IDEMPOTENCY_UNAVAILABLE/);
  assert.equal(f.counts.executions,0);
  await f.call(2,keyedArgs,'get_me');
  await f.call(3,{...keyedArgs,dry_run:true},'commit_files');
  assert.equal(f.counts.executions,2);
});

test('trusted pre-admission refusal releases claim; expiry and cleanup are bounded',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(t);
  f.refuse();
  assert.match((await f.call(1,keyedArgs)).result.content[0].text,/^RUNNER_BUSY/);
  assert.equal(f.rows.size,0);
  await f.call(1,keyedArgs);
  now+=899999;f.restart(true);
  await f.call(1,keyedArgs);
  assert.equal(f.counts.executions,1);
  now++;
  await f.call(1,keyedArgs);
  assert.equal(f.counts.executions,2);
  now+=900000;await f.sweep();
  assert.equal(f.rows.size,0);
});

test('PC lost reply holds the key for 15 minutes despite the human-readable error message',async t=>{
  let now=Date.now(),calls=0;t.mock.method(Date,'now',()=>now);
  const f=await fixture(t);
  f.env.PC_PROVIDER='on';
  f.env.PC_CONNECTIONS=JSON.stringify({home:{principal:await keyId(f.env.MCP_KEY),sha256:'a'.repeat(64)}});
  f.env.PC_HUB={idFromName:k=>k,get:()=>({fetch:async()=>{calls++;throw Error('lost')}})};
  assert.equal((await f.call(1,keyedArgs)).error.data.code,'OUTCOME_UNKNOWN');
  now+=899999;f.restart(true);
  assert.match((await f.call(2,keyedArgs)).result.content[0].text,/^IDEMPOTENCY_IN_PROGRESS/);
  assert.equal(calls,1);
});

test('PC offline releases; successful PC receipt prevents another dispatch',async t=>{
  const f=await fixture(t);
  f.env.PC_PROVIDER='on';
  f.env.PC_CONNECTIONS=JSON.stringify({home:{principal:await keyId(f.env.MCP_KEY),sha256:'a'.repeat(64)}});
  await f.call(1,keyedArgs);
  assert.equal(f.rows.size,0);
  let calls=0;
  f.env.PC_HUB={idFromName:k=>k,get:()=>({fetch:async()=>{
    calls++;return Response.json({jsonrpc:'2.0',id:1,result:{content:[]}});
  }})};
  await f.call(1,keyedArgs);f.restart();
  assert.ok((await f.call(1,keyedArgs)).result._meta.idempotent_replay);
  assert.equal(calls,1);
});

test('late release cannot erase a newer claim; alarm pages remove expired rows',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(t);
  const {claimWrite}=await import('../src/write-receipts.js');
  const claim=id=>claimWrite(f.env,'fixture',{name:'create_issue',arguments:{idempotency_key:String(id)}},'runner');
  const old=await claim(1);
  now+=900000;
  const replacement=await claim(1);
  assert.equal(replacement.kind,'run');
  await old.settle({content:[{type:'text',text:'late'}]});
  await old.hold();
  await old.settle(null,true);
  const current=await claim(1);
  assert.equal(current.kind,'duplicate');
  assert.equal(current.owner,replacement.owner);
  assert.equal(current.result,undefined);
  assert.equal([...f.rows.values()][0].until,now+180000);
  await Promise.all(Array.from({length:128},(_,i)=>claim(i+2)));
  now+=900000;
  await f.sweep();assert.equal(f.rows.size,2);
  await f.sweep();assert.equal(f.rows.size,0);
});

for(const scenario of ['new session','always ID 1','different args','two connections']) {
  test('unkeyed: '+scenario+' executes both writes without a receipt or runner cache',async t=>{
    const f=await fixture(t), key=f.env.MCP_KEY, other='bulk-idem-fixture-two';
    f.env.MCP_KEY+=','+other;
    for(let i=0;i<2;i++) {
      const headers=scenario==='new session'?{'Mcp-Session-Id':'client-'+i}:{};
      const args=scenario==='different args'?{title:'item '+i}:{};
      const r=await f.call(1,args,'create_issue',scenario==='two connections'&&i?other:key,headers);
      assert.ok(!r.result.isError && !r.result._meta);
    }
    assert.equal(f.counts.executions,2);
    assert.equal(f.counts.do,0);
    assert.equal(f.stats().stored,0);
  });
}

for(const [kind,reply] of [['tool',{result:{isError:true,content:[]}}],['JSON-RPC',{error:{code:-32602,message:'bad arguments'}}]]) {
  test(kind+' error releases the claim immediately',async t=>{
    const f=await fixture(t);
    f.fail(reply);
    const first=await f.call(1,keyedArgs);
    assert.ok(first.error || first.result.isError);
    assert.equal(f.rows.size,0);
    f.restart(true);
    await f.call(2,keyedArgs);
    assert.equal(f.counts.executions,2);
  });
}

for(const prefix of ['OUTCOME_UNKNOWN','IDEMPOTENCY_OUTCOME_UNKNOWN']) {
  for(const kind of ['tool','JSON-RPC']) test(`${kind} ${prefix} keeps the claim across handover`,async t=>{
    let now=Date.now();t.mock.method(Date,'now',()=>now);
    const f=await fixture(t), message=prefix+': verify before retrying';
    f.fail(kind==='tool'
      ? {result:{isError:true,content:[{type:'text',text:message}]}}
      : {error:{code:-32603,message}});
    const first=await f.call(1,keyedArgs);
    assert.equal(first.error?.message ?? first.result.content[0].text,message);
    assert.equal(f.rows.size,1);
    assert.equal([...f.rows.values()][0].until,now+900000);
    now+=899999;
    await f.sweep();
    f.restart(true);
    const retry=await f.call(2,keyedArgs);
    assert.match(retry.result.content[0].text,/^IDEMPOTENCY_IN_PROGRESS/);
    assert.equal(retry.delay,'5');
    assert.equal(f.counts.executions,1);
  });
}

test('full_app owner refusal precedes the claim',async t=>{
  const f=await fixture(t);
  const r=await f.call(1,{...keyedArgs,account:'outside',command:'create-an-issue'},'full_app');
  assert.match(r.result.content[0].text,/PERMISSION_DENIED.*ALLOWED_OWNERS/);
  assert.equal(f.counts.do,0);
  assert.equal(f.counts.executions,0);
});

test('S6a: same owner can finish after three minutes and replay across handover',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(t);
  const {ready,release}=f.pause(1);
  const slow=f.call(3,keyedArgs);
  await ready;now+=180001;release();await slow;
  assert.equal(f.counts.executions,1);
  assert.equal([...f.rows.values()][0].until,now+900000);
  f.restart(true);now+=899999;
  const replay=await f.call(4,keyedArgs);
  assert.ok(replay.result._meta.idempotent_replay);
  assert.deepEqual(replay.result,flagged({content:[{type:'text',text:'private result'}]}));
  assert.equal(f.counts.executions,1);
  now++;await f.call(5,keyedArgs);
  assert.equal(f.counts.executions,2);
});

test('abandoned, unforwarded claim expires after three minutes',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(t);
  const claim=()=>claimWrite(f.env,'fixture',{name:'create_issue',arguments:keyedArgs},'one');
  assert.equal((await claim()).kind,'run');
  now+=179999;
  assert.equal((await claim()).kind,'duplicate');
  now++;
  assert.equal((await claim()).kind,'run');
});

test('S6a: slow active forward survives alarm and retry before it finishes',async t=>{
  let now=Date.now(),renew;
  t.mock.method(Date,'now',()=>now);
  const native=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if(ms===150000){renew=fn;return;}
    return native(fn,ms,...args);
  });
  const f=await fixture(t),{ready,release}=f.pause(1);
  const slow=f.call(1,keyedArgs);
  await ready;
  try{
    now+=150000;await renew();
    now+=30001;await f.sweep();f.restart(true);
    assert.match((await f.call(2,keyedArgs)).result.content[0].text,/^IDEMPOTENCY_IN_PROGRESS/);
  }finally{release();await slow;}
  assert.ok((await f.call(3,keyedArgs)).result._meta.idempotent_replay);
  assert.equal(f.counts.executions,1);
});

for(const failure of ['before','after','both'])test(`S6a: hold failure ${failure} retries only the receipt once`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(t),ns=f.env.WRITE_RECEIPTS,get=ns.get,holds=[];
  ns.get=id=>({fetch:async(url,init)=>{
    if(JSON.parse(init.body).op==='hold'){
      holds.push(init.body);
      if(failure==='both')return new Response(null,{status:503});
      if(holds.length===1){
        if(failure==='after')await get(id).fetch(url,init);
        throw Error('hold unavailable');
      }
    }
    return get(id).fetch(url,init);
  }});
  f.lose();
  assert.match((await f.call(1,keyedArgs)).result.content[0].text,/^OUTCOME_UNKNOWN/);
  assert.equal(holds.length,2);
  assert.equal(holds[0],holds[1]);
  now+=failure==='both'?179999:899999;
  f.restart(true);
  assert.match((await f.call(2,keyedArgs)).result.content[0].text,/^IDEMPOTENCY_IN_PROGRESS/);
  assert.equal(f.counts.executions,1);
});

for(const pc of [false,true])test(`S6a: abort after ${pc?'PC':'hosted'} dispatch retains hold until settlement`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(t),controller=new AbortController();
  f.hooks.signal=controller.signal;
  let ready,release,pcCalls=0;
  if(pc){
    let started;
    ready=new Promise(r=>started=r);
    const gate=new Promise(r=>release=r);
    f.env.PC_PROVIDER='on';
    f.env.PC_CONNECTIONS=JSON.stringify({home:{principal:await keyId(f.env.MCP_KEY),sha256:'a'.repeat(64)}});
    f.env.PC_HUB={idFromName:k=>k,get:()=>({fetch:async()=>{
      pcCalls++;started();await gate;
      return Response.json({jsonrpc:'2.0',id:1,result:{content:[]}});
    }})};
  }else ({ready,release}=f.pause(1));
  const pending=f.call(1,keyedArgs);
  await ready;
  try{
    const retained=[];
    f.hooks.retained=p=>retained.push(p);
    now+=1000;controller.abort();
    assert.equal(retained.length,1);
    await retained[0];
    assert.equal([...f.rows.values()][0].until,now+900000);
    f.hooks.signal=undefined;
    now+=899999;await f.sweep();f.restart(true);
    assert.match((await f.call(2,keyedArgs)).result.content[0].text,/^IDEMPOTENCY_IN_PROGRESS/);
  }finally{release();await pending;}
  assert.equal(pc?pcCalls:f.counts.executions,1);
  assert.ok([...f.rows.values()][0].result);
});

test('S6a: an abort after completion does not submit a hold',async t=>{
  const f=await fixture(t),controller=new AbortController();
  f.hooks.signal=controller.signal;
  await f.call(1,keyedArgs);
  const before=f.counts.do;
  controller.abort();await f.drain();
  assert.equal(f.counts.do,before);
});

for(const failure of ['before','after','both'])test(`S6a: finish failure ${failure} retries only the receipt once`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await fixture(t),ns=f.env.WRITE_RECEIPTS,get=ns.get;
  const finishes=[];
  ns.get=id=>({fetch:async(url,init)=>{
    if(JSON.parse(init.body).op==='finish'){
      finishes.push(init.body);
      if(failure==='both')return new Response(null,{status:503});
      if(finishes.length===1){
        if(failure==='after')await get(id).fetch(url,init);
        throw Error('receipt response lost');
      }
    }
    return get(id).fetch(url,init);
  }});
  const original=await f.call(1,keyedArgs);
  assert.equal(finishes.length,2);
  assert.equal(finishes[0],finishes[1]);
  now+=899999;await f.sweep();f.restart(true);
  const retry=await f.call(2,keyedArgs);
  if(failure==='both')assert.match(retry.result.content[0].text,/^IDEMPOTENCY_IN_PROGRESS/);
  else assert.deepEqual(retry.result,flagged(original.result));
  assert.equal(f.counts.executions,1);
});
