import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {journalAvailable} from '../journal-store.mjs';
import {openJournalWriter} from '../journal-writer.mjs';
import {openJournalBatch} from '../journal-batch.mjs';
import {claimScope,scopedClaimName} from '../journal-claim.mjs';
import {openJournalDrain} from '../journal-drain.mjs';

const supported=journalAvailable().ok;
const check=(name,fn)=>test('journal drain: '+name,{skip:!supported&&'requires unflagged node:sqlite',timeout:60000},fn);
const github={kind:'github',repo_id:42,full_name:'owner/private',branch:'ops/logs'};
// MCP_UPLOAD_BATCH_MIN_AGE_S=0 is the eager sealing of row 10; the sealing-policy tests set their own value.
const pinned={MCP_UPLOAD_BATCH_MIN_AGE_S:'0',MCP_AUDIT_UPLOAD_AUTH:'token',AUDIT_LOG_TOKEN:'fixture-only-token-7731',MCP_TAIL_UPLOAD_AUTH:'token',LOG_KEEP_TOKEN:'fixture-only-token-7731'};
const start=Date.parse('2026-12-18T10:00:00.000Z'),day='github-mcp-audit/2026-12/2026-12-18.jsonl';
const offline={state:'retry',code:'github_request_failed'};
const event=n=>({conn:'pc',tool:'t'+n,decision:'allow'});
const range=n=>Array.from({length:n},(_,i)=>i+1);

function fixture(t){
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'drain-'))),dir=path.join(tmp,'journal'),handles=[];
  t.after(()=>{try{for(const h of handles)h.close();}finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5});}});
  const f={tmp,dir,file:path.join(dir,'spool.sqlite3'),clock:start,track:h=>(handles.push(h),h),
    root:name=>{const p=path.join(tmp,name);fs.mkdirSync(p);return p;},
    open:(env={})=>f.track(openJournalBatch({dir,env,now:()=>f.clock})),
    drain:(journal,r,opts={})=>openJournalDrain({journal,env:pinned,now:()=>f.clock,sleep:async()=>{},random:()=>1,
      publishers:{github:r?.github},...opts})};
  return f;
}
// A destination that keeps receipts: the same batch twice is reported, never appended twice.
function remote(){
  const r={calls:[],receipts:new Map(),bodies:[],mode:null};
  r.apply=b=>{
    const done=r.receipts.has(b.id);
    if(done)assert.equal(r.receipts.get(b.id),b.sha256);
    else{r.receipts.set(b.id,b.sha256);r.bodies.push(...b.bytes.toString().trimEnd().split('\n').map(l=>JSON.parse(l).body));}
    const state=done?'already_published':'published';
    return {state,code:state,commit_sha:'c'.repeat(40)};
  };
  r.github=async(gh,b)=>{
    assert.equal(typeof gh,'function');r.calls.push(b.id);
    return typeof r.mode==='function'?r.mode(b):r.mode??r.apply(b);
  };
  return r;
}
async function settle(d){let n=0;while(await d.tick())assert.ok(++n<100);return n;}
const lines=(root,p=day)=>fs.readFileSync(path.join(root,p),'utf8').trimEnd().split('\n').map(l=>JSON.parse(l).tool);
// Range receipts of one stream. Row 9 follow-up keeps its checkpoint (frontier.json) and
// offset index (offsets.bin) in the same folder; nothing else may be there.
function receipts(root,stream){
  const names=fs.readdirSync(path.join(root,'.mcp-receipts/v1',stream)).sort();
  assert.deepEqual(names.filter(n=>!/^[1-9]\d*-[1-9]\d*\.json$/.test(n)&&!['frontier.json','offsets.bin'].includes(n)),[]);
  return names.filter(n=>/^[1-9]\d*-[1-9]\d*\.json$/.test(n));
}
const one=d=>{const s=d.status().streams;assert.equal(s.length,1);return s[0];};

test('journal drain: without node:sqlite there is no drain and nothing is created',()=>{
  assert.equal(openJournalDrain({journal:null}),null);
});

check('1 offline for several batches, restart while offline, reconnect: all published once without another call',async t=>{
  const f=fixture(t),r=remote(),env={MCP_UPLOAD_BATCH_EVENTS:'2'};
  let j=f.open(env),s=j.bind('audit',github),d=f.drain(j,r);
  for(const n of range(5))j.append(s,'event',n);
  r.mode=offline;
  for(let i=0;i<4;i++){assert.equal(await d.tick(),false);f.clock+=600000;}
  assert.equal(r.calls.length,4);assert.equal(new Set(r.calls).size,1);assert.deepEqual(r.bodies,[]);
  assert.deepEqual([one(d).pending,one(d).sealed,one(d).last_error],[3,1,'github_request_failed']);
  await d.stop();j.close();
  j=f.open(env);d=f.drain(j,r);                               // restart, still offline
  assert.equal(await d.tick(),false);assert.deepEqual(r.bodies,[]);assert.deepEqual(j.pending(s),[`${s}/1-2`]);
  r.mode=null;f.clock+=600000;                                // reconnect: no append, no tool call
  assert.equal(await settle(d),3);
  assert.deepEqual(r.bodies,range(5));assert.deepEqual([...r.receipts.keys()],[`${s}/1-2`,`${s}/3-4`,`${s}/5-5`]);
  const st=one(d);
  assert.deepEqual([st.pending,st.sealed,st.uploaded,st.last_error,st.halted,st.next_retry_at],[0,0,0,null,false,null]);
  assert.deepEqual(st.frontier.seq,5);assert.equal(st.last_published.batch,`${s}/5-5`);
  const calls=r.calls.length;assert.equal(await d.tick(),false);assert.equal(r.calls.length,calls);
});

check('3 nothing un-acked is evicted; a full quota refuses the append with journal_full and keeps the data',async t=>{
  const f=fixture(t),r=remote();
  f.track(openJournalWriter({dir:f.dir,groupMs:0,limits:{audit:{maxRecords:2,maxBytes:65536}}}));
  const j=f.open(),s=j.bind('audit',github),d=f.drain(j,r);
  assert.equal(await d.append(s,'event',1),1);assert.equal(await d.append(s,'event',2),2);
  await assert.rejects(d.append(s,'event',3),{code:'journal_full'});
  r.mode=offline;
  for(let i=0;i<20;i++){await d.tick();f.clock+=600000;}      // hours offline at the quota: still nothing dropped
  await assert.rejects(d.append(s,'event',3),{code:'journal_full'});
  assert.deepEqual(j.streams('audit')[0].last_seq,2);assert.deepEqual(j.pending(s),[`${s}/1-2`]);
  assert.deepEqual(j.read(`${s}/1-2`).bytes.toString().trimEnd().split('\n').map(l=>JSON.parse(l).body),[1,2]);
  r.mode=null;f.clock+=600000;await settle(d);                // published and acknowledged: only now is room freed
  assert.deepEqual(r.bodies,[1,2]);assert.equal(await d.append(s,'event',3),3);
  await settle(d);assert.deepEqual(r.bodies,[1,2,3]);
});

check('4 retry backs off with a cap and jitter, never busy-loops, and honours retry_after',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github);
  let roll=1;const d=f.drain(j,r,{random:()=>roll,baseMs:1000,capMs:60000});
  j.append(s,'event',1);r.mode=offline;
  const waits=[];
  for(let i=0;i<9;i++){
    assert.equal(await d.tick(),false);
    const wait=Date.parse(one(d).next_retry_at)-f.clock;waits.push(wait);
    const calls=r.calls.length;
    for(let k=0;k<50;k++)await d.tick();                      // before the retry time: no request at all
    f.clock+=wait-1;await d.tick();assert.equal(r.calls.length,calls);
    f.clock+=1;
  }
  assert.deepEqual(waits,[1000,2000,4000,8000,16000,32000,60000,60000,60000]);assert.equal(r.calls.length,9);
  roll=0;await d.tick();assert.equal(Date.parse(one(d).next_retry_at)-f.clock,30000);   // jitter: half to full
  f.clock+=30000;roll=1;
  r.mode={state:'retry',code:'rate_limited',retry_after:900};
  await d.tick();assert.equal(Date.parse(one(d).next_retry_at)-f.clock,900000);assert.equal(one(d).last_error,'rate_limited');
  f.clock+=899999;await d.tick();const calls=r.calls.length;
  r.mode={state:'retry',code:'rate_limited',retry_after:999999};
  f.clock+=1;await d.tick();assert.equal(r.calls.length,calls+1);
  assert.equal(Date.parse(one(d).next_retry_at)-f.clock,3600000);                        // bounded to one hour
  r.mode=null;f.clock+=3600000;await settle(d);
  assert.deepEqual(r.bodies,[1]);assert.deepEqual([one(d).last_error,one(d).next_retry_at],[null,null]);
});

check('4 halted stops only that stream, keeps its data and exposes the code until resumed',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),a=j.bind('audit',github),b=j.bind('tail',github),logs=[];
  const d=f.drain(j,r,{log:m=>logs.push(m)});
  j.append(a,'event',1);j.append(b,'line',2);
  r.mode=x=>x.sink==='audit'?{state:'halted',code:'receipt_divergent'}:r.apply(x);
  await settle(d);for(let i=0;i<20;i++){await d.tick();f.clock+=3600000;}
  assert.equal(r.calls.filter(id=>id.startsWith(a)).length,1);assert.deepEqual(r.bodies,[2]);
  const [sa,sb]=d.status().streams;
  assert.deepEqual([sa.halted,sa.last_error,sa.sealed,sa.next_retry_at],[true,'receipt_divergent',1,null]);
  assert.deepEqual([sb.halted,sb.last_error,sb.sealed],[false,null,0]);
  assert.deepEqual(j.pending(a),[`${a}/1-1`]);assert.equal(j.read(`${a}/1-1`).state,'sealed');
  assert.equal(logs.length,1);assert.match(logs[0],/halted: receipt_divergent \(data kept\)/);
  r.mode=null;await d.tick();assert.deepEqual(r.bodies,[2]);  // still halted
  d.resume(a);await settle(d);assert.deepEqual(r.bodies,[2,1]);
});

check('5 idle: zero requests, zero publishes and zero journal writes over a fake-clock hour',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),requests=[];
  const d=f.drain(j,r,{fetchImpl:async url=>{requests.push(url);throw Error('no network in this test');}});
  j.append(s,'event',1);await settle(d);assert.equal(r.calls.length,1);
  const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file,{readOnly:true}));
  const version=()=>db.prepare('PRAGMA data_version').get().data_version,before=version();
  for(let i=0;i<720;i++){f.clock+=5000;assert.equal(await d.tick(),false);}
  assert.equal(f.clock-start,3600000);assert.equal(r.calls.length,1);assert.deepEqual(requests,[]);
  assert.equal(version(),before);
  const empty=fixture(t),k=empty.open(),e=empty.drain(k,r);k.bind('audit',github);
  for(let i=0;i<720;i++){empty.clock+=5000;assert.equal(await e.tick(),false);}
  assert.equal(r.calls.length,1);
});

check('6 old stream drains to its own destination while the new stream uses the new one (real file publisher)',async t=>{
  const f=fixture(t),oldRoot=f.root('old'),newRoot=f.root('new'),j=f.open(),d=f.drain(j,null);
  const a=j.bind('audit',{kind:'file',path:oldRoot});
  j.append(a,'event',event(1));j.append(a,'event',event(2));
  const b=j.bind('audit',{kind:'file',path:newRoot});assert.notEqual(a,b);
  assert.throws(()=>j.append(a,'event',event(9)),{code:'JOURNAL_STATE'});
  j.append(b,'event',event(3));
  await settle(d);
  assert.deepEqual(lines(oldRoot),['t1','t2']);assert.deepEqual(lines(newRoot),['t3']);
  assert.deepEqual(fs.readdirSync(path.join(oldRoot,'.mcp-receipts/v1')),[a]);
  assert.deepEqual(fs.readdirSync(path.join(newRoot,'.mcp-receipts/v1')),[b]);
  const [sa,sb]=d.status().streams;
  assert.deepEqual([sa.active,sa.destination.path,sa.pending,sa.sealed,sa.frontier.seq],[false,oldRoot,0,0,2]);
  assert.deepEqual([sb.active,sb.destination.path,sb.pending,sb.sealed,sb.frontier.seq],[true,newRoot,0,0,1]);
  j.append(b,'event',event(4));await settle(d);
  assert.deepEqual(lines(oldRoot),['t1','t2']);assert.deepEqual(lines(newRoot),['t3','t4']);
});

check('7 frontier is stored before pruning: after a prune the next batch still proves contiguity',async t=>{
  const f=fixture(t),root=f.root('out'),order=[];
  let j=f.open(),s=j.bind('audit',{kind:'file',path:root});
  const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file,{readOnly:true}));
  const rows=()=>[db.prepare('SELECT count(*) n FROM batches').get().n,db.prepare('SELECT count(*) n FROM records').get().n];
  const stored=()=>db.prepare('SELECT frontier_seq,frontier_sha FROM streams WHERE id=?').get(s);
  let d=f.drain(j,null,{point(name,id){order.push(name);
    if(name==='acked')assert.deepEqual([stored().frontier_seq,rows()[0]],[2,1]);}});  // frontier committed, batch not yet pruned
  j.append(s,'event',event(1));j.append(s,'event',event(2));
  const sha=j.seal(s).sha256;await settle(d);
  assert.deepEqual(order,['published','uploaded','acked','pruned']);
  assert.deepEqual(rows(),[0,0]);assert.deepEqual({...stored()},{frontier_seq:2,frontier_sha:sha});
  assert.equal(j.seal(s),null);                                // empty tables: the frontier still says "sealed through 2"
  await d.stop();j.close();j=f.open();d=f.drain(j,null);      // and survives a restart
  j.append(s,'event',event(3));
  const next=j.seal(s);assert.deepEqual([next.first,next.last,next.id],[3,3,`${s}/3-3`]);
  await settle(d);
  assert.deepEqual(lines(root),['t1','t2','t3']);
  assert.deepEqual(receipts(root,s),['1-2.json','3-3.json']);
  assert.deepEqual(one(d).frontier,{seq:3,sha256:next.sha256});assert.deepEqual(rows(),[0,0]);
});

check('7 acknowledgement is ordered and prune never removes an un-acked batch',async t=>{
  const f=fixture(t),j=f.open({MCP_UPLOAD_BATCH_EVENTS:'1'}),s=j.bind('audit',github);
  for(const n of range(3))j.append(s,'event',n);
  const ids=range(3).map(()=>j.seal(s).id);
  assert.throws(()=>j.ack(ids[0]),{code:'JOURNAL_STATE'});                    // not uploaded
  assert.throws(()=>j.markUploaded(ids[0],null),{code:'JOURNAL_ARGUMENT'});
  j.markUploaded(ids[1],{ok:1});assert.throws(()=>j.ack(ids[1]),{code:'JOURNAL_STATE'});   // earlier batch not acked
  assert.equal(j.prune(s),0);
  j.markUploaded(ids[0],{ok:1});j.markUploaded(ids[0],{ok:1});
  assert.throws(()=>j.markUploaded(ids[0],{ok:2}),{code:'JOURNAL_STATE'});
  j.ack(ids[0]);j.ack(ids[0]);j.ack(ids[1]);
  assert.deepEqual(j.status(s).frontier.seq,2);assert.equal(j.prune(s),2);assert.equal(j.prune(s),0);
  assert.deepEqual(j.pending(s),[ids[2]]);assert.equal(j.read(ids[2]).state,'sealed');
  assert.deepEqual([j.status(s).sealed,j.status(s).uploaded,j.status(s).acked,j.status(s).unsealed],[1,0,0,0]);
  assert.throws(()=>j.ack('nope'),{code:'JOURNAL_STATE'});assert.throws(()=>j.prune('nope'),{code:'JOURNAL_STATE'});
});

check('8 a selector-less (tool-pool) client is refused with unpinned_client before any request',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),requests=[];
  const d=f.drain(j,r,{env:{MCP_UPLOAD_BATCH_MIN_AGE_S:'0',AUDIT_LOG_TOKEN:'fixture-only-token-7731'},fetchImpl:async url=>{requests.push(url);throw Error('none');}});
  j.append(s,'event',1);
  for(let i=0;i<5;i++){await d.tick();f.clock+=3600000;}
  assert.deepEqual([one(d).halted,one(d).last_error,one(d).sealed],[true,'unpinned_client',1]);
  assert.deepEqual(r.calls,[]);assert.deepEqual(requests,[]);assert.deepEqual(j.pending(s),[`${s}/1-1`]);
});

check('8 the drain builds its own repository-ID client: every request goes to /repositories/<id> with the sink token',async t=>{
  const f=fixture(t),j=f.open(),s=j.bind('audit',github),seen=[],logs=[];
  const d=openJournalDrain({journal:j,env:pinned,now:()=>f.clock,sleep:async()=>{},log:m=>logs.push(m),
    fetchImpl:async(url,init)=>{
      seen.push([init.method,new URL(url).pathname,new Headers(init.headers).get('authorization'),init.redirect]);
      return new Response(JSON.stringify({message:'Resource not accessible'}),{status:403});
    }});
  j.append(s,'event',event(1));
  await d.tick();await d.tick();
  assert.deepEqual(seen,[['GET','/repositories/42','Bearer '+pinned.AUDIT_LOG_TOKEN,'error']]);   // real row 8 publisher
  assert.deepEqual([one(d).halted,one(d).last_error],[true,'http_403']);
  assert.ok(!JSON.stringify([logs,d.status()]).includes(pinned.AUDIT_LOG_TOKEN));
  assert.deepEqual(j.pending(s),[`${s}/1-1`]);
});

check('9 JOURNAL_LOCKED on append and during a drain is retried after a short delay, with no loss or duplicate',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github);
  const {DatabaseSync}=await import('node:sqlite'),other=f.track(new DatabaseSync(f.file));
  let held=false;const delays=[];
  const hold=()=>{other.exec('BEGIN IMMEDIATE');held=true;};
  const d=f.drain(j,r,{lockDelayMs:20,sleep:async ms=>{delays.push(ms);if(held){other.exec('COMMIT');held=false;}}});
  hold();assert.equal(await d.append(s,'event',1),1);
  assert.deepEqual(delays,[20]);assert.equal(d.status().lock_retries,1);
  r.mode=b=>{hold();return r.apply(b);};                      // another process takes the lock right after the publish
  assert.equal(await d.tick(),true);
  assert.equal(d.status().lock_retries,2);assert.deepEqual(r.bodies,[1]);assert.equal(r.calls.length,1);
  assert.deepEqual([one(d).sealed,one(d).uploaded,one(d).frontier.seq,one(d).last_error],[0,0,1,null]);
});

check('9 a journal that stays locked refuses the append with JOURNAL_LOCKED and delays the drain; nothing is lost',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github);
  const {DatabaseSync}=await import('node:sqlite'),other=f.track(new DatabaseSync(f.file));
  const d=f.drain(j,r,{lockTries:2,lockDelayMs:1});
  j.append(s,'event',1);
  other.exec('BEGIN IMMEDIATE');
  await assert.rejects(d.append(s,'event',2),{code:'JOURNAL_LOCKED'});
  r.mode=b=>{const out=r.apply(b);other.exec('BEGIN IMMEDIATE');return out;};
  other.exec('COMMIT');
  assert.equal(await d.tick(),false);                         // published remotely, local mark refused by the lock
  assert.deepEqual([one(d).last_error,one(d).halted],['journal_locked',false]);assert.ok(one(d).next_retry_at);
  other.exec('COMMIT');
  assert.deepEqual(j.streams('audit')[0].last_seq,1);assert.equal(j.read(`${s}/1-1`).state,'sealed');
  r.mode=null;f.clock+=600000;await settle(d);                // replay: the receipt answers already_published
  assert.deepEqual(r.bodies,[1]);assert.equal(r.calls.length,2);assert.equal(one(d).frontier.seq,1);
  assert.equal(await d.append(s,'event',2),2);await settle(d);assert.deepEqual(r.bodies,[1,2]);
});

check('10 clean stop waits for the in-flight publish and its acknowledgement; no half-acked batch',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),d=f.drain(j,r);
  j.append(s,'event',1);j.append(s,'event',2);
  let release;const entered=new Promise(ok=>{r.mode=b=>new Promise(done=>{release=()=>done(r.apply(b));ok();});});
  const running=d.tick();await entered;
  let stopped=false;const stop=d.stop().then(x=>{stopped=true;return x;});
  await new Promise(done=>setTimeout(done,50));assert.equal(stopped,false);
  release();assert.deepEqual(await stop,{clean:true});await running;
  assert.deepEqual([one(d).sealed,one(d).uploaded,one(d).frontier.seq,d.status().running],[0,0,2,false]);
  r.mode=null;j.append(s,'event',3);
  assert.equal(await d.tick(),false);assert.equal(r.calls.length,1);     // stopped: nothing new starts
  const again=f.drain(j,r);await settle(again);assert.deepEqual(r.bodies,[1,2,3]);
});

check('10 a stop that runs out of time leaves the batch sealed; the restart publishes it exactly once',async t=>{
  const f=fixture(t),r=remote(),env={};let j=f.open(env),s=j.bind('audit',github);
  const d=f.drain(j,r,{stopMs:30});
  j.append(s,'event',1);
  let release;const entered=new Promise(ok=>{r.mode=b=>new Promise(done=>{const out=r.apply(b);release=()=>done(out);ok();});});
  const running=d.tick();await entered;                       // applied remotely, answer still on the wire
  assert.deepEqual(await d.stop(),{clean:false});
  assert.equal(j.read(`${s}/1-1`).state,'sealed');
  j.close();release();await running;                          // the late answer meets a closed journal: no half state
  j=f.open(env);r.mode=null;
  assert.equal(j.read(`${s}/1-1`).state,'sealed');
  const again=f.drain(j,r);await settle(again);
  assert.deepEqual(r.bodies,[1]);assert.equal(r.receipts.size,1);
  assert.deepEqual([one(again).sealed,one(again).frontier.seq,one(again).last_published.state],[0,1,'already_published']);
});

check('status reports every bound stream, and start() drains on its own timer',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github);
  const d=f.drain(j,r,{pollMs:10});
  assert.deepEqual(d.status(),{running:false,code:null,lock_retries:0,streams:[{stream:s,sink:'audit',active:true,destination:github,
    pending:0,sealed:0,uploaded:0,frontier:{seq:0,sha256:null},last_published:null,last_error:null,halted:false,next_retry_at:null}]});
  j.append(s,'event',1);d.start();d.start();assert.equal(d.status().running,true);
  for(let i=0;i<200&&!r.bodies.length;i++)await new Promise(done=>setTimeout(done,10));
  j.append(s,'event',2);
  for(let i=0;i<200&&r.bodies.length<2;i++)await new Promise(done=>setTimeout(done,10));
  assert.deepEqual(await d.stop(),{clean:true});
  assert.deepEqual(r.bodies,[1,2]);
  assert.deepEqual(one(d).last_published,{batch:`${s}/2-2`,at:new Date(f.clock).toISOString(),state:'published',commit_sha:'c'.repeat(40)});
});

// ---- 11: the local.mjs test switch. The real entry point as a child process, no network needed. ----
const LOCAL=fileURLToPath(new URL('../local.mjs',import.meta.url));
const hello=[{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'t',version:'1'}}},
  {jsonrpc:'2.0',method:'notifications/initialized'},{jsonrpc:'2.0',id:2,method:'tools/list'}].map(m=>JSON.stringify(m));
// Ends the input once `until()` is true (or at once when there is nothing to wait for).
function runLocal(extra,until=()=>true){
  return new Promise(resolve=>{
    const env={PATH:process.env.PATH,SYSTEMROOT:process.env.SYSTEMROOT,TEMP:process.env.TEMP,TMP:process.env.TMP,
      HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,MCP_GH_PAT:'not-a-real-token',REMOTE_MCP_URL:'off',
      ALLOWED_OWNERS:'probe',AUDIT_SINK:'off',...extra};
    const child=spawn(process.execPath,[LOCAL],{env,stdio:['pipe','pipe','pipe']});
    let out='',err='',waited=0;
    child.stdout.on('data',c=>{out+=c;});child.stderr.on('data',c=>{err+=c;});
    child.on('close',code=>resolve({code,out,err}));
    for(const l of hello)child.stdin.write(l+'\n');
    const poll=setInterval(()=>{if(until()||(waited+=50)>=30000){clearInterval(poll);child.stdin.end();}},50);
  });
}
const temp=t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'switch-')));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5}));return tmp;
};

test('journal drain: 11 local.mjs names the drain once, behind the exact test switch',()=>{
  const source=fs.readFileSync(LOCAL,'utf8'),hits=source.split('\n').filter(l=>/journal/i.test(l)&&!l.trim().startsWith('//'));
  assert.deepEqual(hits,['if (env.MCP_JOURNAL_DRAIN_TEST === "1") (await import("./journal-drain.mjs")).startTestDrain({ env, log });']);
});
test('journal drain: 11 switch off (unset or any value but "1"): same stdout and stderr, no journal created',{timeout:120000},async t=>{
  const tmp=temp(t),dir=path.join(tmp,'journal'),base=await runLocal({});
  assert.equal(base.code,0);assert.equal(base.out.trimEnd().split('\n').length,2);assert.equal(JSON.parse(base.out.split('\n')[0]).id,1);
  for(const value of [undefined,'','0','true','on','1 ','01']){
    const r=await runLocal({MCP_JOURNAL_DIR:dir,...(value===undefined?{}:{MCP_JOURNAL_DRAIN_TEST:value})});
    assert.equal(r.code,0);assert.equal(r.out,base.out);assert.equal(r.err,base.err);
    assert.equal(fs.existsSync(dir),false);
  }
  assert.ok(!/journal/i.test(base.err));
});
test('journal drain: 11 switch on without MCP_JOURNAL_DIR: says so on stderr, stdout unchanged',{timeout:60000},async()=>{
  const base=await runLocal({}),r=await runLocal({MCP_JOURNAL_DRAIN_TEST:'1'});
  assert.equal(r.code,0);assert.equal(r.out,base.out);
  assert.match(r.err,/journal drain \(test switch\): MCP_JOURNAL_DIR is not set; drain not started/);
});
test('journal drain: 11 switch on without node:sqlite: one notice, no journal, stdout unchanged',
  {skip:supported&&'unsupported runtime only',timeout:60000},async t=>{
  const tmp=temp(t),dir=path.join(tmp,'journal'),base=await runLocal({});
  const r=await runLocal({MCP_JOURNAL_DRAIN_TEST:'1',MCP_JOURNAL_DIR:dir});
  assert.equal(r.code,0);assert.equal(r.out,base.out);assert.equal(fs.existsSync(dir),false);
  assert.match(r.err,/journal: unavailable/);assert.ok(!/drain \(test switch\): started/.test(r.err));
});
check('11 switch on: local.mjs replays a journal left by an earlier run, once, while serving the same stdout',async t=>{
  const tmp=temp(t),dir=path.join(tmp,'journal'),root=path.join(tmp,'out');fs.mkdirSync(root);
  const j=openJournalBatch({dir,env:{},now:()=>start}),s=j.bind('audit',{kind:'file',path:root});
  j.append(s,'event',event(1));j.append(s,'event',event(2));j.close();
  const receipt=path.join(root,'.mcp-receipts/v1',s,'1-2.json'),base=await runLocal({});
  const on={MCP_JOURNAL_DRAIN_TEST:'1',MCP_JOURNAL_DIR:dir};
  const idle=()=>{                                              // published, acknowledged and pruned
    if(!fs.existsSync(receipt))return false;
    const k=openJournalBatch({dir,env:{}});try{return k.status(s).frontier.seq===2&&k.status(s).acked===0;}catch{return false;}finally{k.close();}
  };
  const r=await runLocal(on,idle);
  assert.equal(r.code,0);assert.equal(r.out,base.out);assert.match(r.err,/journal drain \(test switch\): started/);
  assert.deepEqual(lines(root),['t1','t2']);assert.equal(idle(),true);
  const again=await runLocal(on);                               // nothing left: a second start changes nothing
  assert.equal(again.code,0);assert.equal(again.out,base.out);assert.deepEqual(lines(root),['t1','t2']);
  assert.deepEqual(receipts(root,s),['1-2.json']);
});

// ---- hardening B ----
const counts=(j,s)=>{const i=j.status(s);return [i.unsealed,i.sealed,i.uploaded,i.acked];};
check('D1 acknowledged rows are pruned on the next idle poll (kill between ack and prune on the last batch)',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),points=[];
  j.append(s,'event',1);const b=j.seal(s);j.markUploaded(b.id,{ok:1});j.ack(b.id);   // as left by a kill after ack
  assert.deepEqual([counts(j,s),j.status(s).frontier.seq],[[0,0,0,1],1]);
  const d=f.drain(j,r,{point:n=>points.push(n)});
  assert.equal(await d.tick(),false);                         // one idle poll
  assert.deepEqual([counts(j,s),j.status(s).frontier.seq],[[0,0,0,0],1]);assert.deepEqual(r.calls,[]);
  const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file,{readOnly:true}));
  assert.deepEqual([db.prepare('SELECT count(*) n FROM batches').get().n,db.prepare('SELECT count(*) n FROM records').get().n],[0,0]);
  assert.equal(await d.tick(),false);assert.deepEqual(points,['pruned']);   // nothing left: no second prune
});
check('D1 a halted stream still gives its acknowledged rows back',async t=>{
  const f=fixture(t),r=remote(),j=f.open({MCP_UPLOAD_BATCH_EVENTS:'1'}),s=j.bind('audit',github),d=f.drain(j,r);
  j.append(s,'event',1);j.append(s,'event',2);
  r.mode={state:'halted',code:'receipt_divergent'};
  await d.tick();assert.deepEqual([one(d).halted,counts(j,s)],[true,[1,1,0,0]]);
  j.markUploaded(`${s}/1-1`,{ok:1});j.ack(`${s}/1-1`);         // (an operator finished the batch by hand)
  await d.tick();
  assert.deepEqual([one(d).halted,counts(j,s),j.status(s).frontier.seq],[true,[1,0,0,0],1]);
});

check('D2 resume() rebuilds the client: a 401 pause and a 403 pause both recover with a rotated token',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),seen=[],logs=[];
  const env={...pinned,AUDIT_LOG_TOKEN:'old-token-000001'};
  const answers={old:401,mid:403,new:200};
  const fetchImpl=async(url,init)=>{
    const who=/(old|mid|new)-token-/.exec(new Headers(init.headers).get('authorization'))[1];seen.push(who);
    return new Response(JSON.stringify(answers[who]===200?{id:42,private:true,full_name:'owner/private'}:{message:'no'}),
      {status:answers[who],headers:{'content-type':'application/json'}});
  };
  // The drain's own sink-auth client is real; the publisher asks for the repository, then applies.
  const viaClient=async(gh,b)=>{
    try{await gh('GET','/repositories/42');}catch(e){return {state:'halted',code:e.code};}
    return r.apply(b);
  };
  const d=f.drain(j,null,{env,fetchImpl,publishers:{github:viaClient},log:m=>logs.push(m)});
  j.append(s,'event',1);
  await d.tick();assert.deepEqual([one(d).halted,one(d).last_error],[true,'http_401']);
  const first=seen.length;assert.ok(first>=1);assert.deepEqual(new Set(seen),new Set(['old']));
  env.AUDIT_LOG_TOKEN='mid-token-000002';
  for(let i=0;i<3;i++)await d.tick();assert.equal(seen.length,first);       // rotated but not resumed: no request
  d.resume(s);await d.tick();
  assert.deepEqual(seen.slice(first),['mid']);assert.deepEqual([one(d).halted,one(d).last_error],[true,'http_403']);
  d.resume(s);await d.tick();
  assert.deepEqual(seen.slice(first),['mid','mid']);                         // resumed, same token: one more try, no loop
  assert.deepEqual([one(d).halted,one(d).last_error],[true,'http_403']);
  env.AUDIT_LOG_TOKEN='new-token-000003';d.resume(s);await settle(d);
  assert.deepEqual(seen.slice(first+2),['new']);assert.deepEqual(r.bodies,[1]);
  assert.deepEqual([one(d).halted,one(d).last_error,one(d).frontier.seq],[false,null,1]);
  assert.ok(!JSON.stringify([logs,d.status()]).includes('-token-'));
});

check('D7 JOURNAL_IO during mark, ack and prune backs off with journal_io and repeats; it never halts',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github);
  const fail={markUploaded:1,ack:1,prune:1},calls=[],flaky={...j};
  for(const name of Object.keys(fail))flaky[name]=(...a)=>{
    calls.push(name);
    if(fail[name]-->0)throw Object.assign(Error('journal operation failed'),{code:'JOURNAL_IO'});
    return j[name](...a);
  };
  const d=f.drain(flaky,r);
  j.append(s,'event',1);
  for(const [failed,state] of [['markUploaded',[0,1,0,0]],['ack',[0,0,1,0]],['prune',[0,0,0,1]]]){
    assert.equal(await d.tick(),false);assert.equal(calls.at(-1),failed);
    assert.deepEqual([one(d).last_error,one(d).halted],['journal_io',false]);assert.ok(one(d).next_retry_at);
    assert.deepEqual(counts(j,s),state);
    const n=calls.length,sent=r.calls.length;await d.tick();
    assert.deepEqual([calls.length,r.calls.length],[n,sent]);              // waits for the retry time
    f.clock+=600000;
  }
  await d.tick();
  assert.deepEqual(r.bodies,[1]);assert.equal(r.calls.length,2);            // the second call was answered already_published
  assert.deepEqual([one(d).last_error,one(d).halted,one(d).next_retry_at,counts(j,s),j.status(s).frontier.seq],
    [null,false,null,[0,0,0,0],1]);
});
check('D7 other journal errors (corrupt) still halt the stream',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github);
  const d=f.drain({...j,markUploaded(){throw Object.assign(Error('x'),{code:'JOURNAL_CORRUPT'});}},r);
  j.append(s,'event',1);await d.tick();
  assert.deepEqual([one(d).halted,one(d).last_error,counts(j,s)],[true,'journal_corrupt',[0,1,0,0]]);
});

const claimFiles=dir=>fs.readdirSync(dir).filter(n=>n.startsWith('.drain-claim-'));
check('D4 a second drainer on the same journal reports drain_locked, does nothing and halts nothing',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),a=f.drain(j,r),b=f.drain(j,r);
  j.append(s,'event',1);
  assert.deepEqual(claimFiles(f.dir),[]);r.mode=offline;
  assert.equal(await a.tick(),false);assert.equal(claimFiles(f.dir).length,1);assert.equal(a.status().code,null);
  r.mode=null;
  for(let i=0;i<5;i++){assert.equal(await b.tick(),false);f.clock+=600000;}
  assert.equal(b.status().code,'drain_locked');assert.equal(r.calls.length,1);assert.equal(claimFiles(f.dir).length,1);
  assert.deepEqual([one(b).halted,one(b).last_error,one(b).sealed],[false,null,1]);
  assert.deepEqual(await a.stop(),{clean:true});              // (its clean-stop pass publishes the waiting batch)
  assert.deepEqual(claimFiles(f.dir),[]);assert.deepEqual(r.bodies,[1]);
  j.append(s,'event',2);await settle(b);                      // the first is gone: the second takes over
  assert.equal(b.status().code,null);assert.deepEqual(r.bodies,[1,2]);assert.equal(claimFiles(f.dir).length,1);
  await b.stop();assert.deepEqual(claimFiles(f.dir),[]);
});
// Same stale rules as the file root claim (journal-claim.mjs): pid + OS start identity, else the heartbeat lease.
check('B-W4 two drain handles serialize bind and append in SQLite while only one publishes',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),k=f.open();
  const a=f.drain(j,r),b=f.drain(k,r);
  try {
    const [s,same]=await Promise.all([a.bind('audit',github),b.bind('audit',github)]);
    assert.equal(s,same);
    await a.tick();
    assert.equal(await b.tick(),false);
    assert.equal(b.status().code,'drain_locked');
    assert.deepEqual((await Promise.all([a.append(s,'event','one'),b.append(s,'event','two')])).sort(),[1,2]);
    const other=await b.bind('audit',{...github,branch:'ops/new'});
    assert.notEqual(other,s);
    await assert.rejects(a.append(s,'event','stale'),{code:'JOURNAL_STATE'});
    assert.equal(await a.append(other,'event','three'),1);
    await settle(a);
    assert.deepEqual(r.bodies.sort(),['one','three','two']);
    assert.equal(await b.tick(),false);
    assert.equal(r.calls.length,2);
  } finally { await a.stop(); await b.stop(); }
});
const wrongIdentity=process.platform==='win32'?'win1':process.platform==='linux'?'linux0':'ps'+'0'.repeat(64);
const age=(file,ms)=>{const then=new Date(Date.now()-ms);fs.utimesSync(file,then,then);};
check('D4 a claim of a dead process, or of a live pid with another OS start identity, is stale and removed',async t=>{
  if (!await claimScope()) return t.skip('OS boot scope unavailable');
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),id='11111111-2222-3333-4444-555555555555';
  let dead=4194000;for(;;dead--){try{process.kill(dead,0);}catch(e){if(e.code==='ESRCH')break;}}
  // (this very process under another start identity = a reused pid)
  const stale=await Promise.all([[dead,null],[dead,wrongIdentity],[process.pid,wrongIdentity]]
    .map(([pid,start])=>scopedClaimName('.drain-claim-',pid,start,id,{})));
  for(const n of stale)fs.writeFileSync(path.join(f.dir,n),'');
  j.append(s,'event',1);
  const d=f.drain(j,r);await settle(d);
  assert.deepEqual(r.bodies,[1]);assert.equal(d.status().code,null);
  for(const n of stale)assert.equal(fs.existsSync(path.join(f.dir,n)),false);
  const [own]=claimFiles(f.dir);assert.equal(claimFiles(f.dir).length,1);
  assert.match(own,new RegExp(`^\\.drain-claim-${process.pid}-(linux\\d+|win\\d+|ps[a-f0-9]{64}|unknown)-[a-f0-9-]+\\.b[a-f0-9]{64}$`));
  await d.stop();assert.deepEqual(claimFiles(f.dir),[]);
});
for(const label of ['unknown identity','malformed name'])check(`D4 a claim with ${label} blocks while its heartbeat is fresh, then expires`,async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),logs=[];
  const name=label==='malformed name'?'.drain-claim-not-a-claim':`.drain-claim-${process.pid}-unknown-abc`,odd=path.join(f.dir,name);
  fs.writeFileSync(odd,'');
  const d=f.drain(j,r,{log:m=>logs.push(m)});j.append(s,'event',1);
  assert.equal(await d.tick(),false);assert.equal(d.status().code,'drain_locked');
  age(odd,100000);                                             // inside the 120 s lease: still blocks
  assert.equal(await d.tick(),false);assert.equal(d.status().code,'drain_locked');
  assert.deepEqual(claimFiles(f.dir),[name]);assert.deepEqual(r.calls,[]);
  assert.deepEqual([one(d).halted,one(d).last_error],[false,null]);
  age(odd,125000);                                             // no heartbeat for longer than the lease
  await settle(d);
  assert.deepEqual(r.bodies,[1]);assert.equal(d.status().code,null);assert.equal(fs.existsSync(odd),false);
  assert.equal(logs.filter(m=>m.includes('drain_locked')).length,1);
  await d.stop();assert.deepEqual(claimFiles(f.dir),[]);
});
check('D4 the holder refreshes its claim (heartbeat), so a long-running drainer is not taken for dead',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),d=f.drain(j,r);
  t.mock.timers.enable({apis:['setInterval']});
  j.append(s,'event',1);await settle(d);
  const [name]=claimFiles(f.dir),file=path.join(f.dir,name);
  age(file,500000);const old=fs.statSync(file).mtimeMs;
  t.mock.timers.tick(29999);assert.equal(fs.statSync(file).mtimeMs,old);
  t.mock.timers.tick(1);                                       // 30 s: a quarter of the lease
  assert.ok(Date.now()-fs.statSync(file).mtimeMs<60000);
  await d.stop();assert.deepEqual(claimFiles(f.dir),[]);
  t.mock.timers.tick(60000);assert.deepEqual(claimFiles(f.dir),[]);   // no beat after release
});
check('W3 a locked-out drainer creates no claim file on any poll and logs drain_locked once per episode',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),logs=[];
  const a=f.drain(j,r),b=f.drain(j,r,{log:m=>logs.push(m)});
  j.append(s,'event',1);r.mode=offline;await a.tick();r.mode=null;
  const held=claimFiles(f.dir);assert.equal(held.length,1);
  const opened=[],open=fs.openSync;
  fs.openSync=(file,...rest)=>{if(String(file).includes('.drain-claim-'))opened.push(path.basename(String(file)));return open(file,...rest);};
  t.after(()=>{fs.openSync=open;});
  for(let i=0;i<6;i++){assert.equal(await b.tick(),false);assert.deepEqual(claimFiles(f.dir),held);f.clock+=600000;}
  assert.deepEqual(opened,[]);                                 // nothing created, nothing deleted
  assert.equal(b.status().code,'drain_locked');
  assert.deepEqual(logs,['journal drain: drain_locked (another drainer holds this journal; waiting, data kept)']);
  await a.stop();await settle(b);                              // episode over: b claims (one file) and works
  assert.equal(opened.length,1);assert.equal(b.status().code,null);assert.deepEqual(r.bodies,[1]);
  assert.equal(logs.length,1);
  // b loses its claim to nobody; a new drainer c is locked out and says so once, on its own log
  const more=[],c=f.drain(j,r,{log:m=>more.push(m)});
  for(let i=0;i<3;i++)assert.equal(await c.tick(),false);
  assert.equal(more.filter(m=>m.includes('drain_locked')).length,1);assert.equal(opened.length,1);
  await b.stop();await c.tick();assert.equal(c.status().code,null);await c.stop();
  assert.deepEqual(claimFiles(f.dir),[]);
});

const aged=(extra={})=>{const env={...pinned,...extra};if(!('MCP_UPLOAD_BATCH_MIN_AGE_S' in extra))delete env.MCP_UPLOAD_BATCH_MIN_AGE_S;return env;};
const size=b=>b.bytes.toString().trimEnd().split('\n').length;
check('D5 trickle of one record per 5 s for 2 minutes becomes 4 commits (default 30 s), not 24',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),d=f.drain(j,r,{env:aged()}),sizes=[];
  r.mode=b=>{sizes.push(size(b));return r.apply(b);};
  for(let i=0;i<24;i++){j.append(s,'event',i+1);await settle(d);f.clock+=5000;}
  assert.equal(f.clock-start,120000);assert.deepEqual(sizes,[7,7,7]);
  assert.deepEqual([one(d).pending,one(d).sealed],[3,0]);     // the last three are 15 s old at most
  assert.deepEqual(await d.stop(),{clean:true});              // clean stop seals and sends what waits
  assert.deepEqual(sizes,[7,7,7,3]);assert.deepEqual(r.bodies,range(24));
  assert.deepEqual([one(d).pending,one(d).sealed,one(d).frontier.seq],[0,0,24]);
});
check('D5 MCP_UPLOAD_BATCH_MIN_AGE_S=0 is the old eager behaviour; other values move the wait; bad values are refused',async t=>{
  for(const [age,expected] of [['0',24],['10',8],['60',1]]){
    const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),d=f.drain(j,r,{env:aged({MCP_UPLOAD_BATCH_MIN_AGE_S:age})});
    for(let i=0;i<24;i++){j.append(s,'event',i+1);await settle(d);f.clock+=5000;}
    assert.equal(r.calls.length,expected,`age ${age}`);
    await d.stop();assert.deepEqual(r.bodies,range(24));
  }
  const f=fixture(t),j=f.open();
  for(const bad of ['','-1','1.5','x','86401',' 5'])
    assert.throws(()=>f.drain(j,null,{env:aged({MCP_UPLOAD_BATCH_MIN_AGE_S:bad})}),{code:'JOURNAL_ARGUMENT'});
});
check('D5 a full batch (event or byte limit) is sealed at once; a clock that went backwards does not hold records',async t=>{
  const f=fixture(t),r=remote(),j=f.open({MCP_UPLOAD_BATCH_EVENTS:'4',MCP_UPLOAD_BATCH_KIB:'1'}),s=j.bind('audit',github);
  const d=f.drain(j,r,{env:aged()});
  for(const n of [1,2,3]){j.append(s,'event',n);await settle(d);}
  assert.deepEqual(r.calls,[]);assert.equal(j.status(s).full,false);
  j.append(s,'event',4);assert.equal(j.status(s).full,true);await settle(d);
  assert.deepEqual(r.bodies,[1,2,3,4]);                        // full by count, age 0
  j.append(s,'event','x'.repeat(900));assert.equal(j.status(s).full,true);await settle(d);
  assert.equal(r.calls.length,2);                              // full by bytes, age 0
  j.append(s,'event',6);await settle(d);assert.equal(r.calls.length,2);
  assert.deepEqual([j.status(s).oldest_ms,j.status(s).full],[f.clock,false]);
  f.clock-=3600000;await settle(d);assert.equal(r.calls.length,3);
});
check('D5 while a young record waits the drain sends nothing and writes nothing to the journal',async t=>{
  const f=fixture(t),r=remote(),j=f.open(),s=j.bind('audit',github),d=f.drain(j,r,{env:aged()});
  j.append(s,'event',1);
  const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file,{readOnly:true}));
  const version=()=>db.prepare('PRAGMA data_version').get().data_version,before=version();
  for(let i=0;i<5;i++){f.clock+=5000;assert.equal(await d.tick(),false);}
  assert.deepEqual(r.calls,[]);assert.equal(version(),before);assert.deepEqual([one(d).pending,one(d).sealed],[1,0]);
  f.clock+=5000;await settle(d);assert.deepEqual(r.bodies,[1]);
});

check('D6 drain.bind resolves a file root once (bindFileRoot), stores realPath and hands it to the publisher',async t=>{
  const f=fixture(t),j=f.open(),root=path.join(f.tmp,'made','by-bind');
  let seenDestination;const real=(await import('../journal-file.mjs')).publishBatch;
  const d=f.drain(j,null,{publishers:{file:b=>{seenDestination=b.destination;return real(b);}}});
  const s=await d.bind('audit',{kind:'file',path:root});
  assert.equal(fs.statSync(root).isDirectory(),true);
  const [info]=j.streams('audit');
  assert.deepEqual([info.destination,info.realPath],[{kind:'file',path:root},fs.realpathSync.native(root)]);
  assert.equal(await d.bind('audit',{kind:'file',path:root}),s);                    // same root: same stream
  j.append(s,'event',event(1));await settle(d);
  assert.deepEqual(seenDestination,{kind:'file',path:root,realPath:fs.realpathSync.native(root)});
  assert.deepEqual(lines(root),['t1']);
  assert.equal(await d.bind('tail',github),j.streams('tail')[0].id);                // other kinds pass through
  await assert.rejects(d.bind('audit',{kind:'file',path:'relative'}));
  const notDir=path.join(f.tmp,'plain');fs.writeFileSync(notDir,'');
  await assert.rejects(d.bind('audit',{kind:'file',path:notDir}));
  assert.equal(j.streams('audit').length,1);
});
check('D6 a root path that later leads elsewhere halts with dest_mismatch; a new bind starts a new stream',async t=>{
  const f=fixture(t),j=f.open(),d=f.drain(j,null),a=f.root('a'),b=f.root('b'),link=path.join(f.tmp,'link');
  for(const p of [a,b])fs.mkdirSync(path.join(p,'logs'));
  try{fs.symlinkSync(a,link,'junction');}catch(e){if(process.platform==='win32')return t.skip('cannot create a junction here');throw e;}
  const root=path.join(link,'logs'),A=fs.realpathSync.native(path.join(a,'logs')),B=fs.realpathSync.native(path.join(b,'logs'));
  const s=await d.bind('audit',{kind:'file',path:root});
  assert.equal(j.streams('audit')[0].realPath,A);
  j.append(s,'event',event(1));await settle(d);assert.deepEqual(lines(A),['t1']);
  fs.rmSync(link,{force:true});fs.symlinkSync(b,link,'junction');                     // same path, another place
  j.append(s,'event',event(2));await settle(d);
  assert.deepEqual([one(d).halted,one(d).last_error,one(d).sealed],[true,'dest_mismatch',1]);
  assert.deepEqual(fs.readdirSync(B),[]);assert.deepEqual(lines(A),['t1']);
  const next=await d.bind('audit',{kind:'file',path:root});assert.notEqual(next,s);
  assert.deepEqual(j.streams('audit').map(x=>[x.id,x.active,x.realPath]),[[s,false,A],[next,true,B]]);
  j.append(next,'event',event(3));await settle(d);
  assert.deepEqual(lines(B),['t3']);assert.deepEqual(j.pending(s),[`${s}/2-2`]);        // old data kept, never re-routed
});
