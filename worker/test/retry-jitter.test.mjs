import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{_resetMemory} from '../src/index.js';
import {keyId,_resetRate} from '../src/profiles.js';
import {retryMeta} from '../src/retry.js';
import {withQueue,QueueError} from '../../runner/queue.mjs';
import {withMemoryGuard} from '../../runner/memory-guard.mjs';
import {withTokenChoice} from '../../runner/token-choice.mjs';
import {withIdempotency} from '../../runner/idempotency.mjs';
import {makeHttpFront,httpConfig,keyIdOf} from '../../runner/local-http.mjs';
import {decide} from '../../runner/local-rules.mjs';
import {normalizeProfile} from '../src/profiles.js';

const seeded=seed=>()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
test('retry jitter: reproducible seed, both endpoints and no non-retry hint',()=>{
  const series=r=>Array.from({length:20},()=>retryMeta(5,{},r)._meta.retry_after_ms);
  const a=series(seeded(42));
  assert.deepEqual(a,series(seeded(42)));
  assert.ok(new Set(a).size>1);
  assert.deepEqual(retryMeta(undefined),{});
  assert.equal(retryMeta(1,{},()=>0)._meta.retry_after_ms,800);
  assert.equal(retryMeta(120,{},()=>0.999999)._meta.retry_after_ms,144000);
});

function check(result,header,code,seconds){
  assert.equal(result.isError,true);
  const text=result.content[0].text;
  assert.ok(text.startsWith(code),text);
  assert.equal(header,String(seconds));
  assert.deepEqual(JSON.parse(text.split('\n').at(-1)),{retry_after_s:seconds});
  const ms=result._meta.retry_after_ms;
  assert.ok(Number.isInteger(ms)&&ms>=800*seconds&&ms<=1200*seconds);
  return ms;
}

for(const [code,seconds] of Object.entries({
  QUEUE_FULL:7,QUEUE_TIMEOUT:7,RUNNER_RESTARTING:5,RUNNER_LOW_MEMORY:5,
  IDEMPOTENCY_BUSY:3,RATE_LIMITED:120
}))test(`runner through Worker: ${code}`,async t=>{
  const fail=()=>assert.fail('unexpected execution');
  const serve=code.startsWith('QUEUE_')?withQueue(fail,{mode:'queue',retry:()=>7,
    run:async()=>{throw new QueueError(code,'fixture')}}):
    code==='IDEMPOTENCY_BUSY'?withIdempotency(fail,{begin:()=>({kind:'busy',seconds:3})}):
    code==='RATE_LIMITED'?withTokenChoice(fail,{choiceStatus:()=>({ok:false,reason:'RATE_LIMITED: blocked'})}):
    withMemoryGuard(fail,{admit:()=>code+' (retryable)'});
  const f=await fixture(t);
  let original;
  f.forward=async init=>{
    let response,headers;
    await serve({url:'/mcp',method:'POST',headers:{},async *[Symbol.asyncIterator](){yield Buffer.from(init.body)}},
      {writeHead(s,h){headers=h},end(body){
        original=check(JSON.parse(body).result,headers['retry-after'],code,seconds);
        response=new Response(body,{headers});
      }});
    return response;
  };
  for(const modern of [false,true]){
    const r=await f.call(code==='IDEMPOTENCY_BUSY'?'create_issue':'get_me',modern);
    assert.equal(check(r.msg.result,r.header,code,seconds),original);
    if(modern)assert.ok(r.msg.result._meta['io.modelcontextprotocol/serverInfo']);
  }
});

async function fixture(t){
  _resetMemory();_resetRate();
  t.mock.method(Math,'random',seeded(71));
  const key='retry-jitter-fixture',id=await keyId(key);
  const db={runner:{url:'https://fixture-only.trycloudflare.com',run_id:'7',at:Date.now()},
    profiles:{seeded:true,connections:{[id]:{enabled:true,tier:'full',calls_per_minute:1}}}};
  const env={MCP_KEY:key,RUNNER_KEY:'runner-fixture-only',PROFILES:'off',AUDIT:'off',GH_REPO:'o/r',
    STATE:{async get(k,o){return (o?.type||o)==='json'?db[k]??null:JSON.stringify(db[k]??null)}}};
  const f={env,db,forward:async()=>Response.json({jsonrpc:'2.0',id:1,result:{content:[]}})};
  t.mock.method(globalThis,'fetch',(url,init)=>String(url).endsWith('/status')?Response.json({ok:true}):f.forward(init));
  f.call=async(name='get_me',modern=false)=>{
    const v='2026-07-28';
    const headers={authorization:'Bearer '+key,'content-type':'application/json'};
    const args=name==='get_me'?{}:{owner:'o',repo:'r',branch:'main',idempotency_key:'fixture'};
    const params={name,arguments:args};
    if(modern){
      Object.assign(headers,{'mcp-method':'tools/call','mcp-name':name,'mcp-protocol-version':v});
      params._meta={'io.modelcontextprotocol/protocolVersion':v,'io.modelcontextprotocol/clientCapabilities':{}};
    }
    const r=await worker.fetch(new Request('https://fixture.invalid/mcp',{method:'POST',headers,
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params})}),env,{waitUntil(){}});
    return {msg:await r.json(),header:r.headers.get('retry-after')};
  };
  return f;
}

for(const [code,seconds] of Object.entries({
  RUNNER_BUSY:8,RUNNER_BUSY_LIVE:1,TIMEOUT:1,RUNNER_STARTING:60,IDEMPOTENCY_IN_PROGRESS:5,
  IDEMPOTENCY_UNAVAILABLE:5,QUEUE_TIMEOUT:2,RATE_LIMITED:60
}))test(`Worker: ${code}`,async t=>{
  const f=await fixture(t);
  let now=Date.now(),name='get_me';
  t.mock.method(Date,'now',()=>now);
  if(code==='RATE_LIMITED'){
    f.env.PROFILES='on';await f.call();
  }else if(code==='RUNNER_STARTING'){
    delete f.db.runner;f.db.waking={at:now};f.env.WAKE_WAIT_MS='0';
  }else if(code==='QUEUE_TIMEOUT'){
    name='write_binary';f.env.BRANCH_LOCK_WAIT_MS='2000';
    f.env.BRANCH_LOCKS={idFromName:n=>n,get:()=>({fetch:async()=>{now+=2000;return Response.json({granted:false})}})};
  }else if(code.startsWith('IDEMPOTENCY_')){
    name='create_issue';
    f.env.WRITE_RECEIPTS={idFromName:n=>n,get:()=>({fetch:async()=>code.endsWith('PROGRESS')
      ?Response.json({kind:'duplicate',owner:'a'.repeat(64),local:false}):new Response(null,{status:503})})};
  }else if(code==='RUNNER_BUSY_LIVE')f.forward=async()=>new Response(null,{status:502});
  else f.forward=async()=>new Response(null,{status:code==='TIMEOUT'?504:429,headers:{'retry-after':'8'}});
  const r=await f.call(name);
  if(code==='RUNNER_BUSY_LIVE')assert.match(r.msg.result.content[0].text,/the runner is up/);
  check(r.msg.result,r.header,code==='RUNNER_BUSY_LIVE'?'RUNNER_BUSY':code,seconds);
});

for(const composed of [false,true])test(`local RATE_LIMITED remaining window, composed=${composed}`,async t=>{
  _resetRate();
  t.mock.method(Math,'random',seeded(71));
  const key='local-rate-fixture-only',id=keyIdOf(key);
  const msg={id:1,method:'tools/call',params:{name:'server_info',arguments:{}}};
  const doc={connections:{[id]:normalizeProfile({calls_per_minute:1})},...(composed?{all:{}}:{})};
  const conn='http:'+id;
  assert.ok(decide(doc,conn,msg,{},100000).headers);
  const serve=()=>assert.fail('refused call reached runner');
  serve.localRules={decide:(c,m)=>decide(doc,c,m,{},142500)};
  const front=makeHttpFront({cfg:httpConfig({MCP_KEY:key,MCP_HTTP_PORT:'0'}),serve});
  let header,result;
  await front({url:'/mcp',method:'POST',headers:{authorization:'Bearer '+key},
    async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(msg))}},
    {writeHead(s,h){header=h['retry-after']},end(body){result=JSON.parse(body).result}});
  check(result,header,'RATE_LIMITED',18);
  assert.equal(result._meta.retry_after_s,18);
});

test('Worker adds missing jitter to an older runner without replacing metadata',async t=>{
  const f=await fixture(t);
  f.forward=async()=>Response.json({id:1,result:{isError:true,_meta:{other:1},
    content:[{type:'text',text:'QUEUE_FULL (retryable)\n{"retry_after_s":4}'}]}},{headers:{'retry-after':'4'}});
  const r=await f.call();
  check(r.msg.result,r.header,'QUEUE_FULL',4);
  assert.equal(r.msg.result._meta.other,1);
});

test('Worker profile pending keeps RPC error data and the 5 s header',async t=>{
  const f=await fixture(t);
  f.env.PROFILES='on';
  f.env.AUTH_GUARD={idFromName:n=>n,get:()=>({fetch:async(_,init)=>Response.json(
    JSON.parse(init.body).hot?{has:false,required:'2099-01-01T00:00:00.000Z'}:{value:null})})};
  const {msg,header}=await f.call();
  assert.equal(header,'5');
  assert.equal(msg.error.data.retry_after_s,5);
  const ms=msg.error.data._meta.retry_after_ms;
  assert.ok(Number.isInteger(ms)&&ms>=4000&&ms<=6000);
});

test('uncertain writes are not marked safe to retry',async t=>{
  const f=await fixture(t);
  f.forward=async()=>new Response(null,{status:504});
  const {msg,header}=await f.call('create_issue');
  assert.match(msg.result.content[0].text,/^OUTCOME_UNKNOWN/);
  assert.equal(header,null);
  assert.equal(msg.result._meta,undefined);
});
