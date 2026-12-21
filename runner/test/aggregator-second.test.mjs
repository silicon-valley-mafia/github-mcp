import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createHandler,makeRemote,argStats} from '../aggregator.mjs';
import {makeCallOfficial,buildHandler} from '../server.mjs';
import {makeIdempotencyStore,withIdempotency} from '../idempotency.mjs';
import {withCallContext,callRequests,noteRequest,runWithContext} from '../call-context.mjs';
import {autoPage} from '../pager.mjs';
import {shapeReply,fitJson} from '../shaping.mjs';
import {makeGithubApi} from '../github-api.mjs';
const rpc=(id,result)=>({jsonrpc:'2.0',id,result});
const call=(name,id=1)=>({jsonrpc:'2.0',method:'tools/call',params:{name,arguments:{}},id});
const list=(m,names,nextCursor)=>rpc(m.id,{tools:names.map(name=>({name})),nextCursor});
const key='isolated-fixture-key-12345';
async function invoke(handler,msg,observe=()=>{}) {
  const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(msg))]),{url:'/mcp',method:'POST',headers:{'x-runner-key':key}});
  let body;await handler(req,{writeHead(){},end(s){observe(callRequests());body=JSON.parse(s);}});return body;
}

test('A07: bounded cursors, backoff and recovery without replacing good routes',async()=>{
  const {discovery,catalog}=await import('../discovery.mjs');
  let now=0,down=true,local=0;const state={};
  const routes=discovery({custom:new Map(),state,now:()=>now,local:async m=>{local++;return m.params.cursor?list(m,['second']):list(m,['one'],'more');},hosted:async m=>down?{id:m.id,error:{code:-1,message:'offline'}}:list(m,['one','remote'])});
  assert.deepEqual((await routes.get()).map(t=>t.name),['one','second']);assert.equal(state.incomplete,true);
  down=false;now=1100;await routes.get();await routes.idle();assert.equal(local,2);assert.equal(state.incomplete,false);assert.ok(state.remoteNames.has('remote'));
  now+=310000;down=true;await routes.get();await routes.idle();assert.equal(state.incomplete,true);assert.ok(state.remoteNames.has('remote'));
  await assert.rejects(catalog(m=>list(m,[m.id],'same'),'list'),/cursor/);
});
test('A08: concurrent cold calls share discovery independent of STRICT_ARGS',async()=>{
  const saved=argStats.mode;
  try {for(const mode of ['off','own','all']) {
    argStats.mode=mode;let lists=0,wrong=0;
    const h=createHandler({runnerKey:key,tools:{},callOfficialImpl:async(u,t,m)=>{if(m.method==='tools/list')return list(m,['local']);wrong++;return rpc(m.id,{});},remote:{call:async m=>{
      if(m.method==='tools/list'){lists++;await new Promise(r=>setImmediate(r));return list(m,['only_hosted']);}
      return rpc(m.id,{from:'hosted'});
    }}});
    const results=await Promise.all([1,2].map(id=>invoke(h.http,call('only_hosted',id))));
    assert.deepEqual(results.map(r=>r.result.from),['hosted','hosted']);assert.equal(wrong,0);assert.equal(lists,1);
  }} finally {argStats.mode=saved;}
});
test('A09/10: resolve once by tool, one shared handshake per identity',async()=>{
  let starts=0,notifications=0,calls=0;const picked=[];
  const remote=makeRemote({token:name=>{picked.push(name);return name==='list_copilot_spaces'?'primary':'reserve';},sourceName:()=> 'primary',fetchImpl:async(u,i)=>{
    const m=JSON.parse(i.body);
    if(m.method==='initialize'){starts++;await new Promise(r=>setImmediate(r));return Response.json(rpc(m.id,{}),{headers:{'mcp-session-id':'s'+starts}});}
    if(!m.id){notifications++;return new Response(null,{status:202});}
    calls++;assert.equal(notifications,starts);return Response.json(rpc(m.id,{ok:true}));
  }});
  await runWithContext({requests:{}},async()=>{
    await Promise.all([1,2].map(id=>remote.call(call('list_copilot_spaces',id))));
    assert.deepEqual(callRequests(),{'primary/mcp':2});
  });
  assert.deepEqual(picked,['list_copilot_spaces','list_copilot_spaces']);assert.equal(starts,1);assert.equal(calls,2);
  await remote.call(call('list_commits'));assert.equal(starts,2);assert.equal(calls,3);
});
test('A10: failed notification is not a usable session',async()=>{
  let starts=0;const remote=makeRemote({token:'fixture',fetchImpl:async(u,i)=>{const m=JSON.parse(i.body);if(m.method==='initialize'){starts++;return Response.json(rpc(m.id,{}));}return new Response('',{status:500});}});
  for(let n=0;n<2;n++)await assert.rejects(remote.call(call('list_commits')),/initialized notification/);
  assert.equal(starts,2);
});
test('A11/13: preserve page 2 and explicit size; partial page leaves a safety margin',async()=>{
  const tool={name:'list_commits',inputSchema:{properties:{page:{},perPage:{}}}};
  const run=async(data,perPage)=>autoPage({tool,args:{page:2,perPage,max_items:2,all_pages:true},cfg:{timeMs:1000},maxChars:10000,call:async a=>rpc(1,{content:[{type:'text',text:JSON.stringify(data(a))}]})});
  const r=await run(a=>[a.page,a.perPage],4);assert.deepEqual(JSON.parse(r.result.content[0].text).items,[2,4]);
  const def=await run(a=>[a.page,a.perPage],undefined);assert.deepEqual(JSON.parse(def.result.content[0].text).items,[2,100]);
  const p=await run(()=>['x'.repeat(4840),'y'.repeat(4840),'z'.repeat(4840)],4);
  assert.ok(p.result.content[0].text.length<=9744);assert.equal(JSON.parse(p.result.content[0].text)._auto_paging.next.page_offset,1);
});
test('A12/13: embedded and explicit paging agree, REST partial pages resume without gaps',async()=>{
  const seen=[];const rows=[1,2,3,4,5].map(id=>({id,body:'x'.repeat(6000)}));
  const api=makeGithubApi({env:{ALLOWED_OWNERS:'me'},maxChars:10000,gh:async(m,url)=>{
    const q=new URL(url,'https://example.org').searchParams;assert.ok(!q.has('mcp_page_offset'));
    const per=+q.get('per_page'),p=+q.get('page');seen.push([p,per]);return {status:200,data:rows.slice((p-1)*per,p*per)};
  }}).tools.github_api;
  const base={path:'/repos/me/r/issues',all_pages:true,max_items:1};
  const a=await api({...base,path:base.path+'?page=2&per_page=1'}), b=await api({...base,query:{page:2,per_page:1}});
  assert.deepEqual(a.data,b.data);assert.equal(a.data[0].id,2);assert.equal(a._auto_paging.next_page,3);
  let query={per_page:3};const ids=[];
  for(let i=0;i<5;i++) {
    const r=await api({...base,query});ids.push(...r.data.map(x=>x.id));assert.equal(r._auto_paging.items,r.data.length);
    assert.ok(JSON.stringify(r,null,1).length<=10000);query=r._auto_paging.next;
    if(r._auto_paging.complete)break;
  }
  assert.deepEqual(ids,[1,2,3,4,5]);
});
test('A13: minimal verbosity does not shorten opaque cursors',async()=>{
  const {slim}=await import('../verbosity.mjs');
  const v={_auto_paging:{complete:false,next:{after:'a'.repeat(1000)}}};
  assert.deepEqual(slim(v,'minimal'),v);
});
test('A14/15: valid multi-cut JSON and one shared text budget; unrelated structured data survives',()=>{
  const x='x'.repeat(12000);const result=fitJson({a:x,b:x,c:x,d:x},10000);
  assert.ok(result.info.cuts.length>=2);assert.ok(result.value);
  const structuredContent={receipt:'independent'};
  const shaped=shapeReply(rpc(1,{structuredContent,content:['a','b'].map(k=>({type:'text',text:JSON.stringify({[k]:'x'.repeat(9000)})}))}),'example',{enabled:true,maxChars:10000});
  assert.ok(shaped.result.content.reduce((n,c)=>n+c.text.length,0)<=10000);assert.deepEqual(shaped.result.structuredContent,structuredContent);
  for(const block of shaped.result.content.slice(0,2))assert.doesNotThrow(()=>JSON.parse(block.text));
});
test('A16: multiline SSE stops at matching ID before EOF; reject non-RPC errors',{timeout:3000},async()=>{
  let cancelled=false;
  const stream=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('data: {"id":9,"result":{}}\r\n\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":1,"result":{"ok":true}}\r\n\r\ndata: {"id":2,"result":{}}\n\n'));},cancel(){cancelled=true;}});
  const run=makeCallOfficial(async()=>new Response(stream,{headers:{'content-type':'text/event-stream'}}));
  const r=await run('fixture','fixture',call('get_me'));assert.equal(r.id,1);assert.ok(r.result.ok);assert.ok(cancelled);
  await assert.rejects(makeCallOfficial(async()=>Response.json({message:'bad'},{status:500}))('fixture','fixture',call('get_me')),/HTTP 500/);
});
test('A16: malformed wire response on a write remains unknown',async()=>{
  const r=await makeCallOfficial(async()=>Response.json({id:1,error:'invalid'}))('fixture','fixture',call('add_issue_comment'));
  assert.equal(r.result._meta.outcome_unknown,true);
});
test('A17: captured first execution records two calls and replay records none',async()=>{
  const counts=[];const handler=withIdempotency(withCallContext(async(req,res)=>{noteRequest('primary');noteRequest('primary');res.writeHead(200);res.end(JSON.stringify(rpc(1,{content:[]})));}),makeIdempotencyStore());
  const m=call('add_issue_comment');m.params.arguments.idempotency_key='sample';
  for(let i=0;i<2;i++)await invoke(handler,m,x=>counts.push(x.primary||0));assert.deepEqual(counts,[2,0]);
});
test('watchdog wiring uses only loopback, refreshes the catalog and signals restart after 3 bad probes',async t=>{
  const old=process.env.GMS_WATCH_DIR,dir=fs.mkdtempSync(path.join(os.tmpdir(),'watch-'));
  process.env.GMS_WATCH_DIR=dir;fs.writeFileSync(path.join(dir,'pid'),String(process.pid));
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;if(old===undefined)delete process.env.GMS_WATCH_DIR;else process.env.GMS_WATCH_DIR=old;fs.rmSync(dir,{force:true,recursive:true});});
  let fail=false;const gmsUrl='http://127.0.0.1:8082/';
  globalThis.fetch=async(url,init)=>{assert.equal(url,gmsUrl);assert.ok(init.signal);if(fail)throw Error('down');return Response.json(list(JSON.parse(init.body),['probe_tool']));};
  const h=buildHandler({runnerKey:key,token:'fixture',gmsUrl,gh:async()=>{},remote:null});t.after(h.downloads.close);
  h.state.officialTools=[{name:'old'}];await h.watchdog.tick();assert.equal(h.state.officialTools[0].name,'probe_tool');
  fail=true;for(let i=0;i<3;i++)await h.watchdog.tick();assert.ok(fs.existsSync(path.join(dir,'restart')));
  assert.match(fs.readFileSync(new URL('../run.sh',import.meta.url),'utf8'),/::error title=Official GitHub MCP unavailable::5 restarts exhausted/);
});

test('#548: local calls do not wait for a stalled hosted refresh',{timeout:2000},async t=>{
  let now=Date.now(),hosted=0,local=0,release;
  t.mock.method(Date,'now',()=>now);
  const h=createHandler({runnerKey:key,tools:{},callOfficialImpl:async(u,t,m)=>{
    if(m.method==='tools/list')return list(m,['list_commits']);
    local++;return rpc(m.id,{from:'local'});
  },remote:{call:async m=>{
    if(++hosted===1)return list(m,['only_hosted']);
    return new Promise(resolve=>{release=()=>resolve(list(m,['only_hosted']));});
  }}});
  try {
    await invoke(h.http,call('list_commits'));
    now+=301000;
    for(const id of [2,3])assert.equal((await invoke(h.http,call('list_commits',id))).result.from,'local');
    assert.equal(local,3);assert.equal(hosted,2);
  } finally {release?.();}
});
for(const status of [400,404]) {
  for(const scenario of ['read','read twice refused','write']) {
    test(`#548: hosted ${status} ${scenario} respects the replay boundary`,async()=>{
      const sent=[];let starts=0;
      const remote=makeRemote({token:'fixture',fetchImpl:async(u,i)=>{
        const m=JSON.parse(i.body);
        if(m.method==='initialize')return Response.json(rpc(m.id,{}),{headers:{'mcp-session-id':'s'+(++starts)}});
        if(!m.id)return new Response(null,{status:202});
        sent.push(i.headers['mcp-session-id']);
        if(sent.length===1 || (scenario==='read twice refused' && sent.length===2))return new Response('opaque refusal',{status});
        return Response.json(rpc(m.id,{ok:true,content:[]}));
      }});
      const name=scenario==='write'?'add_issue_comment':'list_commits';
      const first=await remote.call(call(name));
      if(scenario==='read')assert.ok(first.result.ok);
      else assert.equal(first.result.isError,true);
      assert.deepEqual(sent,scenario==='write'?['s1']:['s1','s2']);
      assert.equal(starts,sent.length);
      assert.ok((await remote.call(call(name,2))).result.ok);
      assert.equal(sent.at(-1),scenario==='read twice refused'?'s3':'s2');
    });
  }
}
