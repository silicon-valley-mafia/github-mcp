import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{_resetMemory,AuthGuard} from '../src/index.js';
import {wrapState,DOC_FRESH_MS} from '../src/auth-guard.js';
import {keyId,loadProfilesForCall,saveProfiles} from '../src/profiles.js';
import {ProfilePending} from '../src/hot-reads.js';
import {readOwner} from '../src/read-flight.js';
import {publisher,bookOptions} from './book-fixture.mjs';

async function setup(t) {
  _resetMemory();
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const key='synthetic-profile-proof-client', id=await keyId(key);
  const policy={seeded:true,version:1,updated_at:new Date(now).toISOString(),
    connections:{[id]:{enabled:true,tier:'full'}}};
  const records=new Map(),storage={get:k=>records.get(k),put:(k,v)=>records.set(k,v),delete:k=>records.delete(k)};
  let guard=new AuthGuard({storage},{});
  const f={policy,id,reads:0,checks:0,kv:JSON.stringify(policy),advance:ms=>{now+=ms},
    restart:()=>{guard=new AuthGuard({storage},{})}};
  const rpc=b=>guard.fetch(new Request('https://guard.invalid/',{method:'POST',body:JSON.stringify(b)}));
  f.publish=()=>rpc({op:'doc_put',name:'profiles',text:JSON.stringify(policy)});
  await f.publish();
  const env={MCP_KEY:key,AUDIT:'off',STATE:{
    async get(k){
      if(k!=='profiles')return null;
      f.reads++;
      if(f.kvError)throw Error('KV offline');
      return f.kv;
    },async put(k,text){f.kv=text}
  },AUTH_GUARD:{idFromName:k=>k,get:()=>({fetch:async(_,init)=>{
    const b=JSON.parse(init.body);
    if(b.op==='doc_get'){
      f.checks++;
      if(f.intercept)return f.intercept(b,()=>rpc(b));
    }
    return rpc(b);
  }})},[readOwner]:{ctx:{waitUntil(){}}}};
  f.env=wrapState(env);
  f.read=(who=id)=>loadProfilesForCall(f.env,who);
  f.http=()=>worker.fetch(new Request('https://fixture.invalid/mcp',{method:'POST',
    headers:{authorization:`Bearer ${key}`},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})}),env,{waitUntil(){}});
  f.rpc=rpc;
  assert.ok((await f.read()).connections[id].enabled);
  assert.equal(f.reads,1);
  f.advance(5000);
  return f;
}

for(const lost of [false,true])test(`Book publication retires the classic proof before KV; lost doc_put=${lost}`,bookOptions,async t=>{
  const f=await setup(t);
  const kv=f.env.__rawState;
  const {book}=publisher(t,kv,f.env.AUTH_GUARD);
  const seed=await book.seed(f.kv);
  assert.ok((await book.setMode('book',seed.digest)).ok);
  const get=f.env.AUTH_GUARD.get;
  const events=[];
  f.env.AUTH_GUARD.get=()=>({fetch:(u,init)=>{
    const {op}=JSON.parse(init.body);
    events.push(op);
    if(lost && op==='doc_put')throw Error('lost publication');
    return get().fetch(u,init);
  }});
  const put=kv.put;
  kv.put=(k,v)=>{events.push('kv');return put(k,v)};
  f.policy.updated_at=new Date(Date.now()).toISOString();
  f.policy.connections[f.id].enabled=false;
  assert.equal((await book.commit(seed.digest,JSON.stringify(f.policy),'connection')).published,true);
  assert.deepEqual(events,['profile_retire','kv','doc_put']);
  const before=f.reads;
  assert.equal((await f.read()).connections[f.id].enabled,false);
  assert.equal(f.reads,before+1);
});

test('unlocked save cannot mutate KV without retirement acknowledgement',async t=>{
  const f=await setup(t),before=f.kv;
  f.env.AUTH_GUARD.get=()=>{throw Error('offline')};
  f.policy.connections[f.id].enabled=false;
  await assert.rejects(saveProfiles(f.env,f.policy),/guard unavailable/);
  assert.equal(f.kv,before);
});

test('exact guard proof coalesces 50 expired reads without KV and cannot extend the 120 s guard window',async t=>{
  const f=await setup(t);
  const results=await Promise.all(Array.from({length:50},()=>f.read()));
  assert.ok(results.every(d=>d.connections[f.id].enabled));
  assert.equal(f.checks,2);
  assert.equal(f.reads,1);
  f.advance(DOC_FRESH_MS-5000);
  await f.read();
  assert.equal(f.reads,2);
});

test('a confirmed local save can validate its first expired read without KV',async t=>{
  const f=await setup(t);
  f.policy.connections[f.id].enabled=false;
  await saveProfiles(f.env,f.policy);
  f.policy.connections[f.id].enabled=true;
  f.advance(5000);
  assert.equal((await f.read()).connections[f.id].enabled,false);
  assert.equal(f.checks,2);
  assert.equal(f.reads,1);
});

test('same-millisecond replacement cannot validate an older enabled projection',async t=>{
  const f=await setup(t);
  f.policy.connections[f.id].enabled=false;
  await f.publish();
  assert.equal((await f.read()).connections[f.id].enabled,false);
  assert.equal(f.reads,2);
});

test('a late exact match cannot overwrite a concurrent local save',async t=>{
  const f=await setup(t);
  let release,entered;
  const ready=new Promise(r=>{entered=r}),hold=new Promise(r=>{release=r});
  f.intercept=async(b,run)=>{
    assert.ok(b.ifProfile);
    const response=await run();
    assert.equal(response.status,204);
    entered();await hold;return response;
  };
  const first=f.read();
  await ready;
  try{
    f.policy.connections[f.id].enabled=false;
    await saveProfiles(f.env,f.policy);
  }finally{release()}
  assert.equal((await first).connections[f.id].enabled,false);
});

test('missing ID joining a conditional refill still gets a real lookup',async t=>{
  const f=await setup(t);
  f.kv=JSON.stringify({...f.policy,updated_at:new Date().toISOString(),
    connections:{...f.policy.connections,new:{enabled:false}}});
  const [,other]=await Promise.all([f.read(),f.read('new')]);
  assert.equal(other.connections.new.enabled,false);
  assert.equal(f.reads,2);
});

test('outage after a proof reads fresh KV, never caches fallback or rolls back its floor',async t=>{
  const f=await setup(t),old=f.kv;
  f.intercept=()=>new Response(null,{status:503});
  f.policy.updated_at=new Date().toISOString();
  f.policy.connections[f.id].enabled=false;
  f.kv=JSON.stringify(f.policy);
  assert.equal((await f.read()).connections[f.id].enabled,false);
  f.kv=old;
  await assert.rejects(f.read(),ProfilePending);
  assert.equal(f.reads,3);
  assert.equal(f.checks,3);
});

test('restart, missing proof and attempted spoofing cannot validate cache',async t=>{
  const f=await setup(t);
  f.restart();
  await f.read();
  assert.equal(f.reads,2);
  f.advance(5000);
  f.intercept=()=>new Response(null,{status:204,headers:{'x-profile-proof':'wrong'}});
  const r=await f.http();
  assert.equal(r.status,503);
  assert.equal(r.headers.get('retry-after'),'5');
});

test('a higher guard revision still fences KV after a failed mismatch read',async t=>{
  const f=await setup(t);
  f.policy.updated_at=new Date().toISOString();
  f.policy.connections[f.id].enabled=false;
  await f.publish();
  f.kvError=true;
  await assert.rejects(f.read(),ProfilePending);
  f.kvError=false;
  f.intercept=()=>new Response(null,{status:503});
  await assert.rejects(f.read(),ProfilePending);
  f.kv=JSON.stringify(f.policy);
  assert.equal((await f.read()).connections[f.id].enabled,false);
});

test('oversized marker is never a proof; lagging KV gets retryable 503',async t=>{
  const f=await setup(t);
  f.policy.updated_at=new Date().toISOString();
  f.policy.connections[f.id].enabled=false;
  f.policy.history={hidden:'x'.repeat(1500001)};
  await f.publish();
  const r=await f.http();
  assert.equal(r.status,503);
  assert.equal((await r.json()).error.data.retry_after_s,5);
  f.kv=JSON.stringify(f.policy);
  assert.equal((await f.read()).connections[f.id].enabled,false);
  const reads=f.reads;
  f.advance(5000);
  await f.read();
  assert.equal(f.reads,reads+1);
});

test('writer lock retires fast validation even if its later guard publication fails',async t=>{
  const f=await setup(t);
  const {token}=await (await f.rpc({op:'lock',name:'state'})).json();
  f.policy.updated_at=new Date().toISOString();
  f.policy.connections[f.id].enabled=false;
  f.kv=JSON.stringify(f.policy);
  await f.rpc({op:'unlock',name:'state',token});
  assert.equal((await f.read()).connections[f.id].enabled,false);
  assert.equal(f.reads,2);
});
