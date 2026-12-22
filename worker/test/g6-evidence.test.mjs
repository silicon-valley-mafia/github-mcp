import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import worker,{_resetMemory,WakeLock,AuthGuard} from '../src/index.js';
import {keyId,_resetRate} from '../src/profiles.js';
import {makeQueue,queueConfig,withQueue} from '../../runner/queue.mjs';
import {meter,aggregate,publish} from './g6-meter.mjs';

const budget=JSON.parse(readFileSync(new URL('./g6-evidence.json',import.meta.url)));
const N=200, POLLS=12, POLL_MS=80, SLOTS=5, WAITING=180, SERVICE_MS=25;
const key='g6-fixture-client-only';
const runner={gen:'fixture',run_id:'7',url:'https://fixture-only.trycloudflare.com',caps:['unwrap']};
const call=(id,name='get_me',args={})=>({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}});
const request=body=>new Request('https://worker.invalid/mcp',{method:'POST',
  headers:{authorization:`Bearer ${key}`,'content-type':'application/json','content-length':String(Buffer.byteLength(body))},body});
const ms=since=>Math.ceil(performance.now()-since);

function limitsFor(platform) {
  const limits={...budget.limits};
  // Hosted Windows CPU deltas jump in coarse ticks (job 157415090686).
  // Only Linux has a calibrated timing baseline. Counts always gate.
  if(platform==='linux'){
    for(const [field,factor] of Object.entries(budget.multipliers))
      limits[field]=budget.measured[field].map(value=>factor*value);
  }
  return limits;
}

test('G6: Ubuntu timing guards never apply to Windows; storage budgets stay strict',()=>{
  assert.deepEqual(limitsFor('win32'),budget.limits);
  assert.deepEqual(limitsFor('darwin'),budget.limits);
  assert.deepEqual(limitsFor('linux'),{...budget.limits,cpuUs:[3985,14065,81790],
    queueMs:[1353,2715,2862],elapsedMs:[4836,6246,6399]});
});

async function fixture(t,{cold=false,rate=null}={}) {
  _resetMemory(); _resetRate();
  const cpu=meter(), pending=[],storage=new Map(),db=new Map(),audit=[];
  const save=(k,v)=>db.set(k,JSON.stringify(v));
  const counts={dispatches:0,polls:0,forwarded:0,auditPosts:0,events:0};
  const ops={kvReads:0,kvWrites:0,doRequests:0};
  const lock=new WakeLock({storage:{
    get:k=>storage.get(k),put:(k,v)=>storage.set(k,v),delete:k=>storage.delete(k)
  }});
  function count(field) {
    ops[field]++;
    const row=cpu.current();
    if(row)row[field]++;
  }
  const env={
    MCP_KEY:key,RUNNER_KEY:'g6-fixture-runner-only',GH_REPO:'fixture/source',MCP_GH_PAT:'fixture',
    RUNNER_STUCK_MIN:'off',TOOL_LISTING:'full',AUDIT:rate?'on':'off',
    WAKE_WAIT_MS:'15000',WAKE_POLL_MS:String(POLL_MS),QUEUE_SHARE_MAX:'100',
    STATE:{
      async get(k,o) {
        count('kvReads');
        // A missing runner on the initial lookup triggers dispatch. Only
        // subsequent reads are polls. Simulate an external registration.
        if(cold && k==='runner' && counts.dispatches && !db.has(k) && ++counts.polls===POLLS) {
          save(k,{...runner,at:Date.now()});
          storage.set('reg',runner);
        }
        const value=db.get(k)??null;
        return (o?.type||o)==='json'?JSON.parse(value):value;
      },
      async put(k,v){count('kvWrites');db.set(k,v)},
      async delete(k){count('kvWrites');db.delete(k)},
      async list(){count('kvReads');return {keys:[],list_complete:true}}
    },
    AUTH_GUARD:{idFromName:k=>k,get:()=>({fetch:async()=>{
      count('doRequests');return Response.json({has:false,value:null});
    }})},
    WAKE_LOCK:{idFromName:k=>k,get:()=>({fetch:(url,init)=>{
      count('doRequests');return cpu.outside(()=>lock.fetch(new Request(url,init)));
    }})}
  };
  save('profiles',{version:1,seeded:true,updated_at:new Date().toISOString(),
    connections:{[await keyId(key)]:{tier:'full',enabled:true,calls_per_minute:rate}}});
  save('tools',{hash:'g6',tools:[{name:'get_me'},{name:'upload_chunk'}]});
  if(!cold)save('runner',{...runner,at:Date.now()});
  let route;
  t.mock.method(globalThis,'fetch',(url,init)=>cpu.outside(async()=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/dispatches')){counts.dispatches++;return new Response(null,{status:204})}
    if(path==='/audit'){
      counts.auditPosts++;
      const events=JSON.parse(init.body).events;
      counts.events+=events.length;
      audit.push(...events);
      return Response.json({ok:true});
    }
    if(path!=='/mcp')throw Error('unexpected fixture route');
    counts.forwarded++;
    if(route)return route(init);
    return Response.json({jsonrpc:'2.0',id:JSON.parse(init.body).id,result:{content:[]}});
  }));
  const ctx={waitUntil:p=>pending.push(p)};
  return {cpu,counts,ops,audit,env,db,route:fn=>{route=fn},send:req=>worker.fetch(req,env,ctx),
    async drain(){while(pending.length)await Promise.all(pending.splice(0))}};
}

test('G6 slice 9: twenty expired known-ID reads with the same live AuthGuard revision',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const f=await fixture(t);
  const storage=new Map();
  const guard=new AuthGuard({storage:{get:k=>storage.get(k),put:(k,v)=>storage.set(k,v)}},{});
  const stub={fetch:(u,init)=>guard.fetch(new Request(u,init))};
  const text=f.db.get('profiles');
  await stub.fetch('https://guard.invalid/',{method:'POST',body:JSON.stringify({op:'doc_put',name:'profiles',text})});
  let reads=0,checks=0;
  const get=f.env.STATE.get;
  f.env.STATE.get=async(k,o)=>{if(k==='profiles')reads++;return get(k,o)};
  f.env.AUTH_GUARD.get=()=>({fetch:(u,init)=>{
    if(JSON.parse(init.body).op==='doc_get')checks++;
    f.ops.doRequests++;
    return stub.fetch(u,init);
  }});
  async function send(i){
    const r=await f.send(request(JSON.stringify(call(i))));
    assert.equal(r.status,200);
    assert.equal((await r.json()).id,i);
    await f.drain();
  }
  await send(0);
  assert.equal(reads,1);
  reads=checks=0;
  const before={...f.ops};
  for(let i=1;i<=20;i++){now+=5000;await send(i)}
  const result={calls:20,profileReads:reads,checks,allReads:f.ops.kvReads-before.kvReads,
    writes:f.ops.kvWrites-before.kvWrites,doRequests:f.ops.doRequests-before.doRequests};
  t.diagnostic(JSON.stringify(result));
  assert.equal(f.counts.forwarded,21);
  assert.equal(checks,20);
  assert.equal(result.writes,0);
  assert.equal(reads,0);
});

function retry(response,msg,code) {
  const text=msg.result?.content?.[0]?.text;
  if(!msg.result?.isError || !text?.startsWith(code+' '))return false;
  const seconds=JSON.parse(text.split('\n').at(-1)).retry_after_s;
  return Number.isInteger(seconds) && seconds>=1 && seconds<=120 && response.headers.get('retry-after')===String(seconds);
}

test('G6: one cold 200-call burst, late registration, deep queue and exact outcomes',{timeout:45000},async t=>{
  const f=await fixture(t,{cold:true});
  const attempt=id=>({id,cpuUs:0,slices:0,kvReads:0,kvWrites:0,doRequests:0,
    queueMs:null,elapsedMs:null,forwarded:0,executions:0,outcome:'missing'});
  const rows=Array.from({length:N},(_,id)=>attempt(id));
  const current=rows.slice(), retries=[];
  const bodies=rows.map(r=>JSON.stringify(call(r.id)));
  const q=makeQueue(queueConfig({QUEUE:'on',QUEUE_CONCURRENCY:String(SLOTS),
    QUEUE_MAX_PENDING:String(WAITING),QUEUE_SHARE_MAX:'100'}));
  // Hold the first wave until all callers have reached admission. This
  // makes the full-queue boundary independent of the test host's speed.
  let release;
  const gate=new Promise(resolve=>{release=resolve});
  f.route(async init=>{
    const row=current[JSON.parse(init.body).id];
    row.forwarded++;
    let response;
    const handle=withQueue(async(req,res)=>{
      const parts=[];
      for await(const part of req)parts.push(part);
      const msg=JSON.parse(Buffer.concat(parts));
      current[msg.id].executions++;
      await gate;
      await delay(SERVICE_MS);
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:`done:${msg.id}`}]}}));
    },{...q,async run(k,fn,...args){
      const start=performance.now();
      try{return await q.run(k,()=>{row.queueMs=ms(start);return fn()},...args)}
      finally{row.queueMs??=ms(start)}
    }});
    let status,headers;
    await handle({method:'POST',url:'/mcp',headers:Object.fromEntries(new Headers(init.headers)),
      async *[Symbol.asyncIterator](){yield Buffer.from(init.body)}},{
      writeHead(s,h){status=s;headers=h},end(body){response=new Response(body,{status,headers})}
    });
    return response;
  });
  async function invoke(row) {
    const req=request(bodies[row.id]);
    const start=performance.now();
    const res=await f.cpu.worker(row,()=>f.send(req));
    row.elapsedMs=ms(start);
    const msg=await res.json();
    if(res.status!==200 || msg.id!==row.id || msg.error)return;
    if(retry(res,msg,'QUEUE_FULL'))row.outcome='QUEUE_FULL';
    else if(!msg.result?.isError && msg.result?.content?.[0]?.text===`done:${row.id}`)row.outcome='completed';
  }
  let first;
  f.cpu.enable();
  try {
    const calls=Promise.allSettled(rows.map(invoke));
    const deadline=performance.now()+16000;
    while(performance.now()<deadline) {
      const s=q.stats();
      if(s.started+s.waiting+s.refused_full>=N)break;
      await delay(5);
    }
    release();
    await calls;
    await f.drain();
    first={...f.counts,...q.stats()};
    // Keep the initial distribution intact. Only retry verified refusals
    // after the original queue has drained, with a fresh body and the same ID.
    if(!first.waiting && !first.running){
      for(const row of rows)if(row.outcome==='QUEUE_FULL' && row.executions===0){
        current[row.id]=attempt(row.id);
        retries.push(current[row.id]);
      }
      await Promise.allSettled(retries.map(invoke));
      await f.drain();
    }
  } finally {release();f.cpu.disable()}
  const stats=q.stats(),counts={...f.counts,peakWaiting:first.max_waiting,
    completed:rows.filter(r=>r.outcome==='completed').length,
    refused:rows.filter(r=>r.outcome==='QUEUE_FULL').length,
    retried:retries.length,retryCompleted:retries.filter(r=>r.outcome==='completed').length,
    finalCompleted:current.filter(r=>r.outcome==='completed').length,
    lost:current.filter(r=>r.outcome!=='completed' || !r.executions).length,
    duplicated:rows.filter(r=>{
      const last=current[r.id];
      return r.executions+(last===r?0:last.executions)>1 || r.forwarded>1 || last.forwarded>1;
    }).length};
  const summary=aggregate(rows),limits=limitsFor(process.platform),violations=[];
  for(const field of Object.keys(limits)){
    const values=summary[field];
    for(const [i,p] of ['p50','p95','max'].entries())
      if(values[p]>limits[field][i])violations.push(`${field}.${p} ${values[p]} > ${limits[field][i]}`);
  }
  for(const [k,v] of Object.entries(f.ops)){
    const attributed=summary[k].total+retries.reduce((sum,r)=>sum+r[k],0);
    if(v!==attributed || v>budget.totals[k])violations.push(`${k} total ${v}, attributed ${attributed}, limit ${budget.totals[k]}`);
  }
  if(counts.lost || counts.duplicated || first.forwarded!==200 || counts.completed!==185 ||
     counts.refused!==15 || first.finished!==185 || first.refused_full!==15 || first.waiting || first.running ||
     counts.retried!==15 || counts.retryCompleted!==15 || counts.finalCompleted!==200 || counts.forwarded!==215 ||
     stats.finished!==200 || stats.refused_full!==15 || stats.waiting || stats.running ||
     counts.peakWaiting!==180 || counts.dispatches!==1 || counts.polls!==12 ||
     [...rows,...retries].some(r=>r.forwarded!==1 || r.executions!==Number(r.outcome==='completed') ||
       r.queueMs===null || r.slices<2 || !Number.isFinite(r.cpuUs) || r.cpuUs<0))
    violations.push('execution, measurement or cold-start invariant failed');
  publish({schema:2,baseline:budget.base,cpuSource:f.cpu.source,node:process.version,platform:process.platform,
    scenario:{calls:N,pollMs:POLL_MS,slots:SLOTS,serviceMs:SERVICE_MS,maxPending:WAITING},
    counts,summary,limits,totals:f.ops,totalLimits:budget.totals,violations,rows,retries});
  assert.equal(counts.lost,0);
  assert.equal(counts.duplicated,0);
  assert.equal(counts.retryCompleted,15);
  assert.ok(current.every(row=>row.outcome==='completed' && row.executions===1));
  assert.deepEqual(violations,[]);
});

test('G6: 100 tools/list misses across memo windows sort once per revision',async t=>{
  const f=await fixture(t);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const sort=Array.prototype.sort;
  let sorts=0,first;
  t.after(()=>{Array.prototype.sort=sort});
  Array.prototype.sort=function(...args){
    if(this.some(v=>v?.name==='wake_runner'))sorts++;
    return sort.apply(this,args);
  };
  const body=JSON.stringify({jsonrpc:'2.0',id:7,method:'tools/list',params:{}});
  for(let i=0;i<100;i++){
    now+=30000;
    const r=await f.send(request(body));
    const bytes=Buffer.from(await r.arrayBuffer());
    if(!i){
      first=bytes;
      assert.deepEqual(JSON.parse(bytes).result.tools.map(t=>t.name),['get_me','upload_chunk','wake_runner']);
    }else assert.ok(bytes.equals(first));
  }
  await f.drain();
  t.diagnostic(JSON.stringify({sorts,lists:100,...f.ops}));
  assert.equal(sorts,1);
  assert.equal(f.ops.kvWrites,0);
});

test('G6: 100 tools/list responses are byte-identical with one result serialization',async t=>{
  const f=await fixture(t);
  const fixed=Date.now();
  t.mock.method(Date,'now',()=>fixed); // do not straddle a list memo bucket
  const body=JSON.stringify({jsonrpc:'2.0',id:7,method:'tools/list',params:{}});
  const stringify=JSON.stringify;
  let serializations=0;
  t.mock.method(JSON,'stringify',(value,...rest)=>{
    if(Array.isArray(value?.tools)||Array.isArray(value?.result?.tools))serializations++;
    return stringify(value,...rest);
  });
  let first;
  for(let i=0;i<100;i++){
    const r=await f.send(request(body));
    assert.equal(r.status,200);
    const bytes=Buffer.from(await r.arrayBuffer());
    if(i===0){
      first=bytes;
      assert.ok(JSON.parse(bytes).result.tools.some(tool=>tool.name==='get_me'));
    }else assert.ok(first.equals(bytes),`reply ${i} changed`);
  }
  await f.drain();
  assert.equal(serializations,1);
  assert.equal(f.counts.forwarded,0);
});

for(const mib of [1,2])for(const wrapped of [false,true]){
  test(`G6: ${mib} MiB ${wrapped?'wrapped':'plain'} body parsed once, forwarded byte-for-byte`,async t=>{
    const f=await fixture(t);
    const args={seq:0,data_base64:''};
    const msg=wrapped ? call(11,'github',{tool:'upload_chunk',arguments:args}) : call(11,'upload_chunk',args);
    const size=mib*1048576;
    const space=size-Buffer.byteLength(JSON.stringify(msg));
    args.data_base64='A'.repeat(space-space%4);
    const body=JSON.stringify(msg)+' '.repeat(space%4);
    assert.equal(Buffer.byteLength(body),size);
    const req=request(body);
    let match=false;
    f.route(init=>{
      match=init.body===body && (new Headers(init.headers).get('x-mcp-unwrap')==='1')===wrapped;
      return Response.json({jsonrpc:'2.0',id:11,result:{content:[]}});
    });
    const parse=JSON.parse,stringify=JSON.stringify;
    const actual={parses:0,parsedBytes:0,serializations:0,serializedBytes:0};
    t.mock.method(JSON,'parse',(text,...rest)=>{
      if(text?.length>=size/2){actual.parses++;actual.parsedBytes+=Buffer.byteLength(text)}
      return parse(text,...rest);
    });
    t.mock.method(JSON,'stringify',(v,...rest)=>{
      const text=stringify(v,...rest);
      if(text?.length>=size/2){actual.serializations++;actual.serializedBytes+=Buffer.byteLength(text)}
      return text;
    });
    const res=await f.send(req);
    await f.drain();
    assert.equal(res.status,200);
    assert.ok((await res.json()).result && match);
    assert.equal(f.counts.forwarded,1);
    t.diagnostic(JSON.stringify(actual));
    assert.deepEqual(actual,{parses:1,parsedBytes:size,serializations:0,serializedBytes:0});
  });
}

test('G6: 100 real rate refusals report retry hints, deliver every audit event, then recover',async t=>{
  const f=await fixture(t,{rate:1});
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const run=async id=>{
    const r=await f.send(request(JSON.stringify(call(id,'get_me',{branch:`rate-${id}`}))));
    const msg=await r.json();
    assert.equal(r.status,200);
    assert.equal(msg.id,id);
    return {r,msg};
  };
  assert.ok(!(await run(0)).msg.result.isError);
  const blocked=await Promise.all(Array.from({length:100},(_,i)=>run(i+1)));
  for(const {r,msg} of blocked){
    assert.ok(retry(r,msg,'RATE_LIMITED'));
    assert.equal(r.headers.get('retry-after'),'60');
  }
  await f.drain();
  assert.equal(f.counts.forwarded,1);
  assert.equal(f.counts.events,100);
  assert.ok(f.counts.auditPosts<=6);
  assert.ok(f.audit.every(e=>e.decision==='rate' && e.code==='rate_limited'));
  assert.deepEqual(new Set(f.audit.map(e=>e.branch)),new Set(Array.from({length:100},(_,i)=>`rate-${i+1}`)));
  now+=60001;
  assert.ok(!(await run(101)).msg.result.isError);
  await f.drain();
  assert.equal(f.counts.forwarded,2);
});
