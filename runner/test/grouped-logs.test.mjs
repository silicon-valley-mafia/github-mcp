import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {groupedLogs,finishLogs} from '../grouped-logs.mjs';
import {commitChanges,gitBlobSha,_resetRecentHeads} from '../aggregator.mjs';
import {makeAuditLog,makeAuditAppend} from '../audit.mjs';
import {makeLogKeeper,logKeepConfig,logCommit} from '../log-keeper.mjs';

const event={at:'2026-12-22T00:00:00Z',tool:'list_files',decision:'allow'};
function fixture(t){
  _resetRecentHeads();
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'grouped-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const env={AUDIT_LOG_REPO:'me/a',LOG_KEEP_REPO:'me/l',GITHUB_REPOSITORY:'me/r',LOG_KEEP_WORKFLOW:'runner.yml'};
  const calls=[],files=new Map(),blobs=new Map();
  let time=0,fail=false,tip='a'.repeat(40),tree,edits;
  const ok=data=>({status:200,data});
  async function gh(m,url,b,opts){
    const p=url.split('?')[0];
    if(p.includes('/actions/workflows/'))return ok({workflow_runs:[{id:1,run_started_at:event.at}]});
    if(p.includes('/actions/runs/'))return ok({jobs:Array.from({length:6},(_,id)=>({id:id+1,status:'completed'}))});
    if(p.includes('/actions/jobs/'))return Buffer.from('job '+p);
    if(/^\/repos\/me\/\w+$/.test(p))return ok({default_branch:'main',id:p.charCodeAt(p.length-1)});
    if(!url.includes('?') && p.includes('/contents/'))return ok([]);
    calls.push(m+' '+p);
    if(fail)throw Error('offline');
    if(p.includes('/git/ref/'))return ok({object:{sha:tip}});
    if(p.includes('/git/commits/'))return ok({tree:{sha:'t'.repeat(40)}});
    if(p.includes('/contents/')){
      const key=p.split('/contents/')[1];
      if(files.has(key))return opts?.raw?files.get(key):ok({content:files.get(key).toString('base64')});
      if(opts?.allow)return ok([]);
      throw Object.assign(Error('404'),{status:404});
    }
    if(p.endsWith('/blobs')){
      const bytes=Buffer.from(b.content,'base64'),sha=gitBlobSha(bytes);
      blobs.set(sha,bytes);return ok({sha});
    }
    if(p.endsWith('/trees')){edits=b.tree;tree='b'.repeat(40);return ok({sha:tree})}
    if(p.endsWith('/commits'))return ok({sha:'c'.repeat(40)});
    if(m==='PATCH'){
      tip=b.sha;
      for(const x of edits)files.set(x.path,blobs.get(x.sha));
      return ok({});
    }
    throw Error(p);
  }
  const clients={audit:gh,logs:gh};
  return {gh,calls,files,root,env,setTime:n=>time=n,offline:v=>fail=v,
    open:(extra={})=>groupedLogs({root,env,clients,commit:commitChanges,now:()=>time,...extra})};
}

test('hour: 120 audit windows plus two six-job sweeps, real Git data request counts',async t=>{
  for(const grouped of [false,true]){
    const f=fixture(t),writer=grouped?f.open():null;
    const audit=writer?.audit||makeAuditLog({repoSpec:'me/a',branch:'main',appendText:makeAuditAppend(f.gh,commitChanges)});
    for(let i=0;i<120;i++){
      f.setTime(i*30000);
      audit.add([event]);
      if(!grouped || i%2)await audit.flush();
    }
    assert.equal(audit.stats().written,120);
    assert.equal(f.calls.length,grouped?660:1320);
    const keeper=makeLogKeeper({gh:f.gh,config:logKeepConfig(f.env),writer,commit:logCommit(f.gh,commitChanges)});
    for(let i=0;i<2;i++){
      f.files.clear();
      const r=await keeper.sweep();
      assert.equal(r.copied.length,6);
      assert.equal(f.files.size,7);
      assert.equal(f.files.get('runner-logs/2026-12/INDEX.md').toString().match(/\[log\]/g).length,6);
    }
    assert.equal(f.calls.length,grouped?688:1428);
    if(grouped){
      assert.equal(writer.metrics().api_calls_saved,740);
      assert.equal(writer.metrics().batches,62);
      assert.equal(writer.metrics().files_per_batch,134/62);
    }
  }
});

test('journal precedes flush, survives failure and reconciles lost acknowledgement without double counting',async t=>{
  const f=fixture(t),w=f.open();
  w.audit.add([event]);
  assert.equal(f.calls.length,0);
  const dir=path.join(f.root,'log-journal',fs.readdirSync(path.join(f.root,'log-journal'))[0]);
  const name=path.join(dir,fs.readdirSync(dir)[0]);
  assert.equal(JSON.parse(fs.readFileSync(name)).events.length,1);
  f.offline(true);await w.flush();
  assert.equal(w.audit.stats().failures,1);
  const copy=fs.readFileSync(name);
  f.offline(false);await f.open().close();
  assert.equal(fs.existsSync(name),false);
  fs.writeFileSync(name,copy);
  await f.open().flush();
  assert.equal(JSON.parse(f.files.get('github-mcp-usage/2026-12/2026-12-22.json')).events,1);
  assert.equal(f.files.get('github-mcp-audit/2026-12/2026-12-22.jsonl').toString().trim().split('\n').length,1);
});

test('urgent events and size threshold bypass timer; heartbeats coalesce',async t=>{
  const f=fixture(t),w=f.open();
  const tick=()=>new Promise(r=>setImmediate(r));
  assert.equal(w.interval,60000);
  const beat={...event,area:'heartbeat',tool:'(internal)',decision:'note'};
  w.audit.add([beat]);w.audit.add([beat]);
  assert.equal(w.audit.size(),1);
  for(const code of ['critical','security','emergency_stop']){
    w.audit.add([{...event,code}]);await tick();
    assert.equal(w.audit.size(),0);
  }
  w.audit.add(Array.from({length:1100},()=>({...event,path:'x'.repeat(200)})));
  await tick();
  assert.equal(w.audit.stats().written,1104);
});

test('tail skips timestamp-only changes and resolves the next role; failed batch stays pinned',async t=>{
  const f=fixture(t);
  let repo='me/l';
  const live={resolve:()=>({repo}),privateRepo:(_,s)=>({id:s,default_branch:'main'}),failed:()=>{}};
  const w=f.open({live,clients:{logs:f.gh,audit:()=>{throw Error('wrong client')}}});
  const tail=n=>({files:[{path:'runner-logs/2026-12/live/run-1.txt',bytes:Buffer.from(`# live runner log (#194), written ${n}; tail`)}]});
  f.offline(true);await assert.rejects(w.upload(tail(1)),/journal retained/);
  repo='me/new';f.offline(false);
  await w.flush();
  assert.ok(f.calls.at(-1).includes('/me/l/'));
  await w.upload(tail(2));
  assert.ok(f.calls.at(-1).includes('/me/new/'));
  const n=f.calls.length;
  await w.upload(tail(3));
  assert.equal(f.calls.length,n);
  assert.equal(w.metrics().journal_pending,0);
});

test('handover waits through repeated publication failures without duplicating audit or usage',async t=>{
  const f=fixture(t),w=f.open(),waits=[];
  let ms=0;
  w.audit.add([event]);
  f.offline(true);
  const options={now:()=>ms,sleep:async delay=>{
    waits.push(delay);ms+=delay;
    if(waits.length===3)f.offline(false);
  }};
  await finishLogs(w,{stop(){}},()=>{},{drain(){}},{pending(){}},null,2000,options);
  assert.deepEqual(waits,[100,200,400]);
  assert.equal(w.metrics().journal_pending,0);
  assert.equal(w.metrics().failures,3);
  assert.equal(w.metrics().written,1);
  assert.equal(JSON.parse(f.files.get('github-mcp-usage/2026-12/2026-12-22.json')).events,1);
});

test('persistent outage respects one shutdown deadline and leaves the journal replayable',async t=>{
  const f=fixture(t),w=f.open();
  let ms=0;
  w.audit.add([event]);f.offline(true);
  await finishLogs(w,{stop(){}},()=>{},{drain(){}},{pending(){}},null,450,
    {now:()=>ms,sleep:async delay=>{ms+=delay}});
  assert.equal(ms,450);
  assert.equal(w.metrics().journal_pending,1);
  f.offline(false);
  const restarted=f.open();
  await restarted.flush();
  assert.equal(restarted.metrics().written,1);
});

test('log write environment defaults and documentation match the admin fields',async()=>{
  const {logEnv}=await import('../grouped-logs.mjs');
  const {logFields,logConfig}=await import('../../worker/src/admin-next/log-writes.js');
  const doc=fs.readFileSync(new URL('../../docs/LOG-WRITES.md',import.meta.url),'utf8');
  assert.deepEqual(logEnv({}),logConfig());
  for(const [key,[,def,,lo,hi]] of Object.entries(logFields)){
    const flag=typeof def==='boolean';
    assert.ok(doc.includes('| '+key+' | '+(flag?'on':def)+' | '+(flag?'on/off':lo+'–'+hi)+' |'),key);
    assert.equal(logEnv({[key]:flag?'off':String(lo)})[key],flag?false:lo);
    assert.equal(logEnv({[key]:'invalid'})[key],def);
  }
});

test('live settings: file cap, keeper grouping and batching switches retain mandatory journal',async t=>{
  const f=fixture(t),w=f.open();
  w.configure({LOG_BATCH_FILES:3,LOG_FLUSH_SECONDS:7});
  assert.equal(w.interval,7000);
  const k=makeLogKeeper({gh:f.gh,config:logKeepConfig(f.env),writer:w});
  assert.equal((await k.sweep()).copied.length,6);
  assert.equal(w.metrics().batches,3);
  f.files.clear();
  w.configure({LOG_GROUP_KEEPER:false});
  assert.equal((await k.sweep()).copied.length,6);
  assert.equal(w.metrics().batches,9);
  w.configure({LOG_BATCH:false,LOG_COALESCE_HEARTBEATS:false,LOG_SKIP_IDENTICAL:false});
  w.audit.add([event]);w.audit.add([event]);
  assert.equal(w.metrics().journal_pending,2);
  await w.flush();
  assert.equal(w.metrics().batches,11);
  assert.throws(()=>w.configure({LOG_BATCH_FILES:0}));
  assert.equal(w.settings().LOG_BATCH,false);
});

test('shutdown configuration limits retry count and timeout; zero retries still flushes',async t=>{
  for(const [retries,seconds,n] of [[0,20,1],[2,20,3],[20,1,4]]){
    const f=fixture(t),w=f.open();
    w.configure({LOG_SHUTDOWN_RETRIES:retries,LOG_SHUTDOWN_SECONDS:seconds});
    f.offline(true);w.audit.add([event]);
    let ms=0;
    await finishLogs(w,{stop(){}},()=>{},{drain(){}},{pending(){}},null,20000,
      {now:()=>ms,sleep:async delay=>{ms+=delay}});
    assert.equal(w.metrics().failures,n);
    assert.equal(w.metrics().journal_pending,1);
  }
});

test('Stop, handover, SIGTERM and memory restart share final drain including late keeper writes',async t=>{
  const f=fixture(t),w=f.open(),stops=[];
  w.audit.add([event]);
  await finishLogs(w,{stop:()=>stops.push('heartbeat')},()=>stops.push('keeper'),
    {drain:async(reason,opts)=>{assert.equal(reason,'stop');assert.equal(opts.deadlineMs,5000)}},
    {pending:async()=>{await new Promise(r=>setImmediate(r));w.stage({files:[{path:'runner-logs/end',bytes:Buffer.from('done')}]})}},null,5000);
  assert.deepEqual(stops,['heartbeat','keeper']);
  assert.equal(w.metrics().journal_pending,0);
  assert.equal(w.audit.stats().written,1);
  assert.equal(f.files.get('runner-logs/end').toString(),'done');
  const source=fs.readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
  assert.match(source,/finalLogs\(5000\)/);
  assert.match(source,/finalLogs\(shutdownMs\(process.env\)\)/);
  assert.match(source,/process.on\("SIGTERM", last\)/);
});
