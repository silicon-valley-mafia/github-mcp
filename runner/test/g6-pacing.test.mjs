import test from 'node:test';
import assert from 'node:assert/strict';
import {makeTokenPool} from '../token-pool.mjs';
import {runInternal,withCallContext} from '../call-context.mjs';
import {createHandler} from '../aggregator.mjs';
import {writeLane} from '../write-lane.mjs';

for(const bad of [Infinity,-Infinity,NaN])test(`S6a: ${bad} cooldown defaults to 60 seconds`,async()=>{
  let t=12345,wake;
  const lane=writeLane(()=>t,{setTimeout(fn,ms){wake={fn,ms}},clearTimeout(){}});
  lane.limit(bad);
  const job=lane.acquire('/git/blobs','POST',t+61000);
  assert.equal(wake.ms,60000);
  t+=wake.ms;wake.fn();await job;lane.release();
});

test('S6a: even an excessive cooldown ends at one hour, then strict mode applies',async()=>{
  let now=42,wake;
  const lane=writeLane(()=>now,{setTimeout(fn,ms){wake={fn,ms}},clearTimeout(){}});
  lane.limit(now+99_000_000);
  const first=lane.acquire('/git/blobs','POST',now+3_610_000);
  assert.equal(wake.ms,3_600_000);
  now+=wake.ms;wake.fn();await first;lane.release();
  const next=lane.acquire('/git/blobs','POST',now+5000);
  assert.equal(wake.ms,1000);
  now+=1000;wake.fn();await next;lane.release();
});

test('S6a: reject only waiter 501 and drain all 500 accepted writes exactly once',async()=>{
  const lane=writeLane(()=>0,{setTimeout(){},clearTimeout(){}});
  const enter=()=>lane.acquire('/git/blobs','POST',60_000);
  for(let i=0;i<6;i++)await enter();
  const started=[];
  const pending=Array.from({length:500},(_,id)=>enter().then(()=>{started.push(id);lane.release()}));
  await assert.rejects(enter(),e=>e.code==='QUEUE_TIMEOUT' && e.retry_after_s>0 && /retryable/.test(e.message));
  assert.deepEqual(started,[]);
  for(let i=0;i<6;i++)lane.release();
  await Promise.all(pending);
  assert.deepEqual(started,Array.from({length:500},(_,i)=>i));
  await enter();lane.release();
});

const api='https://api.github.com', repo=api+'/repos/o/r/', issues=repo+'issues', blob=repo+'git/blobs';
const post={method:'POST'};
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(){
  let time=100000,active=0,peak=0;
  const timers=new Map(),starts=[],reads=[];
  const f={starts,reads,peak:()=>peak,now:()=>time,advance:ms=>{time+=ms}};
  const pool=makeTokenPool({primary:'fixture',env:{TOKEN_RESERVE_SWITCH_AT:'off'},now:f.now,
    timers:{setTimeout(fn,ms){timers.set(fn,time+ms);return fn},clearTimeout(fn){timers.delete(fn)}},
    extras:{resolve:async({repo})=>repo==='other'?{token:'second',name:'other'}:null,noteReply(){}},
    fetchImpl:async(url,init)=>{
      if(!init.method||init.body?.includes('query {'))reads.push(time);
      else starts.push(time);
      peak=Math.max(peak,++active);
      try{
        if(f.reply)return await f.reply(url,init);
        await Promise.resolve();
        return Response.json({});
      }finally{active--}
    }});
  f.send=pool.fetch;
  f.drain=async()=>{
    for(let i=0;i<100;i++){
      await tick();
      if(!timers.size)return;
      const [fn,at]=[...timers].sort((a,b)=>a[1]-b[1])[0];
      time=Math.max(time,at);timers.delete(fn);fn();
    }
    assert.fail('queue did not drain');
  };
  f.limit=async(status=403,headers={'retry-after':'3'})=>{
    f.reply=()=>new Response('secondary rate limit',{status,headers});
    assert.equal((await f.send(issues,post)).status,status);
    f.reply=null;
    starts.length=0;peak=0;
  };
  return f;
}

for(const [kind,n] of [['git',100],['content',30],['strict',30]])test(`G6 ${kind}: ${n} writes, no drops`,async t=>{
  const f=fixture();
  if(kind==='strict')await f.limit();
  const calls=Array.from({length:n},(_,i)=>f.send(kind==='git'?blob:issues,post));
  await f.drain();
  const done=await Promise.all(calls);
  const times=f.starts.map(s=>s-100000);
  t.diagnostic(JSON.stringify({kind,times,peak:f.peak(),completed:done.length}));
  assert.equal(done.filter(r=>r.ok).length,n);
  assert.equal(f.peak(),kind==='strict'?1:6);
  assert.deepEqual(times,Array.from({length:n},(_,i)=>kind==='git'?0:
    kind==='content'?Math.max(0,i-19)*1000:3000+i*1000));
});

test('G6 120-file Git commit, uploads and edits bypass exhausted content credit',async()=>{
  const f=fixture();
  await Promise.all(Array.from({length:20},()=>f.send(issues,post)));
  const queued=f.send(issues,post);
  await Promise.all(Array.from({length:120},()=>f.send(blob,post)));
  for(const path of ['git/trees','git/commits','git/refs','releases/1/assets'])await f.send(repo+path,post);
  await f.send(issues+'/1',{method:'PATCH'});
  assert.equal(f.starts.length,145);
  assert.ok(f.starts.every(s=>s===100000));
  await f.drain();await queued;
  assert.equal(f.starts.at(-1),101000);
});

for(const status of [403,429])test(`G6 ${status}: cooldown, strict spacing, isolated credentials, reads and decay`,async()=>{
  const f=fixture(),wait=status===403?3000:7000;
  await f.limit(status,{'x-ratelimit-reset':'107',...(status===403?{'retry-after':'3'}:{})});
  const queued=[f.send(blob,post),f.send(api+'/graphql',{...post,body:JSON.stringify({query:'mutation { change }'})})];
  await f.send(api+'/repos/o/other/issues',post);
  await f.send(issues);
  await f.send(api+'/graphql',{...post,body:JSON.stringify({query:'query { viewer { login } }'})});
  assert.deepEqual(f.reads,[100000,100000]);
  assert.deepEqual(f.starts,[100000]);
  await f.drain();await Promise.all(queued);
  assert.deepEqual(f.starts,[100000,100000+wait,101000+wait]);
  f.advance(299000);
  await Promise.all([f.send(issues,post),f.send(issues,post)]);
  assert.deepEqual(f.starts.slice(-2),[400000+wait,400000+wait]);
});

test('G6 shutdown and housekeeping bypass a parked credential',async()=>{
  const f=fixture();await f.limit();
  for(const area of ['audit','logs','handover','housekeeping'])await runInternal(area,()=>f.send(issues,post));
  await f.send(issues,post,{maintenance:true});
  assert.deepEqual(f.starts,Array(5).fill(100000));
});

test('G6 deadline: reject before cooldown, never dispatch later',async()=>{
  const f=fixture();await f.limit();
  const invoke=withCallContext(()=>f.send(issues,post));
  await assert.rejects(invoke({headers:{'x-mcp-deadline-ms':'102000'}}),
    e=>e.code==='QUEUE_TIMEOUT'&&e.retry_after_s===3&&/retryable/.test(e.message));
  await f.drain();assert.deepEqual(f.starts,[]);
});

test('G6 deadline: blocked behind six active writes, expire before the caller',async()=>{
  const f=fixture();
  let release;
  const held=new Promise(r=>release=r);
  f.reply=()=>held;
  const busy=Array.from({length:6},()=>f.send(blob,post));
  await tick();
  const check=assert.rejects(f.send(blob,{...post,deadline:102000}),{code:'QUEUE_TIMEOUT'});
  await f.drain();await check;
  assert.equal(f.now(),101750);
  release(Response.json({}));await Promise.all(busy);
  assert.equal(f.starts.length,6);
});

test('G6 failed write is never replayed and the queue continues',async()=>{
  const f=fixture();
  f.reply=()=>{throw Error('offline')};
  await assert.rejects(f.send(issues,post),/offline/);
  f.reply=null;await f.send(issues,post);
  assert.deepEqual(f.starts,[100000,100000]);
});

test('G6 contents, comments, PRs and releases spend credit; cancelled waiters never run',async()=>{
  const f=fixture();
  for(let i=0;i<5;i++){
    await f.send(repo+'contents/file',{method:'PUT'});
    for(const path of ['issues/1/comments','pulls','releases'])await f.send(repo+path,post);
  }
  const controller=new AbortController();
  const refused=assert.rejects(f.send(issues,{...post,signal:controller.signal}),{code:'QUEUE_TIMEOUT'});
  await tick();controller.abort();await refused;
  const last=f.send(issues,post);
  await f.drain();await last;
  assert.equal(f.starts.length,21);
  assert.equal(f.starts.at(-1),101000);
});

test('G6 deadline reaches the MCP user with a retry header and structured hint',async()=>{
  const f=fixture();await f.limit();
  const handler=createHandler({runnerKey:'fixture',tools:{write_binary:()=>f.send(blob,post)}});
  const req={method:'POST',url:'/mcp',headers:{'x-runner-key':'fixture','x-mcp-deadline-ms':'101000'},
    async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({id:1,method:'tools/call',params:{name:'write_binary',arguments:{}}}))}};
  let headers,result;
  await withCallContext(handler.http)(req,{writeHead(s,h){headers=h},end(body){result=JSON.parse(body).result}});
  assert.equal(headers['retry-after'],'3');
  assert.equal(result._meta.retry_after_s,3);
  assert.ok(result._meta.retry_after_ms>=2400 && result._meta.retry_after_ms<=3600);
  assert.match(result.content[0].text,/^QUEUE_TIMEOUT \(retryable\)/);
  assert.deepEqual(f.starts,[]);
});

for(const read of [false,true])test(`G6 permission 403 on ${read?'read':'write'}: future reset is not a cooldown`,async()=>{
  const f=fixture();
  f.reply=()=>new Response(read?'No access':'Protected branch',{status:403,headers:{
    'x-ratelimit-remaining':'4000','x-ratelimit-reset':'3700'}});
  assert.equal((await f.send(issues,read?{}:post)).status,403);
  f.reply=null;
  f.starts.length=0;
  await Promise.all([f.send(blob,post),f.send(blob,post)]);
  assert.deepEqual(f.starts,[100000,100000]);
});

for(const path of ['repos/o/r/forks','user/repos','orgs/o/repos','repos/o/r/generate',
  'repos/o/r/issues/1/reactions','repos/o/r/releases/1/reactions'])test(`G6 content: ${path}`,async()=>{
  const f=fixture();
  const batch=Array.from({length:21},()=>f.send(api+'/'+path,post));
  await f.drain();await Promise.all(batch);
  assert.deepEqual(f.starts,[...Array(20).fill(100000),101000]);
});

test('G6 long call: a 120 s cooldown fits a 600 s caller budget',async()=>{
  const f=fixture();
  await f.limit(429,{'retry-after':'120'});
  const invoke=withCallContext(()=>f.send(blob,post));
  const pending=invoke({headers:{'x-mcp-deadline-ms':'700000'}});
  await Promise.all([f.drain(),pending]);
  assert.deepEqual(f.starts,[220000]);
});
