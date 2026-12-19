// Hardening B (T1, T3, D3): the drain with the REAL GitHub publisher (journal-github.mjs) and the
// real pinned client (sink-auth.mjs) against a fake GitHub (fake-github.mjs): in process and over
// loopback HTTP, and across SIGKILL of a real child process.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {journalAvailable} from '../journal-store.mjs';
import {openJournalBatch} from '../journal-batch.mjs';
import {openJournalDrain} from '../journal-drain.mjs';
import {openFakeGithub,toFake} from './fake-github.mjs';

const supported=journalAvailable().ok;
const token='fixture-only-token-7731';
const env={MCP_UPLOAD_BATCH_MIN_AGE_S:'0',MCP_AUDIT_UPLOAD_AUTH:'token',AUDIT_LOG_TOKEN:token};
const start=Date.parse('2026-12-18T10:00:00.000Z'),day='github-mcp-audit/2026-12/2026-12-18.jsonl';
const dest=(repo_id=42,full_name='owner/private')=>({kind:'github',repo_id,full_name,branch:'ops/logs'});
const event=n=>({conn:'pc',tool:'t'+n,decision:'allow'});
const tools=text=>text.trimEnd().split('\n').map(l=>JSON.parse(l).tool);
const shard=(s,range)=>`.mcp-receipts/v1/${s}/00000000/${range}.json`,checkpoint=s=>`.mcp-receipts/v1/${s}/frontier.json`;
const iso=ms=>new Date(ms).toISOString();
const one=d=>{const s=d.status().streams;assert.equal(s.length,1);return s[0];};
async function settle(d){let n=0;while(await d.tick())assert.ok(++n<100);return n;}

function both(name,fn){
  for(const wire of ['local','HTTP'])test(`journal drain + real GitHub publisher (${wire}): ${name}`,
    {skip:!supported&&'requires unflagged node:sqlite',timeout:60000},async t=>{
    const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'drain-gh-'))),handles=[];
    const fake=openFakeGithub({repos:{42:'owner/private',43:'owner/second'}});
    t.after(async()=>{try{for(const h of handles)h.close();await fake.close();}finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5});}});
    const f={tmp,fake,clock:start,logs:[],
      open:(e={})=>{const j=openJournalBatch({dir:path.join(tmp,'journal'),env:e,now:()=>f.clock});handles.push(j);return j;}};
    const fetchImpl=toFake(fake,wire==='HTTP'?await fake.listen():null);
    f.drain=(journal,opts={})=>openJournalDrain({journal,env,now:()=>f.clock,sleep:async()=>{},random:()=>1,fetchImpl,
      log:m=>f.logs.push(m),...opts});
    await fn(f,t);
    assert.deepEqual(fake.state.invalid,[]);
    assert.ok(!JSON.stringify(f.logs).includes(token));
  });
}

both('T1 seal, publish, mark, ack, prune: every record once on the branch, receipts sharded, checkpoint current',async f=>{
  const j=f.open({MCP_UPLOAD_BATCH_EVENTS:'2'}),s=j.bind('audit',dest()),d=f.drain(j);
  for(const n of [1,2,3])j.append(s,'event',event(n));
  assert.equal(await settle(d),2);
  assert.deepEqual(f.fake.files(),[shard(s,'1-2'),shard(s,'3-3'),checkpoint(s),day]);
  assert.deepEqual(tools(f.fake.read(day)),['t1','t2','t3']);assert.equal(f.fake.commits(),2);
  const sealed=JSON.parse(f.fake.read(checkpoint(s)));
  assert.deepEqual([sealed.schema,sealed.through,sealed.receipts],[1,3,2]);
  assert.deepEqual([one(d).pending,one(d).sealed,one(d).uploaded,one(d).frontier.seq,one(d).halted,one(d).last_error],[0,0,0,3,false,null]);
  assert.deepEqual([one(d).last_published.state,one(d).last_published.commit_sha,one(d).frontier.sha256],
    ['published',f.fake.head(),sealed.sha256]);
  assert.deepEqual(j.status(s).acked,0);
  const n=f.fake.state.seen.length;
  for(let i=0;i<3;i++)assert.equal(await d.tick(),false);                         // idle: no request at all
  assert.equal(f.fake.state.seen.length,n);
  assert.ok(f.fake.state.seen.every(([,p])=>p.startsWith('/repositories/42')));   // by ID only, never by name
});

both('T1 a batch that is on the branch but not marked locally is answered already_published: no second commit',async f=>{
  const j=f.open(),s=j.bind('audit',dest());
  j.append(s,'event',event(1));j.append(s,'event',event(2));
  // First drain publishes, then "dies" before the local mark: the journal still holds the sealed batch.
  const dead=f.drain({...j,markUploaded(){throw Object.assign(Error('killed here'),{code:'JOURNAL_CLOSED'});}});
  await dead.tick();
  assert.equal(f.fake.commits(),1);assert.deepEqual([j.status(s).sealed,j.status(s).frontier.seq],[1,0]);
  await dead.stop();
  const d=f.drain(j);await settle(d);
  assert.equal(f.fake.commits(),1);assert.deepEqual(tools(f.fake.read(day)),['t1','t2']);
  assert.deepEqual([one(d).last_published.state,one(d).last_published.commit_sha,one(d).sealed,one(d).frontier.seq],
    ['already_published',f.fake.head(),0,2]);
});

both('T3 destination changed to another repository: the old stream drains to the old repo_id, the new one to the new',async f=>{
  const j=f.open({MCP_UPLOAD_BATCH_EVENTS:'2'}),old=j.bind('audit',dest(42,'owner/private'));
  for(const n of [1,2,3])j.append(old,'event',event(n));
  const fresh=j.bind('audit',dest(43,'owner/second'));assert.notEqual(fresh,old);
  for(const n of [4,5])j.append(fresh,'event',event(n));
  assert.throws(()=>j.append(old,'event',event(6)));                              // the old stream takes no new records
  const d=f.drain(j);await settle(d);
  assert.deepEqual(tools(f.fake.read(day,42)),['t1','t2','t3']);
  assert.deepEqual(tools(f.fake.read(day,43)),['t4','t5']);
  assert.deepEqual(f.fake.files(42),[shard(old,'1-2'),shard(old,'3-3'),checkpoint(old),day]);
  assert.deepEqual(f.fake.files(43),[shard(fresh,'1-2'),checkpoint(fresh),day]);
  assert.deepEqual([f.fake.commits(42),f.fake.commits(43)],[2,1]);
  assert.deepEqual(d.status().streams.map(x=>[x.stream,x.active,x.destination.repo_id,x.pending,x.sealed,x.frontier.seq,x.halted]),
    [[old,false,42,0,0,3,false],[fresh,true,43,0,0,2,false]]);
  // Every write went to the repository of its own stream.
  const writes=id=>f.fake.state.seen.filter(([m,p])=>m!=='GET'&&p.startsWith(`/repositories/${id}/`)).length;
  assert.deepEqual([writes(42),writes(43)],[12,6]);
});

both('T3 the old repository refuses (gone): only the old stream halts, with its data; the new one keeps publishing',async f=>{
  const j=f.open(),old=j.bind('audit',dest(41,'owner/gone'));
  j.append(old,'event',event(1));
  const fresh=j.bind('audit',dest(43,'owner/second'));j.append(fresh,'event',event(2));
  const d=f.drain(j);await settle(d);
  assert.deepEqual(d.status().streams.map(x=>[x.stream,x.halted,x.last_error,x.sealed,x.frontier.seq]),
    [[old,true,'dest_mismatch',1,0],[fresh,false,null,0,1]]);
  assert.deepEqual(tools(f.fake.read(day,43)),['t2']);assert.deepEqual(f.fake.files(42),[]);
});

const quota={'x-ratelimit-limit':'5000','x-ratelimit-remaining':'0','x-ratelimit-reset':'1797650000'};
both('D3 primary limit (403, x-ratelimit-remaining 0) and secondary limit (429, retry-after) are retry/rate_limited; the drain waits as told',async f=>{
  const j=f.open(),s=j.bind('audit',dest()),d=f.drain(j),seen=()=>f.fake.state.seen.length;
  j.append(s,'event',event(1));
  f.fake.refuse({method:'GET',path:'/repositories/42',status:403,headers:quota,message:'API rate limit exceeded'});
  assert.equal(await d.tick(),false);
  assert.deepEqual([one(d).last_error,one(d).halted,one(d).sealed,one(d).next_retry_at],['rate_limited',false,1,iso(start+1000)]);
  let n=seen();assert.equal(n,1);
  f.clock+=999;await d.tick();assert.equal(seen(),n);                              // own backoff: nothing is sent
  f.clock+=1;
  f.fake.refuse({method:'POST',path:'/git/blobs',status:429,headers:{'retry-after':'120'},message:'secondary rate limit'});
  assert.equal(await d.tick(),false);
  assert.deepEqual([one(d).last_error,one(d).halted,one(d).sealed,one(d).next_retry_at],
    ['rate_limited',false,1,iso(start+1000+120000)]);                              // retry_after wins over the 2 s backoff
  assert.equal(f.fake.commits(),0);n=seen();
  f.clock+=119999;for(let i=0;i<3;i++)await d.tick();assert.equal(seen(),n);
  f.clock+=1;await settle(d);                                                     // same client: it was never paused
  assert.deepEqual([one(d).last_error,one(d).halted,one(d).next_retry_at,one(d).frontier.seq],[null,false,null,1]);
  assert.equal(f.fake.commits(),1);assert.deepEqual(tools(f.fake.read(day)),['t1']);
  assert.deepEqual(f.logs.filter(m=>/paused|halted/.test(m)),[]);
});
both('D3 a rate-limited ref update (PATCH 403) is retried later and leaves one commit; a permission 403 still halts',async f=>{
  const j=f.open(),s=j.bind('audit',dest()),d=f.drain(j);
  j.append(s,'event',event(1));
  f.fake.refuse({method:'PATCH',status:403,headers:{...quota,'retry-after':'30'},message:'API rate limit exceeded'});
  assert.equal(await d.tick(),false);
  assert.deepEqual([one(d).last_error,one(d).halted,one(d).next_retry_at],['rate_limited',false,iso(start+30000)]);
  assert.equal(f.fake.commits(),0);
  f.clock+=30000;await settle(d);
  assert.equal(f.fake.commits(),1);assert.deepEqual(tools(f.fake.read(day)),['t1']);
  j.append(s,'event',event(2));
  f.fake.refuse({method:'GET',path:'/repositories/42',status:403,message:'Resource not accessible'});
  await d.tick();
  assert.deepEqual([one(d).last_error,one(d).halted,one(d).sealed],['http_403',true,1]);
  d.resume(s);await settle(d);                                                    // D2: a new client after resume
  assert.deepEqual(tools(f.fake.read(day)),['t1','t2']);assert.equal(one(d).halted,false);
});

// ---- T1 kill points with real child processes ----
// argv: journal dir, kill point, wire (file = the fake lives in the child and keeps its state in a
// JSON file; http = the parent serves it on loopback), state file or origin.
const href=f=>JSON.stringify(new URL(f,import.meta.url).href);
const program=`
  import {openJournalBatch} from ${href('../journal-batch.mjs')};
  import {openJournalDrain} from ${href('../journal-drain.mjs')};
  import {openFakeGithub,toFake} from ${href('./fake-github.mjs')};
  const [dir,kill,wire,target]=process.argv.slice(1);
  const die=()=>{process.kill(process.pid,'SIGKILL');for(;;);};
  const send=wire==='file'?toFake(openFakeGithub({file:target})):toFake(null,target);
  async function fetchImpl(url,init){
    const update=init.method==='PATCH';
    if(update&&kill==='github:before-ref')die();                // blobs, tree and commit exist; the branch has not moved
    const res=await send(url,init);
    if(update&&kill==='github:after-ref')die();                 // the branch moved; nothing is marked locally
    return res;
  }
  const journal=openJournalBatch({dir,env:{MCP_UPLOAD_BATCH_EVENTS:'2'}});
  const drain=openJournalDrain({journal,now:()=>${start},sleep:async()=>{},fetchImpl,
    env:${JSON.stringify(env)},point(name){if(kill===name)die();}});
  while(await drain.tick());
  console.log(JSON.stringify(drain.status().streams.map(s=>[s.pending,s.sealed,s.uploaded,s.frontier.seq,s.last_error,s.halted,s.last_published?.state??null])));
  journal.close();
`;
// [kill point, journal sealed/uploaded/frontier after the kill, commits on the branch after the kill, last answer after restart]
const kills=[
  ['github:before-ref',[1,0,0],0,'published'],
  ['github:after-ref',[1,0,0],1,'published'],
  ['published',[1,0,0],1,'published'],            // after the publisher returned, before markUploaded
  ['uploaded',[0,1,0],1,'published'],             // marked, not acknowledged: no request for that batch again
];
for(const wire of ['file','http'])for(const [kill,after,visible,last] of kills)
  test(`journal drain + real GitHub publisher (${wire==='file'?'state file':'HTTP'}): T1 SIGKILL at ${kill}, restart: no loss, no second append`,
    {skip:!supported&&'requires unflagged node:sqlite',timeout:120000},async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'drain-gh-'))),dir=path.join(tmp,'journal');
  const file=path.join(tmp,'github.json');
  let fake=openFakeGithub(wire==='file'?{file}:{});
  t.after(async()=>{try{await fake.close();}finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5});}});
  const target=wire==='file'?file:await fake.listen();
  const view=()=>wire==='file'?openFakeGithub({file}):fake;       // the file is the truth after a kill
  const j=openJournalBatch({dir,env:{},now:()=>start}),s=j.bind('audit',dest());
  for(const n of [1,2,3])j.append(s,'event',event(n));
  j.close();
  const state=()=>{const k=openJournalBatch({dir,env:{},now:()=>start});try{return k.status(s);}finally{k.close();}};
  // async spawn: with the HTTP wire this process must keep serving while the child runs
  const run=k=>new Promise((done,fail)=>{
    const p=spawn(process.execPath,['--input-type=module','-e',program,dir,k,wire,target],{stdio:['ignore','pipe','pipe']});
    let out='',err='';p.stdout.on('data',d=>{out+=d;});p.stderr.on('data',d=>{err+=d;});
    p.on('error',fail);p.on('close',(code,signal)=>done({code,signal,out,err}));
  });
  const killed=await run(kill);
  assert.ok(killed.signal==='SIGKILL'||(process.platform==='win32'&&killed.code===1),`not killed: ${killed.code} ${killed.signal} ${killed.err}`);
  assert.equal(killed.out,'');
  assert.deepEqual([state().sealed,state().uploaded,state().frontier.seq],after);
  assert.equal(view().commits(),visible);
  if(visible)assert.deepEqual(tools(view().read(day)),['t1','t2']);else assert.deepEqual(view().files(),[]);
  const again=await run('');
  assert.equal(again.code,0,again.err);
  assert.deepEqual(JSON.parse(again.out),[[0,0,0,3,null,false,last]]);
  assert.deepEqual(tools(view().read(day)),['t1','t2','t3']);assert.equal(view().commits(),2);   // one commit per batch, ever
  assert.deepEqual(view().files(),[shard(s,'1-2'),shard(s,'3-3'),checkpoint(s),day]);
  assert.deepEqual([state().unsealed,state().sealed,state().uploaded,state().acked],[0,0,0,0]);
  const idle=await run('');
  assert.equal(idle.code,0,idle.err);assert.deepEqual(JSON.parse(idle.out),[[0,0,0,3,null,false,null]]);
  assert.equal(view().commits(),2);assert.deepEqual(view().state.invalid,[]);
});
