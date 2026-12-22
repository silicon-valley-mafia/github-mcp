import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{clientKeyMatch,_resetMemory,_primeSettings} from '../src/index.js';
import {keyId} from '../src/profiles.js';

const keys=Array.from({length:4},(_,i)=>'slice-seven-fixture-'+i);
const bearer=k=>({authorization:`Bearer ${k}`});
const match=(env,key)=>clientKeyMatch(new Request('https://fixture.invalid/mcp',{headers:bearer(key)}),env);
function spy(t){
  const digest=crypto.subtle.digest.bind(crypto.subtle);
  return t.mock.method(crypto.subtle,'digest',(...args)=>digest(...args)).mock;
}

test('G6 key cost: cold, warm, rotation and settings invalidation',async t=>{
  _resetMemory();
  const env={MCP_KEY:keys.join(','),STATE:{}}, d=spy(t);
  assert.equal(await match(env,keys[0]),keys[0]);
  const cold=d.callCount();
  for(const k of [...keys,'wrong'])assert.equal(await match(env,k),keys.includes(k)?k:null);
  const warm=(d.callCount()-cold)/5;
  console.log({cold,warm});
  assert.deepEqual([cold,warm],[5,1]);
  env.MCP_KEY=keys.slice(1).join(' ');
  assert.equal(await match(env,keys[0]),null);
  assert.equal(d.callCount(),14);
  _primeSettings({updated_at:'new'},env.STATE);
  assert.equal(await match(env,keys[1]),keys[1]);
  assert.equal(d.callCount(),18);
  env.MCP_KEY='';
  assert.equal(await match(env,keys[1]),null);
});

test('G6 concurrent key checks share only configured hashes; rotation wins before completion',async t=>{
  const env={MCP_KEY:keys.join(','),STATE:{}}, d=spy(t);
  const callers=Array.from({length:50},()=>match(env,keys[0]));
  env.MCP_KEY=keys[1];
  assert.equal(await match(env,keys[0]),null);
  assert.ok((await Promise.all(callers)).every(v=>v===null));
  assert.equal(await match(env,keys[0]),null);
  assert.equal(d.callCount(),4+50+2+1);
});

async function fixture(t){
  _resetMemory();
  const id=await keyId(keys[0]);
  const db={profiles:{seeded:true,connections:{[id]:{enabled:true,tier:'full',full_app:'3'}}},
    runner:{url:'https://fixture-only.trycloudflare.com',run_id:'7',at:Date.now()},
    full_app_cfg:{on:true,app:'full'}};
  const counts={reads:[],writes:0,do:0,forward:0};
  const env={MCP_KEY:keys.join(','),RUNNER_KEY:'runner-fixture-slice-seven',AUDIT:'off',ALLOWED_OWNERS:'me',
    STATE:{async get(k,o){counts.reads.push(k);const v=db[k]??null;return (o?.type||o)==='json'?v:JSON.stringify(v)},
      async put(){counts.writes++},async delete(){counts.writes++}},
    AUTH_GUARD:{idFromName:n=>n,get:()=>({fetch:async()=>{counts.do++;return Response.json({has:false,value:null})}})}};
  const f={env,counts,db};
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const m=JSON.parse(init.body);
    counts.forward++;
    await f.hold?.(m.id);
    return Response.json({jsonrpc:'2.0',id:m.id,result:{content:[]}});
  });
  f.call=async(id,name='get_me')=>{
    const req=new Request('https://fixture.invalid/mcp',{method:'POST',headers:bearer(keys[0]),
      body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:{find:'issue'}}})});
    const r=await worker.fetch(req,env,{waitUntil(){}});
    const msg=await r.json();
    assert.equal(msg.id,id);
    return {result:msg.result,seconds:Number(r.headers.get('retry-after'))};
  };
  return f;
}

test('G6 full_app: one snapshot per call, next call sees Off',async t=>{
  const f=await fixture(t);
  await f.call(1,'full_app');
  assert.equal(f.counts.forward,1);
  const reads=k=>f.counts.reads.filter(x=>x===k).length;
  console.log({config:reads('full_app_cfg'),extra:reads('extra_tokens')});
  assert.equal(reads('full_app_cfg'),1);
  assert.equal(reads('extra_tokens'),1);
  f.db.full_app_cfg.on=false;
  assert.equal((await f.call(2,'full_app')).result.isError,true);
  assert.equal(f.counts.forward,1);
  assert.equal(reads('full_app_cfg'),2);
  assert.equal(f.counts.writes,0);
});

test('G6 shed: 150 held, next 50 have zero backend work, drain and retry once',{timeout:15000},async t=>{
  const f=await fixture(t);
  let release,ready;
  const held=new Promise(r=>release=r), arrived=new Promise(r=>ready=r);
  f.hold=id=>{if(f.counts.forward===150)ready();if(id<150)return held};
  const active=Array.from({length:150},(_,i)=>f.call(i));
  try {
    await arrived;
    _resetMemory(); // force cold settings and routing while calls remain active
    const before=structuredClone(f.counts);
    const d=spy(t);
    let high=false;
    t.mock.method(Math,'random',()=> (high=!high) ? 0 : 0.999999);
    const replies=await Promise.all(Array.from({length:50},(_,i)=>f.call(150+i)));
    console.log({shed:replies.filter(x=>x.result.isError).length,forward:f.counts.forward-before.forward,
      kv:f.counts.reads.length-before.reads.length,do:f.counts.do-before.do,digests:d.callCount()});
    assert.deepEqual(f.counts,before);
    assert.equal(d.callCount(),0);
    const hints=new Set();
    for(const {result,seconds} of replies){
      assert.equal(result.isError,true);
      assert.match(result.content[0].text,/^QUEUE_FULL \(retryable\)/);
      const ms=result._meta.retry_after_ms;
      assert.ok(Number.isInteger(ms)&&ms>=800*seconds&&ms<=1200*seconds&&seconds>0);
      assert.equal(JSON.parse(result.content[0].text.split('\n').at(-1)).retry_after_s,seconds);
      hints.add(ms);
    }
    assert.ok(hints.size>1);
    const msg={jsonrpc:'2.0',id:'large',method:'tools/call',params:{name:'get_me'}};
    const post=async(body,version)=>worker.fetch(new Request('https://fixture.invalid/mcp',{
      method:'POST',headers:{...bearer(keys[0]),'mcp-protocol-version':version},body:JSON.stringify(body)
    }),f.env,{waitUntil(){}});
    const large=await post({...msg,padding:'z'.repeat(70000)},'2025-06-18');
    assert.equal((await large.json()).id,'large');
    const batch=await post([msg,{...msg,id:2}],'2025-03-26');
    const members=await batch.json();
    assert.deepEqual(members.map(m=>m.id),['large',2]);
    assert.ok(members.every(m=>m.result.isError&&m.result._meta.retry_after_ms));
    assert.deepEqual(f.counts,before);
    const ping=await post({jsonrpc:'2.0',id:3,method:'ping'},'2025-06-18');
    assert.deepEqual((await ping.json()).result,{});
  } finally {release();await Promise.all(active)}
  await Promise.all(Array.from({length:50},(_,i)=>f.call(150+i)));
  assert.equal(f.counts.forward,200);
  assert.equal(f.counts.writes,0);
});
