import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
import {journalAvailable,openJournal} from '../journal-store.mjs';
import {openJournalWriter} from '../journal-writer.mjs';
const [major,minor]=process.versions.node.split('.').map(Number);
const supported=major>=24 || major===23&&minor>=4 || major===22&&minor>=13;
const check=(title,fn)=>test(`journal writer: ${title}`,{skip:!supported && 'requires unflagged node:sqlite'},fn);
const url=new URL('../journal-writer.mjs',import.meta.url).href;
const exec=promisify(execFile);
function fixture(t) {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'group-writer-')),dir=path.join(tmp,'journal'),handles=[];
  t.after(()=>{try{for(const h of handles) h.close();}finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5});}});
  return {dir,tmp,writer(opts={}){const w=openJournalWriter({dir,...opts});handles.push(w);return w;},store(){const s=openJournal({dir});handles.push(s);return s;}};
}
const rows=b=>b.bytes.toString().trimEnd().split('\n').map(l=>JSON.parse(l));
const full={code:'journal_full'};
test('journal writer: capability and visible RAM fallback without touching disk',t=>{
  const {dir}=fixture(t),msgs=[];
  assert.equal(journalAvailable().ok,supported);
  if (!supported) {
    for(let i=0;i<2;i++) assert.equal(openJournalWriter({dir,log:m=>msgs.push(m)}),null);
    assert.deepEqual(msgs,[`journal: unavailable (node ${process.versions.node}); continuing in RAM (requires built-in node:sqlite DatabaseSync)`]);
  }
  assert.equal(fs.existsSync(dir),false);
});
check('count and timer coalesce appends; no settled promise or visible row before flush',async t=>{
  const f=fixture(t),s=f.store(),w=f.writer({groupSize:4,groupMs:25});
  const {DatabaseSync}=await import('node:sqlite'), original=DatabaseSync.prototype.exec;
  let actualCommits=0;
  const spy=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
    const result=original.call(this,sql); if(sql==='COMMIT') actualCommits++; return result;
  });
  let acks=0; const add=i=>w.append('audit','n',{i}).then(seq=>{acks++;return seq;});
  const p=[add(1),add(2)]; await Promise.resolve();
  assert.equal(acks,0); assert.equal(s.stats().records,0); assert.equal(w.stats().queuedRecords,2);
  for(let i=3;i<=10;i++) p.push(add(i));
  assert.equal(w.stats().commits,2); assert.equal(s.stats().records,8);
  assert.deepEqual(await Promise.all(p),Array.from({length:10},(_,i)=>i+1)); assert.equal(w.stats().commits,3);
  assert.equal(actualCommits,3); spy.mock.restore();
  const immediate=f.writer({groupMs:0}); await Promise.all([1,2,3].map(x=>immediate.append('tail','n',x)));
  assert.equal(immediate.stats().commits,3);
});
check('byte threshold, payload snapshot and closing the last group',async t=>{
  const f=fixture(t),w=f.writer({groupBytes:85,groupSize:20,groupMs:60000}),s=f.store();
  const obj={x:1},a=w.append('tail','r',obj); obj.x=2;
  const b=w.append('tail','r',obj); assert.equal(w.stats().commits,1);
  w.close(); w.close(); assert.deepEqual(await Promise.all([a,b]),[1,2]);
  assert.throws(()=>w.stats(),{code:'journal_closed'});
  assert.deepEqual(rows(s.seal('tail',2)).map(r=>r.body.x),[1,2]); await assert.rejects(w.append('tail','r',3),{code:'journal_closed'});
});
check('persistent shared quotas include old rows and UTF-8 bytes; prune alone releases capacity',async t=>{
  const f=fixture(t),s=f.store(),cost=32+Buffer.byteLength('auditk'+JSON.stringify('雪'));
  s.append('audit','k','雪');
  const limits={audit:{maxRecords:5,maxBytes:cost*2},tail:{maxRecords:1,maxBytes:200}};
  const w=f.writer({limits,groupSize:4,groupMs:20});
  const r=await Promise.allSettled([w.append('audit','k','雪'),w.append('audit','k','雪'),w.append('tail','k',0),w.append('tail','k',1)]);
  assert.deepEqual(r.map(x=>x.status==='fulfilled'?'ok':x.reason.code),['ok','journal_full','ok','journal_full']);
  assert.deepEqual(w.stats().sinks.audit,{usedBytes:cost*2,maxBytes:cost*2,usedRecords:2,maxRecords:5});
  assert.throws(()=>f.writer({limits:{...limits,tail:{maxRecords:10,maxBytes:200}}}),{code:'journal_config'});
  w.close(); const next=f.writer({groupMs:0}); const b=s.seal('audit',2); s.markUploaded(b.id,'fixture'); s.ack(b.id);
  await assert.rejects(next.append('audit','k','雪'),full); assert.equal(s.prune(Number.MAX_SAFE_INTEGER),1);
  assert.equal(next.stats().sinks.audit.usedBytes,0); await next.append('audit','k','雪');
  assert.equal(next.stats().sinks.tail.usedRecords,1); await assert.rejects(next.append('unknown','k',1),{code:'journal_argument'});
});
check('a sealed store above the page cap opens; ack and prune shrink it and restore admission',async t=>{
  const f=fixture(t),s=f.store(),file=path.join(f.dir,'spool.sqlite3'),MiB=1024*1024;
  const payload='x'.repeat(MiB),ids=[];
  // Row 3 creates this file without writer tables or triggers. Seal in small batches to
  // exceed the real default page cap without allocating the whole backlog in JS.
  for(let i=0;i<60;i++){
    s.append('audit','k',payload);
    if(i%4===3) ids.push(s.seal('audit',4).id);
  }
  s.close(); // checkpoint: the main file itself, not just its WAL, is oversize
  const {DatabaseSync}=await import('node:sqlite'),probe=new DatabaseSync(file);
  try {
    const pageSize=probe.prepare('PRAGMA page_size').get().page_size;
    const pages=Math.floor((256*MiB-16*MiB-8*MiB)/(2*pageSize+24));
    assert.ok(fs.statSync(file).size>pages*pageSize,'fixture exceeds the writer ceiling');
    const w=f.writer({groupMs:0}),drain=f.store(); // first writer on an already oversized file
    assert.equal(probe.prepare('PRAGMA auto_vacuum').get().auto_vacuum,2);
    assert.equal(w.stats().sinks.audit.usedRecords,60);
    assert.ok(7*Object.values(w.stats().sinks).reduce((n,s)=>n+s.maxBytes,0)<pages*pageSize);
    // Tail is empty and below its quota, so this refusal is physical, not a quota-trigger abort.
    await assert.rejects(w.append('tail','k',payload),full);
    assert.equal(w.stats().sinks.tail.usedRecords,0);
    assert.equal(drain.prune(Number.MAX_SAFE_INTEGER),0);
    for(const id of ids){ drain.markUploaded(id,'fixture'); drain.ack(id); }
    assert.equal(drain.prune(Number.MAX_SAFE_INTEGER),ids.length);
    assert.equal(probe.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
    assert.ok(fs.statSync(file).size<pages*pageSize,'prune returned disk pages');
    assert.equal(w.stats().sinks.audit.usedBytes,0);
    assert.equal(await w.append('tail','k',payload),61);
    w.close();
    assert.equal(await f.writer({groupMs:0}).append('audit','k','after restart'),62);
  } finally { probe.close(); }
});
check('lock and failed COMMIT reject every waiter and roll back all charges',async t=>{
  const f=fixture(t),w=f.writer({groupSize:2}),s=f.store(),{DatabaseSync}=await import('node:sqlite');
  const lock=new DatabaseSync(path.join(f.dir,'spool.sqlite3')); lock.exec('BEGIN IMMEDIATE');
  try { const r=await Promise.allSettled([w.append('audit','k',1),w.append('audit','k',2)]); assert.deepEqual(r.map(x=>x.reason.code),['journal_busy','journal_busy']); }
  finally {lock.exec('ROLLBACK');lock.close();}
  const original=DatabaseSync.prototype.exec; let count=0;
  DatabaseSync.prototype.exec=function(sql){if(sql==='COMMIT'){count++;throw Object.assign(Error('simulated full disk'),{errcode:13});} return original.call(this,sql);};
  try {const r=await Promise.allSettled([w.append('audit','k',3),w.append('audit','k',4)]);assert.deepEqual(r.map(x=>x.reason.code),['journal_full','journal_full']);}
  finally {DatabaseSync.prototype.exec=original;}
  assert.equal(count,1); assert.equal(s.stats().records,0); assert.equal(w.stats().sinks.audit.usedBytes,0);
  assert.deepEqual(await Promise.all([w.append('audit','k',5),w.append('audit','k',6)]),[1,2]);
});
check('SIGKILL before COMMIT, between COMMIT and acknowledgement, or after acknowledgement yields no partial group',t=>{
  for(const when of ['before','committed','after']) {
    const f=fixture(t);
    const src=`import fs from 'node:fs'; import {DatabaseSync} from 'node:sqlite'; import {openJournalWriter} from ${JSON.stringify(url)};
      const [dir,phase]=process.argv.slice(1),w=openJournalWriter({dir,groupSize:8,groupMs:60000});
      const die=m=>{fs.writeSync(1,m);process.kill(process.pid,'SIGKILL');throw Error('kill returned');};
      if(phase!=='after'){const exec=DatabaseSync.prototype.exec;DatabaseSync.prototype.exec=function(sql){
        if(sql==='COMMIT'&&phase==='before')die('before');
        const result=exec.call(this,sql);if(sql==='COMMIT')die('committed');return result;};}
      const ids=await Promise.all(Array.from({length:8},(_,i)=>w.append('audit','n',i))); die(JSON.stringify(ids));`;
    const p=spawnSync(process.execPath,['--input-type=module','-e',src,f.dir,when],{encoding:'utf8',timeout:15000});
    assert.ifError(p.error); assert.ok(p.signal==='SIGKILL'||process.platform==='win32'&&p.status===1,p.stderr);
    const s=f.store(); if(when==='before'){assert.equal(p.stdout,'before');assert.equal(s.stats().records,0);}
    else {if(when==='committed') assert.equal(p.stdout,'committed'); else assert.deepEqual(JSON.parse(p.stdout),[1,2,3,4,5,6,7,8]);
      assert.deepEqual(rows(s.seal('audit',8)).map(r=>r.body),[0,1,2,3,4,5,6,7]);}
  }
});
check('two real producers share a limit; whole groups get contiguous seqs and no duplicates',async t=>{
  const f=fixture(t),w=f.writer({limits:{audit:{maxBytes:100000,maxRecords:24}}});
  const src=`import fs from 'node:fs';import path from 'node:path';import {setTimeout as sleep} from 'node:timers/promises';import {openJournalWriter} from ${JSON.stringify(url)};
    const [dir,tmp,me,peer]=process.argv.slice(1),w=openJournalWriter({dir,groupSize:8});const out=[];
    for(let phase=0;phase<2;phase++){fs.writeFileSync(path.join(tmp,me+phase),'ready');const start=Date.now();
      while(!fs.existsSync(path.join(tmp,peer+phase))){if(Date.now()-start>12000)throw Error('barrier timed out');await sleep(5);}
      const r=await Promise.allSettled(Array.from({length:8},(_,i)=>w.append('audit','n',me+':'+phase+':'+i)));
      out.push(r.map(x=>x.status==='fulfilled'?x.value:x.reason.code));} w.close();console.log(JSON.stringify(out));`;
  const run=(a,b)=>exec(process.execPath,['--input-type=module','-e',src,f.dir,f.tmp,a,b],{timeout:20000}).then(r=>JSON.parse(r.stdout));
  const replies=await Promise.all([run('A','B'),run('B','A')]);
  const groups=replies.flat(), accepted=groups.filter(g=>Number.isInteger(g[0]));
  assert.equal(accepted.length,3); assert.ok(groups.find(g=>g.every(x=>x==='journal_full')));
  for(const g of accepted) assert.deepEqual(g,Array.from({length:8},(_,i)=>g[0]+i));
  const actual=rows(f.store().seal('audit',24)); assert.deepEqual(actual.map(r=>r.seq),Array.from({length:24},(_,i)=>i+1));
  const acked=replies.flatMap((phases,p)=>phases.flatMap((ids,phase)=>ids.flatMap((id,i)=>
    Number.isInteger(id)?[[id,`${p?'B':'A'}:${phase}:${i}`]]:[]))).sort((a,b)=>a[0]-b[0]);
  assert.deepEqual(actual.map(r=>[r.seq,r.body]),acked); assert.equal(w.stats().sinks.audit.usedRecords,24);
});
check('pinned reader stops WAL growth; releasing it lets the writer resume',async t=>{
  const f=fixture(t),w=f.writer({groupMs:0,walHighWaterBytes:65536}),{DatabaseSync}=await import('node:sqlite');
  const reader=new DatabaseSync(path.join(f.dir,'spool.sqlite3')); reader.exec('PRAGMA wal_checkpoint(TRUNCATE); BEGIN');
  reader.prepare('SELECT count(*) FROM records').get(); let n=0;
  try { for(;n<100;n++){try{await w.append('audit','x','x'.repeat(2048));}catch(e){assert.equal(e.code,'journal_full');break;}}
    assert.ok(n>0&&n<100);assert.equal(w.stats().sinks.audit.usedRecords,n); const size=w.stats().walBytes;
    await assert.rejects(w.append('tail','x','y'),full);assert.equal(w.stats().walBytes,size);
  } finally {reader.exec('ROLLBACK');reader.close();}
  assert.equal(await w.append('audit','x','recovered'),n+1);
});
