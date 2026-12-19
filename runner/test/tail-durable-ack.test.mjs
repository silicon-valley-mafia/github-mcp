import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {journalAvailable,openJournalConnection} from '../journal-store.mjs';
import {startLocalTail} from '../pc-console.mjs';
import {startLocalAudit} from '../pc-audit-gate.mjs';
import {auditEventFor} from '../local-core.mjs';
import {openFakeGithub,toFake} from './fake-github.mjs';

const stamp=Date.parse('2026-12-18T12:00:00Z'),token='fixture-only-token-7731',secret='9876543210';
const env=root=>({MCP_JOURNAL_DIR:path.join(root,'db'),MCP_UPLOAD_BATCH_MIN_AGE_S:'0',MCP_UPLOAD_BATCH_EVENTS:'2',
  MCP_JOURNAL_GROUP_MS:'0',MCP_TAIL_UPLOAD_AUTH:'token',LOG_KEEP_TOKEN:token});
const tailCfg={enabled:true,max_bytes:205,dest:{owner:'owner',repo:'private'}};
const tailClient={runUpload:f=>f(),gh:async()=>({data:{id:42,private:true,default_branch:'ops/logs'}})};
const audit=root=>startLocalAudit({env:env(root),sink:{mode:'file',dir:path.join(root,'logs')}});
const msg={method:'tools/call',params:{name:'commit_files',arguments:{}}};
const clean=value=>{for(const s of [secret,token,'/home/canary'])assert.ok(!value.includes(s),s);};
const fixture=t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tail-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));return root;
};
const check=(name,fn)=>test('tail durable ack: '+name,{skip:!journalAvailable().ok&&'requires unflagged node:sqlite',timeout:60000},fn);
if(process.argv[2]==='cut') {
  const [root,mode]=process.argv.slice(3);
  const gate=mode==='tail'?null:await audit(root);
  const emitted=[];
  const tail=mode==='audit'?null:await startLocalTail({env:env(root),tailCfg,tailClient,now:()=>stamp,
    secrets:()=>[secret],emit:s=>emitted.push(s),fetchImpl:async()=>{throw Error('offline');}});
  if(gate)await gate.run(msg,auditEventFor(msg,new Date(stamp)),add=>add({outcome:'ok'}));
  if(tail) {
    for(let i=1;i<=5;i++)assert.equal(tail.diag('message',{method:`/home/canary/${token}`,ms:i,outcome:'ok'}),i);
    assert.equal(tail.diag('unrecorded',{count:Number(secret)}),6);
    assert.equal(emitted.length,6);clean(emitted.join(''));
  }
  // Stay in this turn. Even the zero-delay first drain timer cannot fire.
  process.send({emitted});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
  throw Error('parent did not kill child');
} else {
  for(const mode of ['audit','tail','both'])check(`${mode} SIGKILL before first timer, restored network, two opens`,async t=>{
    const root=fixture(t),child=fork(fileURLToPath(import.meta.url),['cut',root,mode],{execArgv:[],stdio:['ignore','ignore','inherit','ipc']});
    const exit=once(child,'exit');let emitted;
    try {
      const [ready]=await Promise.race([once(child,'message'),exit]);emitted=ready?.emitted;
      assert.equal(emitted?.length,mode==='audit'?0:6);assert.ok(child.kill('SIGKILL'));await exit;
    } finally {if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL');}
    const fake=openFakeGithub();t.after(()=>fake.close());
    const file=path.join(root,'db','tail','spool.sqlite3');
    if(mode!=='audit')for(const ext of ['','-wal'])clean(fs.readFileSync(file+ext));
    else assert.equal(fs.existsSync(file),false);
    if(mode==='tail')assert.equal(fs.existsSync(path.join(root,'db','spool.sqlite3')),false);
    let first,clock=stamp;
    for(let restart=0;restart<2;restart++) {
      const gate=mode==='tail'?null:await audit(root);
      try {
        if(gate){await gate.flush();assert.equal(gate.stats().backlog,0);}
        if(mode==='audit')continue;
        const tail=await startLocalTail({env:env(root),tailCfg,now:()=>clock,autoStart:false,fetchImpl:toFake(fake)});
        try {
          const folder=`runner-logs/2026-12/pc/${tail.stats().stream}/`;
          for(let n=1;n<=3;n++) {
            await tail.flush();
            if(!restart){
              assert.equal(fake.commits(),n,JSON.stringify(tail.stats()));
              assert.equal(fake.read(folder+'tail.txt'),emitted.slice(0,n*2).reduce((a,s)=>{
                a.push(s);while(Buffer.byteLength(a.join(''))>tailCfg.max_bytes)a.shift();return a;
              },[]).join(''));
              if(n===1)first=fake.read(folder+'1-2.jsonl');
            }
          }
          assert.equal(fake.read(folder+'1-2.jsonl'),first);
          const segments=fake.files().filter(p=>p.endsWith('.jsonl'));
          assert.deepEqual(segments,['1-2','3-4','5-6'].map(r=>folder+r+'.jsonl'));
          const rows=segments.flatMap(p=>fake.read(p).trimEnd().split('\n').map(s=>JSON.parse(s)));
          assert.deepEqual(rows.map(r=>r.seq),[1,2,3,4,5,6]);assert.deepEqual(rows.map(r=>r.body+'\n'),emitted);
          for(const p of fake.files())clean(fake.read(p));
          for(let i=0;i<60;i++){clock+=60000;await tail.flush();}
          assert.equal(fake.commits(),3);assert.deepEqual(fake.state.invalid,[]);
        } finally {await tail.stop();}
      } finally {if(gate)await gate.stop();}
    }
    if(mode!=='tail') {
      const row=JSON.parse(fs.readFileSync(path.join(root,'logs','github-mcp-audit/2026-12/2026-12-18.jsonl'),'utf8'));
      assert.equal(row.tool,'commit_files');assert.equal(row.outcome,'ok');
    }
  });
  check('independent reader sees committed sequence before stderr; rejected insert emits nothing',async t=>{
    const root=fixture(t),seen=[];let db;
    const tail=await startLocalTail({env:env(root),tailCfg,tailClient,autoStart:false,fetchImpl:async()=>{throw Error('offline');},
      emit:s=>seen.push([s,db.stmt('SELECT stream_seq,body FROM records').get()])});
    db=openJournalConnection({dir:path.join(root,'db','tail')});
    try {
      assert.equal(tail.diag('ready'),1);assert.equal(seen[0][1].stream_seq,1);
      assert.equal(JSON.parse(seen[0][1].body)+'\n',seen[0][0]);
      db.stmt(`CREATE TRIGGER refuse BEFORE INSERT ON records BEGIN SELECT RAISE(ABORT,'journal_full'); END`).run();
      assert.equal(tail.diag('ready'),false);assert.equal(seen.length,1);assert.equal(tail.stats().rejected,1);
    } finally {db.close();await tail.stop();}
  });
}
