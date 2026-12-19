import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {openJournalConnection,journalAvailable} from '../journal-store.mjs';
import {openJournalBatch,openAuditRows} from '../journal-batch.mjs';
import {openAuditGate,startLocalAudit,auditStartupMessage} from '../pc-audit-gate.mjs';
import {bindFileRoot} from '../journal-file.mjs';
import {makeSinkAuth} from '../sink-auth.mjs';
import {openFakeGithub,toFake} from './fake-github.mjs';

const check=(name,fn)=>test(name,{skip:!journalAvailable().ok&&'requires node:sqlite',timeout:90000},fn);
const msg={method:'tools/call',params:{name:'commit_files',arguments:{}}};
const event=i=>({at:'2026-12-19T02:00:00.000Z',tool:'write-'+i,conn:'pc',decision:'allow'});
function temp(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'hard-d-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
  return root;
}
function fixture(t) {
  const root=temp(t),dir=path.join(root,'db'),destination=bindFileRoot(root);
  const gate=openAuditGate({dir,destination,env:{MCP_JOURNAL_GROUP_MS:'15'},autoStart:false});
  const db=openJournalConnection({dir});
  return {gate,db,async close(){db.close();await gate.stop();}};
}
const count=db=>db.stmt('SELECT count(*) AS n FROM pc_audit_intents').get().n;
const used=db=>db.stmt("SELECT used_bytes AS n FROM writer_capacity WHERE sink='audit'").get().n;
test('W1 gate delegates all journal SQL to the additive batch API',()=>{
  assert.equal(typeof openAuditRows,'function');
  const src=fs.readFileSync(new URL('../pc-audit-gate.mjs',import.meta.url),'utf8');
  assert.match(src,/store=openAuditRows\(/);
  assert.doesNotMatch(src,/\.stmt\(|openJournalConnection|INSERT INTO|UPDATE streams|writer_capacity/);
});
for(const phase of ['intent','outcome'])check(`W2 one rejected ${phase} in a group of 10 leaves nine committed`,async t=>{
  const {gate,db,close}=fixture(t);
  try {
    const table=phase==='intent'?'pc_audit_intents':'records';
    db.stmt(`CREATE TRIGGER reject_one BEFORE INSERT ON ${table} WHEN instr(NEW.body,'write-5')>0
      BEGIN SELECT RAISE(ABORT,'one row'); END`).run();
    const ran=[];
    const results=await Promise.allSettled(Array.from({length:10},(_,i)=>
      gate.run(msg,event(i),capture=>{ran.push(i);capture({outcome:'ok'});return i;})));
    assert.equal(gate.stats().syncs,2);
    for(const [i,r] of results.entries()) {
      if(i===5)assert.equal(r.reason.message,phase==='intent'?'AUDIT_STORAGE_FULL':'OUTCOME_UNKNOWN');
      else assert.deepEqual(r,{status:'fulfilled',value:i});
    }
    assert.equal(ran.length,phase==='intent'?9:10);
    assert.equal(ran.includes(5),phase==='outcome');
    const rows=db.stmt('SELECT stream_seq,body FROM records ORDER BY stream_seq').all();
    assert.deepEqual(rows.map(r=>r.stream_seq),[1,2,3,4,5,6,7,8,9]);
    assert.deepEqual(rows.map(r=>JSON.parse(r.body).tool),[0,1,2,3,4,6,7,8,9].map(i=>'write-'+i));
    assert.equal(count(db),phase==='intent'?0:1);
    db.stmt('DROP TRIGGER reject_one').run();
  } finally {await close();}
});
check('W3 timer retires only failed reservation after recovery, never a live effect',async t=>{
  const {gate,db,close}=fixture(t);
  let release,entered;
  const ready=new Promise(r=>{entered=r;}),hold=new Promise(r=>{release=r;});
  const live=gate.run(msg,event('live'),async capture=>{entered();await hold;capture({outcome:'ok'});});
  try {
    await ready;
    db.stmt(`CREATE TRIGGER block BEFORE INSERT ON records BEGIN SELECT RAISE(ABORT,'blocked'); END`).run();
    let effects=0;
    await assert.rejects(gate.run(msg,event('lost'),()=>++effects),/OUTCOME_UNKNOWN/);
    assert.equal(count(db),2);assert.equal(used(db),2*12288);
    await wait(1200);
    assert.equal(count(db),2);
    db.stmt('DROP TRIGGER block').run();
    const deadline=Date.now()+15000;
    while(count(db)===2 && Date.now()<deadline)await wait(50);
    assert.equal(count(db),1);assert.ok(used(db)<2*12288);
    const row=db.stmt('SELECT kind,body FROM records').get();
    assert.equal(row.kind,'outcome_unknown');assert.equal(JSON.parse(row.body).tool,'write-lost');
    assert.equal(effects,1);
    assert.equal(JSON.parse(db.stmt('SELECT body FROM pc_audit_intents').get().body).tool,'write-live');
  } finally {release();await live;await close();}
});

function repoFixture(t) {
  const root=temp(t),dir=path.join(root,'db'),logs=[];
  const env={MCP_JOURNAL_DIR:dir,MCP_JOURNAL_GROUP_MS:'0',MCP_UPLOAD_BATCH_MIN_AGE_S:'0',
    AUDIT_LOG_REPO:'owner/private',AUDIT_LOG_BRANCH:'ops/logs',MCP_AUDIT_UPLOAD_AUTH:'token',
    AUDIT_LOG_TOKEN:'fixture-only-token-7731'};
  const fake=openFakeGithub({repos:{42:'owner/private',43:'owner/private'}});
  const remote=toFake(fake);
  let id=42,online=true,privateRepo=true;
  const fetchImpl=async(url,init)=>{
    if(new URL(url).pathname===`/repos/${env.AUDIT_LOG_REPO}`) {
      if(!online)throw Error('offline');
      return Response.json({id,private:privateRepo,default_branch:'ops/logs',full_name:env.AUDIT_LOG_REPO});
    }
    return remote(url,init);
  };
  const start=()=>startLocalAudit({env,sink:{mode:'repo'},autoStart:false,fetchImpl,log:s=>logs.push(s),
    auditClient:makeSinkAuth({sink:'audit',repo:env.AUDIT_LOG_REPO,enabled:true,env,fetchImpl})});
  const streams=()=>{const j=openJournalBatch({dir,env});try{return j.streams('audit');}finally{j.close();}};
  return {env,fake,logs,start,streams,rotate:()=>{id=43;},offline:()=>{online=false;},makePublic:()=>{privateRepo=false;}};
}
check('W5 real GitHub publisher sends gate audit to the private ID and commits a receipt',async t=>{
  const f=repoFixture(t),g=await f.start();
  try {
    await g.run(msg,event(1),capture=>capture({outcome:'ok'}));
    await g.flush();
    assert.equal(g.stats().backlog,0);
    const day=f.fake.read('github-mcp-audit/2026-12/2026-12-19.jsonl');
    assert.equal(JSON.parse(day).tool,'write-1');
    assert.ok(f.fake.files().some(p=>p.endsWith('/1-1.json')));
    assert.equal(f.fake.commits(),1);
  } finally {await g.stop();}
});
check('W5 recreated private repository rotates stream without redirecting pending records',async t=>{
  const f=repoFixture(t),g=await f.start();
  await g.stop();
  const [prior]=f.streams();
  const j=openJournalBatch({dir:f.env.MCP_JOURNAL_DIR,env:f.env});
  try {j.append(prior.id,'outcome',event('old'));}finally{j.close();}
  f.rotate();
  const next=await f.start();
  try {
    const streams=f.streams();
    assert.equal(streams.length,2);
    assert.equal(streams.find(s=>s.id===prior.id).destination.repo_id,42);
    assert.equal(streams.find(s=>s.active).destination.repo_id,43);
    assert.equal(f.logs.filter(s=>s.includes('repository ID changed 42 -> 43')).length,1);
    await next.run(msg,event('new'),capture=>capture({outcome:'ok'}));
  } finally { await next.stop(); }
  const day='github-mcp-audit/2026-12/2026-12-19.jsonl';
  assert.equal(JSON.parse(f.fake.read(day,42)).tool,'write-old');
  assert.equal(JSON.parse(f.fake.read(day,43)).tool,'write-new');
});
check('W5 same-ID rename keeps the stream; offline restart retains the last verified ID',async t=>{
  const f=repoFixture(t);
  await (await f.start()).stop();
  const [prior]=f.streams();
  f.env.AUDIT_LOG_REPO='owner/renamed';
  await (await f.start()).stop();
  f.offline();
  await (await f.start()).stop();
  assert.deepEqual(f.streams().map(s=>s.id),[prior.id]);
  assert.ok(f.logs.some(s=>s.includes('keeping the pinned repository ID')));
});
check('W6 a public replacement never inherits a private binding',async t=>{
  const f=repoFixture(t);await (await f.start()).stop();
  f.rotate();f.makePublic();
  await assert.rejects(f.start(),e=>/private/.test(auditStartupMessage(e)) && /AUDIT_LOG_REPO/.test(auditStartupMessage(e)));
  assert.deepEqual(f.streams().map(s=>s.destination.repo_id),[42]);
});
