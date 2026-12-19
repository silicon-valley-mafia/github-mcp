import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {journalAvailable,openJournalConnection} from '../journal-store.mjs';
import {bindFileRoot} from '../journal-file.mjs';
import {openAuditGate} from '../pc-audit-gate.mjs';
import {makeAuditLog} from '../audit.mjs';
import {auditEventFor} from '../local-core.mjs';

const check=(name,fn)=>test('audit gate: '+name,{skip:!journalAvailable().ok&&'requires unflagged node:sqlite'},fn);
const msg=(name='commit_files')=>({method:'tools/call',params:{name,arguments:{content:'request-canary'}}});
const event=m=>auditEventFor(m,new Date('2026-12-18T12:00:00Z'));
function fixture(t,env={},options={}) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'gate-'))),dir=path.join(root,'db');
  const gate=openAuditGate({dir,destination:bindFileRoot(root),env,autoStart:false,...options});
  const db=openJournalConnection({dir});
  t.after(async()=>{db.close();await gate.stop();fs.rmSync(root,{recursive:true,force:true,maxRetries:5});});
  return {gate,db,dir,root};
}
const effect=add=>{add({outcome:'ok',ms:4,gh:0});return 'reply-canary';};
check('read has one terminal record and no intent',async t=>{
  const points=[],{gate,db}=fixture(t,{}, {point:k=>points.push(k)}),m=msg('server_info');
  await gate.run(m,event(m),effect);
  assert.deepEqual(points,['effect','outcome']);
  assert.equal(db.stmt('SELECT kind FROM records').get().kind,'outcome');
  assert.equal(gate.stats().syncs,1);
});
for(const ms of [5,0])check(`50 concurrent writes, group_ms=${ms}`,async t=>{
  const {gate}=fixture(t,{MCP_JOURNAL_GROUP_MS:String(ms)}),m=msg();
  const replies=await Promise.all(Array.from({length:50},()=>gate.run(m,event(m),effect)));
  assert.equal(replies.filter(x=>x==='reply-canary').length,50);
  const s=gate.stats();assert.equal(s.backlog,50);assert.equal(s.calls,50);
  assert.ok(ms?s.syncs<50:s.syncs===100);assert.ok(s.ack_ms.p99>=s.ack_ms.p50);
});
check('quota refusal before effect and failure after effect',async t=>{
  const {gate,db}=fixture(t),m=msg();let count=0;
  db.stmt(`UPDATE writer_capacity SET max_records=0 WHERE sink='audit'`).run();
  await assert.rejects(gate.run(m,event(m),()=>count++),/AUDIT_STORAGE_FULL/);assert.equal(count,0);
  db.stmt(`UPDATE writer_capacity SET max_records=1 WHERE sink='audit'`).run();
  db.stmt(`CREATE TRIGGER reject_terminal BEFORE INSERT ON records BEGIN SELECT RAISE(ABORT,'journal_full'); END`).run();
  await assert.rejects(gate.run(m,event(m),()=>++count),/OUTCOME_UNKNOWN/);assert.equal(count,1);
  assert.equal(db.stmt('SELECT count(*) n FROM pc_audit_intents').get().n,1);
});
check('legacy JSONL bytes and no request, reply or secret in DB/WAL',async t=>{
  // Exercise publication on flush without waiting for the production sealing age.
  const {gate,dir,root}=fixture(t,{MCP_UPLOAD_BATCH_MIN_AGE_S:'0'}, {secrets:()=>['secret-canary']}),m=msg();
  m.params.arguments.path='secret-canary';await gate.run(m,event(m),effect);
  for(const suffix of ['', '-wal']) {
    const b=fs.readFileSync(path.join(dir,'spool.sqlite3'+suffix));
    for(const word of ['secret-canary','request-canary','reply-canary'])assert.ok(!b.includes(word));
  }
  let expected;
  const legacy=makeAuditLog({local:true,usage:{on:false},appendText:async a=>{expected=a;}});
  legacy.add([{...event(m),path:'[redacted]',outcome:'ok',ms:4,gh:0}]);await legacy.flush();
  await gate.flush();assert.equal(gate.stats().backlog,0);
  assert.equal(fs.readFileSync(path.join(root,expected.path),'utf8'),expected.text);
});
