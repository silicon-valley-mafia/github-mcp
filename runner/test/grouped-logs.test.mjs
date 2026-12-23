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

test('6g: replace loose timestamps with now but preserve ISO journal bytes',async t=>{
  const f=fixture(t),w=f.open();
  const before=Date.now(),valid=['2020-01-02T00:15:00+01:00','2020-01-02T00:15:00','2020-01-02T00:15:00.123456789Z'];
  w.audit.add(['(note) 1 Jan 2020 GMT','2020-13-02T00:15:00Z',...valid].map(at=>({...event,at})));
  const times=w.snapshot().rows[0].events.map(e=>e.at);
  for(const at of times.slice(0,2))assert.ok(Date.parse(at)>=before && Date.parse(at)<=Date.now());
  assert.deepEqual(times.slice(2),valid);
  await w.flush();
  assert.ok(f.files.has('github-mcp-audit/2020-01/2020-01-02.jsonl'));
});

test('6g: isolate twice-failed batch after restart; only undeliverable row is quarantined',async t=>{
  const f=fixture(t),alerts=[],attempts=[];
  const opts={quarantine:(n,ids)=>alerts.push([n,ids]),commit:async(gh,args)=>{
    if(args.message.includes('quarantine'))return commitChanges(gh,args);
    attempts.push(args.message);
    const files=await args.build('a'.repeat(40));
    if(files.some(x=>x.bytes.toString().includes('bad-row')))throw Object.assign(Error('refused'),{status:422});
    return commitChanges(gh,args);
  }};
  let w=f.open(opts);
  for(const tool of ['left','bad-row','right'])w.audit.add([{...event,tool}]);
  const row=w.snapshot().rows[1],id=row.id;
  await w.flush();await w.flush();
  assert.equal(w.metrics().journal_pending,3);
  w=f.open(opts);await w.flush();
  assert.deepEqual(attempts.map(x=>Number(x.match(/\((\d+)\)/)[1])),[3,3,1,1,1]);
  assert.deepEqual(alerts,[]);
  await w.flush();
  assert.equal(JSON.parse(f.files.get(`github-mcp-audit/quarantine/${id}.json`)).events[0].tool,'bad-row');
  assert.deepEqual(alerts,[[1,[id+':0']]]);
  assert.equal(w.metrics().written,2);
  assert.equal(w.metrics().journal_pending,0);
  const raw=f.files.get('github-mcp-audit/2026-12/2026-12-22.jsonl').toString();
  assert.deepEqual(raw.trim().split('\n').map(s=>JSON.parse(s).tool),['left','right']);
  const base=path.join(f.root,'log-journal');
  assert.match(fs.readFileSync(path.join(base,fs.readdirSync(base)[0],id+'.json.quarantine'),'utf8'),/bad-row/);
  const restarted=f.open(opts);
  assert.equal(restarted.metrics().journal_pending,0);
  assert.equal(await restarted.replay([row]),true);
  assert.equal(attempts.length,6);
});

test('6g: isolated keeper refusal is not confirmed or counted as a successful write',async t=>{
  const f=fixture(t),alerts=[];
  const w=f.open({quarantine:(n,ids)=>alerts.push([n,ids]),commit:async(gh,args)=>{
    if(args.message.includes('quarantine'))return commitChanges(gh,args);
    if((await args.build('a'.repeat(40)))[0].path.endsWith('run-2.txt'))return commitChanges(gh,args);
    throw Object.assign(Error('invalid file'),{status:422});
  }});
  const id=w.stage({files:[{path:'runner-logs/2026-12/live/run-1.txt',bytes:Buffer.from('test')}]});
  await w.flush();
  w.stage({files:[{path:'runner-logs/2026-12/live/run-2.txt',bytes:Buffer.from('ok')}]});
  await w.flush();
  await assert.rejects(w.confirm(id),/quarantined/);
  assert.equal(Buffer.from(JSON.parse(f.files.get(`github-mcp-audit/quarantine/${id}.json`)).data,'base64').toString(),'test');
  assert.deepEqual(alerts,[[1,[id]]]);
  assert.equal(w.metrics().written,0);
  assert.equal(w.metrics().journal_pending,0);
});

test('6g: shared outages recover grouping after one successful probe',async t=>{
  const f=fixture(t),attempts=[],w=f.open({commit:(gh,args)=>{
    attempts.push(args.message);return commitChanges(gh,args);
  }});
  for(let i=0;i<20;i++)w.audit.add([event]);
  f.offline(true);
  for(let i=0;i<5;i++)await w.flush();
  assert.equal(w.metrics().journal_pending,20);
  attempts.length=0;
  f.offline(false);await w.flush();assert.equal(w.metrics().written,20);
  assert.deepEqual(attempts,['audit: grouped log update (1)','audit: grouped log update (19)']);
});

test('6g: destination-wide 422 and success on a different branch are not isolation evidence',async t=>{
  const f=fixture(t),alerts=[],branches=[];
  let outage=true;
  const w=f.open({env:{...f.env,AUDIT_LOG_BRANCH:'records'},quarantine:n=>alerts.push(n),commit:(gh,args)=>{
    branches.push(args.branch);
    if(outage && args.branch==='records')throw Object.assign(Error('outage'),{status:422});
    return commitChanges(gh,args);
  }});
  w.audit.add([event]);w.audit.add([event]);
  for(let i=0;i<4;i++)await w.flush();
  const other=fixture(t).open();
  other.audit.add([event]);
  const row=other.snapshot().rows[0];
  row.target={repo:'me/a',branch:'main'};
  await w.replay([row]);
  assert.ok(branches.includes('main'));
  await w.flush();
  assert.equal(w.metrics().journal_pending,2);
  assert.deepEqual(alerts,[]);
  outage=false;await w.flush();
  assert.equal(w.metrics().written,3);
  assert.equal(w.metrics().journal_pending,0);
  assert.ok(![...f.files.keys()].some(p=>p.includes('/quarantine/')));
});

test('6g: failed archives back off 1, 5, 15 minutes; normal recovery wins',async t=>{
  const f=fixture(t),attempts=[],alerts=[];
  let clock=0,broken=true;
  const w=f.open({quarantine:n=>alerts.push(n),commit:async(gh,args)=>{
    if(args.message.includes('quarantine')){attempts.push(clock);throw Error('offline')}
    const files=await args.build('a'.repeat(40));
    if(broken && files.some(x=>x.bytes.toString().includes('retry-row')))throw Object.assign(Error('refusal'),{status:413});
    return commitChanges(gh,args);
  }});
  w.audit.add([{...event,tool:'retry-row'}]);await w.flush();
  w.audit.add([event]);await w.flush();await w.flush();
  for(const ms of [1,59999,60000,60001,359999,360000,1259999,1260000]){
    f.setTime(clock=ms);await w.flush();
  }
  assert.deepEqual(attempts,[0,60000,360000,1260000]);
  assert.deepEqual(alerts,[1]);
  assert.equal(w.snapshot().rows[0].isolated,true);
  broken=false;f.setTime(clock=2160000);await w.flush();
  assert.equal(w.metrics().journal_pending,0);
  assert.equal(w.metrics().written,2);
  assert.match(f.files.get('github-mcp-audit/2026-12/2026-12-22.jsonl').toString(),/retry-row/);
  assert.equal(attempts.length,4);
});

test('6g: urgent rescue takes precedence over an isolated row',async t=>{
  const f=fixture(t),source=fixture(t).open(),w=f.open();
  source.stage({files:[{path:'runner-logs/2026-12/live/run-1.txt',bytes:Buffer.alloc(730000)}]});
  const row=source.snapshot().rows[0];
  f.offline(true);
  await w.replay([{...row,isolated:true,retryStep:1,retryAt:60000}]);
  w.audit.add(Array.from({length:100},()=>({...event,decision:'deny',msg:'urgent'.repeat(20)})));
  await w.flush();
  const snapshot=w.snapshot();
  assert.equal(snapshot.count,1);
  assert.deepEqual(snapshot.oldest,[row.id]);
  assert.equal(snapshot.rows[0].urgent,true);
});

test('6g: only consecutive matching solo refusals isolate; failed quarantine survives empty disk via rescue',async t=>{
  const {logRescue}=await import('../log-rescue.mjs');
  const {rescue}=await import('../../worker/src/log-rescue.js');
  const src=fixture(t),dest=fixture(t),alerts=[],kv=new Map();
  const STATE={put:(k,v)=>kv.set(k,v),get:k=>JSON.parse(kv.get(k)),delete:k=>kv.delete(k),
    list:()=>({keys:[...kv.keys()].map(name=>({name}))})};
  const transport=()=>logRescue({WORKER_URL:'https://fixture'},(_,init)=>rescue({STATE},JSON.parse(init.body)));
  const errors=[500,422,undefined,413,400,429,422,422];
  const opts={quarantine:(n,ids)=>alerts.push(ids),commit:async(gh,args)=>{
    if(args.message.includes('quarantine'))throw Error('archive offline');
    if(!(await args.build('a'.repeat(40))).some(x=>x.bytes.toString().includes('recover this payload')))return commitChanges(gh,args);
    throw Object.assign(Error('refusal'),{status:errors.shift()});
  }};
  let w=src.open(opts);
  w.audit.add([{...event,msg:'recover this payload'}]);
  const id=w.snapshot().rows[0].id;
  while(errors.length>1){await w.flush();assert.deepEqual(alerts,[])}
  w.audit.add([event]);await w.flush();
  assert.deepEqual(alerts,[]);
  errors.push(422);await w.flush();
  assert.deepEqual(alerts,[[id+':0']]);
  assert.equal(w.snapshot().rows[0].isolated,true);
  await transport().stop(w,w.close(),1000);
  assert.equal(kv.size,1);
  fs.rmSync(src.root,{recursive:true});
  dest.offline(true);dest.setTime(60000);
  const incoming=dest.open({commit:async(gh,args)=>{
    if(!args.message.includes('quarantine'))throw Object.assign(Error('refusal'),{status:422});
    return commitChanges(gh,args);
  }}),receiver=transport();
  await receiver.recover(incoming);
  assert.equal(kv.size,1);
  assert.equal(incoming.metrics().journal_pending,1);
  dest.offline(false);dest.setTime(360000);await receiver.recover(incoming);
  assert.equal(kv.size,0);
  assert.equal(incoming.snapshot().rows.length,0);
  const name=`github-mcp-audit/quarantine/${id}.json`;
  assert.deepEqual([...dest.files.keys()],[name]);
  assert.equal(JSON.parse(dest.files.get(name)).events[0].msg,'recover this payload');
});

test('6g: one bounded overflow event survives outbox and weekly serialization',async()=>{
  const {rescue}=await import('../../worker/src/log-rescue.js');
  const {outboxAdd,planFlush}=await import('../../worker/src/admin-events.js');
  const events=[],ids=Array.from({length:300},(_,i)=>'1234567890123456-'+'a'.repeat(36)+':'+i);
  await rescue({STATE:{put(){}}},{op:'save',role:'a',rows:[],count:360,oldest:[null,'bad',...ids]},x=>events.push(x));
  assert.deepEqual(events,[`Log writes overflow: 360 oldest dropped; log_ids: ${ids.slice(0,240).join(', ')}`]);
  const box=outboxAdd({}, {at:event.at,text:events[0]});
  assert.equal(JSON.parse(planFlush(box,{})[0].append[0]).text,events[0]);
  assert.equal(outboxAdd({}, {at:event.at,text:events[0]+'!'}).items[0].text.length,2000);
});

test('6g: validate keeper metadata and discard off-branch rescue pins',async t=>{
  const f=fixture(t),w=f.open(),branches=[],bad=[];
  const dir='runner-logs/2026-12',name='run-1-job-2.txt';
  w.stage({owner:'me',repo:'l',branch:'other',files:[{path:dir+'/'+name,bytes:Buffer.from('test')}],
    index:{dir,name,row:'entry',month:'2026-12',others:['run-1-job-3.txt']}});
  w.audit.add([event]);
  const [good,audit]=w.snapshot().rows;
  audit.target={repo:'me/a',branch:'other'};
  const invalid=[{month:'2026-13'},{month:'2026-11'},{month:[]},{others:[{}]},{others:['x'.repeat(256)]}]
    .map((x,i)=>({...good,id:`000000000000000${i}-`+'b'.repeat(36),index:{...good.index,...x}}));
  const dest=fixture(t);
  const writer=dest.open({env:{...dest.env,AUDIT_LOG_BRANCH:'records'},commit:(gh,a)=>{
    branches.push(a.branch);return commitChanges(gh,a);
  }});
  assert.equal(await writer.replay([...invalid,good,audit],ids=>bad.push(...ids)),true);
  assert.deepEqual(bad,invalid.map(x=>x.id));
  assert.deepEqual(branches.sort(),['main','records']);
  assert.ok(dest.files.has(dir+'/INDEX.md'));
});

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

test('shutdown configuration limits retry count and timeout; one retry is mandatory',async t=>{
  assert.throws(()=>fixture(t).open().configure({LOG_SHUTDOWN_RETRIES:0}));
  for(const [retries,seconds,n] of [[1,20,2],[2,20,3],[20,1,4]]){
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

test('C1 old repository gone: retry resolves the new role and alerts',async t=>{
  const f=fixture(t),alerts=[];
  let repo='me/a';
  const live={resolve:()=>({repo}),failed(){},privateRepo:(_,s)=>{
    if(s!==repo)throw Error('gone');
    return {id:s,default_branch:'main'};
  }};
  const w=f.open({live,alert:role=>alerts.push(role)});
  w.audit.add([event]);f.offline(true);await w.flush();
  repo='me/new';f.offline(false);w.audit.add([event]);await w.flush();
  assert.equal(w.metrics().written,2);
  assert.equal(w.metrics().journal_pending,0);
  assert.deepEqual(alerts,['audit']);
  assert.ok(f.calls.at(-1).includes('/me/new/'));
});

test('D1 single failure write, replay after lost ack and delete only on success',async t=>{
  const {logRescue}=await import('../log-rescue.mjs');
  const {rescue}=await import('../../worker/src/log-rescue.js');
  const a=fixture(t),b=fixture(t),kv=new Map(),events=[];
  let puts=0,lose=true;
  const STATE={put(k,v){puts++;kv.set(k,v)},get:k=>JSON.parse(kv.get(k)),delete:k=>kv.delete(k),
    list:()=>({keys:[...kv.keys()].map(name=>({name}))})};
  const r=logRescue({WORKER_URL:'https://fixture'},(_,init)=>{
    const body=JSON.parse(init.body);
    if(lose && body.op==='ack')throw Error('lost');
    return rescue({STATE},body,x=>events.push(x));
  });
  const outgoing=a.open();
  await r.stop(outgoing,outgoing.close(),1000);
  assert.equal(puts,0);
  a.offline(true);
  outgoing.stage({files:[{path:'runner-logs/2026-12/live/run-1.txt',bytes:Buffer.alloc(800000)}]});
  outgoing.audit.add([event]);
  await r.stop(outgoing,outgoing.flush(),1000);
  assert.equal(puts,1);assert.match(events[0],/1 oldest dropped/);
  const incoming=b.open();
  await assert.rejects(r.recover(incoming),/lost/);
  assert.equal(kv.size,1);
  lose=false;await r.recover(incoming);
  assert.equal(kv.size,0);
  assert.equal(JSON.parse(b.files.get('github-mcp-usage/2026-12/2026-12-22.json')).events,1);
});

test('D1 guard index: no normal KV access, one KV write, confirmed deletion',async()=>{
  const {rescue}=await import('../../worker/src/log-rescue.js');
  const {cronOperation}=await import('../../worker/src/cron-state.js');
  const index=new Map(),storage={get:k=>index.get(k),put:(k,v)=>index.set(k,v),delete:k=>index.delete(k),list:()=>index};
  const AUTH_GUARD={idFromName:n=>n,get:()=>({fetch:(_,init)=>cronOperation({storage,blockConcurrencyWhile:f=>f()},JSON.parse(init.body))})};
  let reads=0,puts=0,value;
  const STATE={put(k,v,opts){assert.equal(opts.expirationTtl,604800);assert.equal(index.size,0);puts++;value=v},
    get(k){reads++;return k.endsWith('stale')?null:JSON.parse(value)},delete(){value=null}};
  const call=async b=>(await rescue({STATE,AUTH_GUARD},{role:'a',claim:'a'.repeat(36),...b})).json();
  await call({op:'read'});assert.equal(reads,0);
  await call({op:'save',rows:[{id:'sample'}]});assert.equal(puts,1);
  const saved=[...index];index.clear();
  for(let i=0;i<8;i++)index.set('log-rescue:deployment:'+i+'stale',{at:1});
  index.set(...saved[0]);
  const {key,rows}=await call({op:'read',role:'b'});
  assert.equal(index.size,1);
  assert.deepEqual(await call({op:'read',claim:'b'.repeat(36)}),{});
  await call({op:'ack',key,claim:'b'.repeat(36)});
  assert.ok(value);
  assert.equal(rows[0].id,'sample');
  await call({op:'ack',key});assert.equal(index.size,0);assert.equal(value,null);
});

test('B3 invalid row between good rows is reported and acknowledged across slots',async t=>{
  const {logRescue}=await import('../log-rescue.mjs');
  const {rescue}=await import('../../worker/src/log-rescue.js');
  const kv=new Map(),events=[];
  const STATE={put:(k,v)=>kv.set(k,v),get:k=>JSON.parse(kv.get(k)),delete:k=>kv.delete(k),
    list:()=>({keys:[...kv.keys()].map(name=>({name}))})};
  const transport=(_,init)=>rescue({STATE},JSON.parse(init.body),text=>events.push(text));
  const a=fixture(t).open(),b=fixture(t).open();
  a.audit.add([event]);a.audit.add([event]);
  const data=a.snapshot();data.rows.splice(1,0,null);
  await rescue({STATE},{op:'save',role:'a',...data});
  await logRescue({WORKER_URL:'https://fixture',RUNNER_ROLE:'b'},transport).recover(b);
  assert.equal(b.metrics().written,2);
  assert.match(events[0],/skipped 1/);
  assert.equal(kv.size,0);
});

test('S1 oversized newest tail cannot evict older urgent audit; dropped IDs identify events',async t=>{
  const f=fixture(t),w=f.open();f.offline(true);
  w.audit.add([{...event,decision:'deny'}]);
  w.stage({files:[{path:'runner-logs/2026-12/live/run-1.txt',bytes:Buffer.alloc(800000)}]});
  await w.flush();
  const s=w.snapshot();
  assert.equal(s.count,1);assert.equal(s.rows.length,1);assert.ok(s.rows[0].urgent);
  assert.match(s.oldest[0],/^\d{16}-/);
});

test('N1 marker fails twice: 503 retries registration only, keeps journal and publishes once',async t=>{
  const {logRescue}=await import('../log-rescue.mjs');
  const {rescue}=await import('../../worker/src/log-rescue.js');
  const {cronOperation}=await import('../../worker/src/cron-state.js');
  const index=new Map(),kv=new Map(),statuses=[];
  const storage={get:k=>index.get(k),put:(k,v)=>index.set(k,v),delete:k=>index.delete(k),list:()=>index};
  let attempts=0,puts=0;
  const AUTH_GUARD={idFromName:n=>n,get:()=>({fetch:(_,init)=>{
    const body=JSON.parse(init.body);
    if(body.action==='add' && ++attempts<=2)throw Error('marker offline');
    return cronOperation({storage,blockConcurrencyWhile:f=>f()},body);
  }})};
  const STATE={put(k,v){puts++;kv.set(k,v)},get:k=>JSON.parse(kv.get(k)),delete:k=>kv.delete(k)};
  const r=logRescue({WORKER_URL:'https://fixture'},async(_,init)=>{
    const res=await rescue({STATE,AUTH_GUARD},JSON.parse(init.body));
    statuses.push(res.status);return res;
  });
  const f=fixture(t),w=f.open();f.offline(true);w.audit.add([event]);
  await r.stop(w,w.close(),3000);
  assert.deepEqual(statuses,[503,200]);assert.equal(attempts,3);
  assert.equal(puts,1);assert.equal(w.audit.size(),1);
  assert.deepEqual([...index.keys()],[...kv.keys()]);
  const incoming=fixture(t).open();
  await r.recover(incoming);
  assert.equal(incoming.metrics().written,1);
  assert.equal(index.size,0);assert.equal(kv.size,0);
});

test('N2 skipped audit reports at most 24 valid event IDs, never row contents',async t=>{
  const {logRescue}=await import('../log-rescue.mjs');
  const {rescue}=await import('../../worker/src/log-rescue.js');
  const kv=new Map(),events=[];
  const STATE={put:(k,v)=>kv.set(k,v),get:k=>JSON.parse(kv.get(k)),delete:k=>kv.delete(k),
    list:()=>({keys:[...kv.keys()].map(name=>({name}))})};
  const w=fixture(t).open();
  w.audit.add(Array.from({length:30},()=>({...event,msg:'private detail'})));
  const data=w.snapshot(),id=data.rows[0].id;
  await rescue({STATE},{op:'save',role:'a',...data});
  const r=logRescue({WORKER_URL:'https://fixture'},(_,init)=>rescue({STATE},JSON.parse(init.body),e=>events.push(e)));
  await r.recover(fixture(t).open({env:{}}));
  assert.ok(events[0].includes(id+':0') && events[0].includes(id+':23'));
  assert.doesNotMatch(events[0],/:24|private detail/);
  assert.equal(kv.size,0);
});

test('N5 malformed journal is quarantined once and valid records still drain',async t=>{
  const f=fixture(t),alerts=[];
  const w=f.open();w.audit.add([event]);w.audit.add([event]);
  const base=path.join(f.root,'log-journal'),dir=path.join(base,fs.readdirSync(base)[0]);
  const name=fs.readdirSync(dir).sort()[0];
  fs.writeFileSync(path.join(dir,name),'{broken');
  const quarantine=(count,ids)=>alerts.push({count,ids});
  const restarted=f.open({quarantine});
  await restarted.flush();
  assert.equal(restarted.metrics().written,1);
  const [moved]=fs.readdirSync(dir);
  assert.ok(moved.startsWith(name+'.quarantine-'));
  assert.equal(fs.readFileSync(path.join(dir,moved),'utf8'),'{broken');
  await f.open({quarantine}).flush();
  assert.deepEqual(alerts,[{count:1,ids:[name.slice(0,-5)]}]);
});

test('restart counts UTF-8 bytes despite missing or non-finite sizes and still flushes early',async t=>{
  for(const size of ['',',"size":1e999',',"size":null',',"size":-1',',"size":"1"']){
    const f=fixture(t),w=f.open();
    w.audit.add([{...event,path:'界'.repeat(200)}]);
    const base=path.join(f.root,'log-journal'),dir=path.join(base,fs.readdirSync(base)[0]);
    const file=path.join(dir,fs.readdirSync(dir)[0]),row=JSON.parse(fs.readFileSync(file));
    delete row.size;
    const raw=JSON.stringify(row).slice(0,-1)+size+'}';
    fs.writeFileSync(file,raw);
    const restarted=f.open();
    restarted.configure({LOG_BATCH_KB:1});
    assert.equal(restarted.audit.size(),1);
    assert.ok(Buffer.byteLength(raw)<1024);
    restarted.audit.add([{...event,path:'界'.repeat(100)}]);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(restarted.metrics().written,2,size);
    assert.equal(restarted.metrics().journal_pending,0);
  }
});

test('D2 rate response below 10 percent stretches cadence until reset',t=>{
  const f=fixture(t),logs=[],w=f.open({log:m=>logs.push(m)});
  const rate=n=>w.observe(new Headers({'x-ratelimit-remaining':String(n),'x-ratelimit-limit':'5000','x-ratelimit-reset':'60'}));
  rate(500);assert.equal(w.interval,60000);
  rate(499);assert.equal(w.settings().LOG_FLUSH_SECONDS,240);
  assert.equal(logs.length,1);
  w.configure({LOG_FLUSH_SECONDS:200});assert.equal(w.interval,600000);
  w.configure({LOG_FLUSH_SECONDS:3600});assert.equal(w.interval,3600000);
  w.configure({LOG_FLUSH_SECONDS:1});assert.equal(w.interval,60000);
  f.setTime(60000);assert.equal(w.interval,1000);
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
