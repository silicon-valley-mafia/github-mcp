import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import worker,{_resetMemory,WakeLock} from '../src/index.js';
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
  return {cpu,counts,ops,audit,route:fn=>{route=fn},send:req=>worker.fetch(req,env,ctx),
    async drain(){while(pending.length)await Promise.all(pending.splice(0))}};
}

function retry(response,msg,code) {
  const text=msg.result?.content?.[0]?.text;
  if(!msg.result?.isError || !text?.startsWith(code+' '))return false;
  const seconds=JSON.parse(text.split('\n').at(-1)).retry_after_s;
  return Number.isInteger(seconds) && seconds>=1 && seconds<=120 && response.headers.get('retry-after')===String(seconds);
}

test('G6: one cold 200-call burst, late registration, deep queue and exact outcomes',{timeout:45000},async t=>{
  const f=await fixture(t,{cold:true});
  const rows=Array.from({length:N},(_,id)=>({id,cpuUs:0,slices:0,kvReads:0,kvWrites:0,doRequests:0,
    queueMs:null,elapsedMs:null,forwarded:0,executions:0,outcome:'missing'}));
  const requests=rows.map(r=>request(JSON.stringify(call(r.id))));
  const q=makeQueue(queueConfig({QUEUE:'on',QUEUE_CONCURRENCY:String(SLOTS),
    QUEUE_MAX_PENDING:String(WAITING),QUEUE_SHARE_MAX:'100'}));
  // Hold the first wave until all callers have reached admission. This
  // makes the full-queue boundary independent of the test host's speed.
  let release;
  const gate=new Promise(resolve=>{release=resolve});
  f.route(async init=>{
    const row=rows[JSON.parse(init.body).id];
    row.forwarded++;
    let response;
    const handle=withQueue(async(req,res)=>{
      const parts=[];
      for await(const part of req)parts.push(part);
      const msg=JSON.parse(Buffer.concat(parts));
      rows[msg.id].executions++;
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
    const start=performance.now();
    const res=await f.cpu.worker(row,()=>f.send(requests[row.id]));
    row.elapsedMs=ms(start);
    const msg=await res.json();
    if(res.status!==200 || msg.id!==row.id || msg.error)return;
    if(retry(res,msg,'QUEUE_FULL'))row.outcome='QUEUE_FULL';
    else if(!msg.result?.isError && msg.result?.content?.[0]?.text===`done:${row.id}`)row.outcome='completed';
  }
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
  } finally {release();f.cpu.disable()}
  const stats=q.stats(),counts={...f.counts,peakWaiting:stats.max_waiting,
    completed:rows.filter(r=>r.outcome==='completed').length,
    refused:rows.filter(r=>r.outcome==='QUEUE_FULL').length,
    lost:rows.filter(r=>r.outcome==='missing'||(r.outcome==='completed' && !r.executions)).length,
    duplicated:rows.filter(r=>r.executions>1 || r.forwarded>1).length};
  const summary=aggregate(rows),limits={...budget.limits},violations=[];
  if(f.cpu.source==='process.cpuUsage')limits.cpuUs=budget.processCpuUs;
  // The deploy.yml test job runs on Ubuntu. Timer quantum and CPU accounting
  // differ across the additional macOS/Windows local-mode matrix jobs.
  const timingGate=process.platform==='linux';
  for(const [field,values] of Object.entries(summary)){
    if(!timingGate && !(field in f.ops))continue;
    for(const [i,p] of ['p50','p95','max'].entries())
      if(values[p]>limits[field][i])violations.push(`${field}.${p} ${values[p]} > ${limits[field][i]}`);
  }
  for(const [k,v] of Object.entries(f.ops)){
    if(v!==summary[k].total || v>budget.totals[k])violations.push(`${k} total ${v}, attributed ${summary[k].total}, limit ${budget.totals[k]}`);
  }
  if(counts.lost || counts.duplicated || counts.forwarded!==N || counts.completed!==SLOTS+WAITING ||
     counts.refused!==N-SLOTS-WAITING || stats.finished!==counts.completed || stats.refused_full!==counts.refused ||
     stats.waiting || stats.running || counts.peakWaiting!==WAITING || counts.dispatches!==1 || counts.polls!==POLLS ||
     summary.cpuUs.total<=0 || rows.some(r=>r.forwarded!==1 || r.executions!==Number(r.outcome==='completed') ||
       r.queueMs===null || r.slices<2 || r.cpuUs<0))
    violations.push('execution, measurement or cold-start invariant failed');
  publish({schema:1,baseline:budget.base,cpuSource:f.cpu.source,node:process.version,
    scenario:{calls:N,pollMs:POLL_MS,slots:SLOTS,serviceMs:SERVICE_MS,maxPending:WAITING},
    counts,summary,limits,totalLimits:budget.totals,timingGate,violations,rows});
  assert.equal(counts.lost,0);
  assert.equal(counts.duplicated,0);
  assert.deepEqual(violations,[]);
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
