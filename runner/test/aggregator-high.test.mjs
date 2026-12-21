import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {autoPage} from '../pager.mjs';
import {callWithRefRetry} from '../ref-retry.mjs';
import {makeCallOfficial} from '../server.mjs';
import {createHandler,makeRemote} from '../aggregator.mjs';
import {makeIdempotencyStore,withIdempotency} from '../idempotency.mjs';
import {makeShaper,shapeText} from '../shaping.mjs';
import {makeUrlTools} from '../url-tools.mjs';
import {makeMemoryGuard} from '../memory-guard.mjs';

const reply = (v,isError=false) => ({jsonrpc:'2.0',id:1,result:{isError,content:[{type:'text',text:typeof v==='string'?v:JSON.stringify(v)}]}});
const parse = r => JSON.parse(r.result.content[0].text);
const msg = name => ({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{}}});

test('A-01: mixed PR schema reads all files and resumes at page 3; only review threads use cursors',async()=>{
  const tool={name:'pull_request_read',inputSchema:{properties:{page:{},after:{},perPage:{}}}};
  const files=['one','two','three'];
  const run=async(args,call)=>parse(await autoPage({tool,args:{method:'get_files',all_pages:true,perPage:1,...args},cfg:{timeMs:40000},call:call|| (async a=>reply(files.slice(a.page-1,a.page)))}));
  const full=await run({});assert.deepEqual(full.items,files);assert.equal(full._auto_paging.complete,true);
  const first=await run({max_items:2});assert.deepEqual(first.items,files.slice(0,2));
  assert.deepEqual(first._auto_paging.next,{page:3,perPage:1});
  assert.deepEqual((await run(first._auto_paging.next)).items,['three']);
  const over=parse(await autoPage({tool,args:{method:'get_files',perPage:3,all_pages:true},cfg:{timeMs:40000},maxChars:10000,call:async()=>reply(['a'.repeat(6000),'b'.repeat(6000)])}));
  assert.equal(over._auto_paging.complete,false);assert.equal(over._auto_paging.items,1);assert.equal(over._auto_paging.next.page,1);
  assert.equal(over._auto_paging.next.page_offset,1);assert.deepEqual(over.items,['a'.repeat(6000)]);
  const reviews={method:'get_review_comments'};
  const threads=await run(reviews,async a=>reply({threads:[a.after||'a'],pageInfo:{hasNextPage:!a.after,endCursor:a.after?null:'b'}}));
  assert.deepEqual(threads.threads,['a','b']);
  const missing=await run(reviews,async()=>reply({threads:[1]}));
  assert.equal(missing._auto_paging.complete,false);assert.match(missing._auto_paging.error,/pageInfo/);
});

test('A-02: no replay on ambiguous ref failures and only count actual recovery',async()=>{
  const race='failed to update reference: Update is not a fast forward';
  for(const reason of ['failed to update reference: 502 Bad Gateway','reference update failed',race+' (timeout)']) {
    let calls=0;
    const result=await callWithRefRetry(async()=>{calls++;return reply(reason,true);},msg('push_files'),{tries:4,sleep:async()=>{}});
    assert.equal(calls,1);assert.equal(result.result._meta.outcome_unknown,true);
  }
  const stats={retried:0,recovered:0,gave_up:0};
  await callWithRefRetry(async()=>reply(stats.retried?'validation failed':race,true),msg('push_files'),{tries:4,stats,sleep:async()=>{}});
  assert.equal(stats.retried,1);assert.equal(stats.recovered,0);
});

function keyed(options,name) {
  const runnerKey='fixture-only-key-123456';
  const h=createHandler({runnerKey,tools:{},...options});
  h.state.officialTools=[{name,inputSchema:{properties:{}}}];
  if(options.remote)h.state.remoteNames.add(name);
  const request=withIdempotency(h.http,makeIdempotencyStore());
  return async()=>{
    const m=msg(name);m.params.arguments.idempotency_key='same';
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(m))]),{method:'POST',url:'/mcp',headers:{'x-runner-key':runnerKey}});
    let body='';await request(req,{writeHead(){},end(s){body+=s;}});
    return JSON.parse(body).result;
  };
}

test('A-03: malformed 200 and lost body after dispatch leave a tombstone on both routes',async()=>{
  for(const hosted of [false,true])for(const fault of ['bad JSON','terminated','5xx','wrong id']) {
    let effects=0;
    const fetchImpl=async(url,init)=>{
      const m=JSON.parse(init.body);
      if(m.method==='initialize')return Response.json({jsonrpc:'2.0',id:m.id,result:{}});
      if(m.method==='notifications/initialized')return new Response(null,{status:202});
      effects++;
      if(fault==='terminated')return {status:200,text:async()=>{throw Error('terminated');}};
      if(fault==='wrong id')return Response.json({...reply('ok'),id:9});
      return new Response('not json',{status:fault==='5xx'?502:200});
    };
    const call=keyed(hosted?{remote:makeRemote({token:'fixture',fetchImpl})}:{callOfficialImpl:makeCallOfficial(fetchImpl)},'add_issue_comment');
    const first=await call();assert.equal(first.isError,true);assert.equal(first._meta.outcome_unknown,true);
    assert.match((await call()).content[0].text,/IDEMPOTENCY_OUTCOME_UNKNOWN/);assert.equal(effects,1);
  }
  let sent=0;
  await assert.rejects(makeCallOfficial(async()=>{sent++;})('local',()=>{throw Error('before dispatch');},msg('add_issue_comment')),/before dispatch/);
  assert.equal(sent,0);
});

test('A-02: same-key gateway error cannot dispatch push_files twice',async()=>{
  let attempts=0;
  const call=keyed({callOfficialImpl:async()=>{attempts++;return reply('failed to update reference: 502 Bad Gateway',true);}},'push_files');
  assert.equal((await call())._meta.outcome_unknown,true);
  assert.match((await call()).content[0].text,/IDEMPOTENCY_OUTCOME_UNKNOWN/);
  assert.equal(attempts,1);
});

test('A-04: four peer strings cannot erase a failed operation, receipt or continuation',async()=>{
  const x='x'.repeat(12000), raw={a:x,b:x,c:x,d:x,failed:true,status:'failed',error:'disk',commit:'abc',receipt:{id:42},next_offset:900};
  const shaper=makeShaper({enabled:true,maxChars:10000});
  const call=keyed({tools:{append_text:async()=>raw},shapeResult:shaper.object},'append_text');
  const r=await call();assert.equal(r.isError,true);
  for(const value of [JSON.parse(r.content[0].text),JSON.parse(shapeText(JSON.stringify(raw),10000).text)]){
    assert.equal(value.failed,true);assert.equal(value.error,'disk');assert.equal(value.next_offset,900);assert.equal(value.receipt.id,42);assert.equal(value.commit,'abc');
  }
  const good=shaper.tools({append_text:async()=>({a:x,b:x,c:x,d:x,written:true,commit:'abc'})});
  const result=await good.append_text({});assert.equal(result.commit,'abc');assert.equal(result.written,true);
  assert.doesNotMatch(JSON.stringify(result),/Nothing was changed/);
});

test('A-05: bounded protocol failures request a restart; new generation refreshes discovery, no write replay',async()=>{
  const {officialHealth}=await import('../official-health.mjs');
  let generation=1, healthy=true, restarts=0;
  const h=createHandler({tools:{}});h.state.officialTools=[{name:'old'},{name:'hosted'}];h.state.remoteNames.add('hosted');
  const watch=officialHealth({generation:()=>generation,probe:async signal=>{assert.ok(signal instanceof AbortSignal);if(!healthy)throw Error('down');return [{name:'local'+generation}];},refresh:h.refreshDiscovery,requestRestart:()=>restarts++});
  await watch.tick();healthy=false;await watch.tick();assert.equal(watch.stats().degraded,true);
  await watch.tick();assert.equal(restarts,0);await watch.tick();assert.equal(restarts,1);
  generation++;healthy=true;await watch.tick();assert.equal(watch.stats().degraded,false);
  assert.deepEqual(h.state.officialTools.map(t=>t.name),['local2','hosted']);
});

test('A-05: dead child restarts only the official server with its working flags', {skip:process.platform==='win32'},()=>{
  const script=fs.readFileSync(new URL('../run.sh',import.meta.url),'utf8');
  const fn=script.match(/watch_gms\(\) \{[\s\S]*?\n\}/)?.[0];assert.ok(fn);
  const result=spawnSync('bash',['-c',`${fn}
    GMS_PID=1234; GMS_RESTARTS=0; GMS_WORKING=base; GMS_WATCH_DIR=unused
    kill(){ return 1; }; wait(){ :; }; rm(){ :; }; log(){ :; }
    start_gms(){ echo "restart:$1"; }
    watch_gms`],{encoding:'utf8',timeout:3000});
  assert.equal(result.status,0,result.stderr);assert.equal(result.stdout.trim(),'restart:base');
});

test('A-06: wait_s=0 retains in-flight work through save cleanup, including failed writes',async t=>{
  process.env.ALLOWED_OWNERS='fixture';
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'job-drain-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(const fail of [false,true]) {
    let release,started;
    const gate=new Promise(r=>{release=r;}), saving=new Promise(r=>{started=r;});
    let restarts=0;
    const hooks=makeMemoryGuard({env:{MEM_RESTART_PCT:'90'},read:()=>({rss:99,total:100,heapUsed:99,heapLimit:100}),gc:()=>{},onRestart:()=>{restarts++;}});
    const api=makeUrlTools({dir,hooks,gh:async()=>{},lookup:async()=>[{address:'93.184.216.34',family:4}],fetchImpl:async()=>new Response('x'),
      commit:async()=>{started();await gate;if(fail)throw Error('write refused');return {commit:'ok'};}});
    t.after(api.close);
    const args={url:'https://example.org/a',mode:'save',owner:'fixture',repo:'files',branch:'main',path:'x',wait_s:0};
    const r=await api.tools.fetch_url(args);assert.equal(r.status,'running');assert.equal(hooks.stats().in_flight,1);
    await saving;assert.equal(hooks.tick(),false);assert.equal(restarts,0);
    const drain=api.drain();assert.equal(api.pending()[0].outcome_unknown,true);
    await assert.rejects(api.tools.fetch_url(args),/draining/);
    assert.equal((await api.tools.fetch_url({download_id:r.download_id,wait_s:0})).status,'running');
    release();await drain;assert.equal(hooks.stats().in_flight,0);assert.deepEqual(api.pending(),[]);
    assert.deepEqual(fs.readdirSync(dir),[]);assert.equal((await api.tools.fetch_url({download_id:r.download_id})).status,fail?'failed':'done');
  }
});

test('PR 547, line 500 and path 599 are not HTTP statuses; ref conflicts still retry', async () => {
  const run = text => makeCallOfficial(async()=>Response.json(reply(text,true)))('local','fixture',msg('merge_pull_request'));
  for(const text of ['PUT https://api.github.com/repos/o/r/pulls/547/merge: 405 Pull Request is not mergeable',
    '422 Validation Failed at line 500','GET https://api.github.com/repos/o/r/contents/599: 404 Not Found',
    'Reference cannot be updated: 422 Validation Failed at line 547']) {
    const r=await run(text); assert.equal(r.result.isError,true);assert.equal(r.result._meta?.outcome_unknown,undefined);
    const ref=await callWithRefRetry(async()=>reply(text,true),msg('push_files'));
    assert.equal(ref.result._meta?.outcome_unknown,undefined);
  }
  for(const text of ['HTTP 503','GitHub API 500','502 Bad Gateway','PUT https://api.github.com/repos/o/r: 504 Upstream failed']) {
    assert.equal((await run(text)).result._meta.outcome_unknown,true);
  }
  let calls=0;
  const result=await callWithRefRetry(async()=>++calls===1?reply('refs/heads/pr-547: Update is not a fast forward',true):reply('done'),msg('push_files'),{tries:2,sleep:async()=>{},stats:{retried:0,recovered:0}});
  assert.equal(calls,2);assert.equal(result.result.isError,false);
});

test('hosted writes: expire without replay, renew on explicit same-key retry; 401/403 are definite',async()=>{
  for(const status of [400,404,401,403]) {
    const sent=[];let handshakes=0;
    const remote=makeRemote({token:'fixture',fetchImpl:async(url,init)=>{
      const m=JSON.parse(init.body);
      if(m.method==='initialize')return Response.json({jsonrpc:'2.0',id:m.id,result:{}},{headers:{'mcp-session-id':'s'+(++handshakes)}});
      if(m.method==='notifications/initialized')return new Response(null,{status:202});
      sent.push(init.headers['mcp-session-id']);
      if(sent.length===1)return new Response(status===400?'Invalid session ID':'Session not found',{status});
      return Response.json(reply('posted'));
    }});
    const call=keyed({remote},'add_issue_comment');
    const r=await call();assert.equal(r.isError,true);assert.equal(r._meta?.outcome_unknown,undefined);
    const expired=status===400||status===404;
    assert.match(r.content[0].text,expired?/session expired.*nothing was sent again.*retry/i:new RegExp('refused the token.*'+status));
    assert.deepEqual(sent,['s1']);assert.equal(handshakes,1);
    assert.equal((await call()).isError,false);assert.deepEqual(sent,['s1',expired?'s2':'s1']);
  }
});

test('first-page overflow: numbered and cursor resumes deliver whole items once, no exploratory fetch',async()=>{
  for(const cursor of [false,true]) {
    const tool={name:cursor?'list_issues':'list_commits',inputSchema:{properties:{perPage:{},...(cursor?{after:{}}:{page:{}})}}};
    const rows=Array.from({length:5},(_,id)=>({id,body:'x'.repeat(4300)}));
    const start=cursor?{after:'before'}:{page:3};let calls=0;
    const call=async a=>{
      calls++;assert.equal(a.page_offset,undefined);assert.equal(a.perPage,6);
      assert.equal(cursor?a.after:a.page,cursor?'before':3);
      const v=cursor?{issues:rows,pageInfo:{hasNextPage:false,endCursor:'last'}}:rows;
      return {...reply(v),result:{...reply(v).result,structuredContent:v}};
    };
    const seen=[];let args={...start,all_pages:true,perPage:6};
    for(const n of [2,2,1]){
      const r=await autoPage({tool,args,call,cfg:{timeMs:40000},maxChars:10000});
      assert.ok(r.result.content[0].text.length<=10000);
      const v=parse(r);assert.deepEqual(v,r.result.structuredContent);
      const meta=v._auto_paging;assert.equal(meta.items,n);seen.push(...(cursor?v.issues:v.items));
      assert.equal(meta.complete,seen.length===5);
      if(meta.complete)assert.equal(meta.next,null);
      else {args=meta.next;assert.equal(args.page_offset,seen.length);assert.equal(args.all_pages,true);}
    }
    assert.deepEqual(seen,rows);assert.equal(calls,3);
  }
});

test('resuming a full source page resets the skip before the following page',async()=>{
  for(const cursor of [false,true]) {
    const tool={name:cursor?'list_issues':'list_commits',inputSchema:{properties:{perPage:{},...(cursor?{after:{}}:{page:{}})}}};
    const start={all_pages:true,max_items:1,perPage:2,page_offset:1,...(cursor?{after:'first'}:{page:4})};
    const call=async a=>{
      const first=cursor?a.after==='first':a.page===4;
      const items=first?[1,2]:[3];
      return reply(cursor?{items,pageInfo:{hasNextPage:first,endCursor:first?'second':null}}:items);
    };
    const get=async args=>parse(await autoPage({tool,args,call,cfg:{timeMs:40000},maxChars:10000}));
    const v=await get(start);assert.deepEqual(v.items,[2]);assert.equal(v._auto_paging.next.page_offset,0);
    const last=await get({...start,...v._auto_paging.next});assert.deepEqual(last.items,[3]);assert.equal(last._auto_paging.complete,true);
  }
});

test('a single oversized item is not split or skipped',async()=>{
  const tool={name:'list_commits',inputSchema:{properties:{page:{},perPage:{}}}};
  const v=parse(await autoPage({tool,args:{page:5,perPage:3,all_pages:true},cfg:{timeMs:40000},maxChars:10000,call:async()=>reply(['x'.repeat(12000),'small'])}));
  assert.deepEqual(v.items,[]);assert.match(v._auto_paging.error,/single item/i);
  assert.equal(v._auto_paging.next.page,5);assert.equal(v._auto_paging.next.page_offset,0);
});
