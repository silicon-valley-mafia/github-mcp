import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {inflateRawSync} from 'node:zlib';
import {journalAvailable,openJournal} from '../journal-store.mjs';
import {openJournalWriter} from '../journal-writer.mjs';
import {openJournalBatch} from '../journal-batch.mjs';

const [major,minor]=process.versions.node.split('.').map(Number);
const supported=major>=24 || major===23&&minor>=4 || major===22&&minor>=13;
const check=(name,fn)=>test('journal batch: '+name,{skip:!supported&&'requires unflagged node:sqlite'},fn);
const url=new URL('../journal-batch.mjs',import.meta.url).href;
const dest={kind:'github',repo_id:123,full_name:'owner/events',branch:'logs'};
const hash=b=>createHash('sha256').update(b).digest('hex');
const lines=b=>b.bytes.toString().trimEnd().split('\n').map(l=>JSON.parse(l));
const range=n=>Array.from({length:n},(_,i)=>i+1);
function fixture(t) {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'batch-')),dir=path.join(tmp,'journal'),handles=[];
  t.after(()=>{try{for(const h of handles)h.close();}finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5});}});
  return {tmp,dir,file:path.join(dir,'spool.sqlite3'),track:h=>(handles.push(h),h),open:(opts={})=>{
    const j=openJournalBatch({dir,env:{},...opts});handles.push(j);return j;
  }};
}

check('128-bit stream IDs persist across reopen and differ per sink',t=>{
  const f=fixture(t),j=f.open(),a=j.bind('audit',dest),b=j.bind('tail',dest);
  assert.notEqual(a,b);j.close();const k=f.open();
  assert.equal(k.bind('tail',dest),b);assert.equal(k.bind('audit',dest),a);
  const ids=[a,b,...range(126).map(i=>k.bind('many',{...dest,branch:'run-'+i}))];
  assert.equal(new Set(ids).size,128);
  for(const id of ids){const bytes=Buffer.from(id,'hex');assert.equal(bytes.length,16);assert.equal(bytes.toString('hex'),id);}
});
check('destination rotation keeps old backlog pinned and lists both streams',t=>{
  const f=fixture(t),j=f.open(),a=j.bind('audit',dest);
  j.append(a,'k','old sealed');const sealed=j.seal(a);j.append(a,'k','old unsealed');
  const bDest={...dest,repo_id:124},b=j.bind('audit',bDest);
  assert.notEqual(a,b);assert.throws(()=>j.append(a,'k','stale producer'),{code:'JOURNAL_STATE'});
  assert.equal(j.append(b,'k','new'),1);j.close();const k=f.open();
  assert.deepEqual(k.streams('audit'),[{id:a,sink:'audit',active:false,last_seq:2,destination:dest},
    {id:b,sink:'audit',active:true,last_seq:1,destination:bDest}]);
  assert.deepEqual(k.read(sealed.id).destination,dest);assert.deepEqual(k.seal(a).destination,dest);
  assert.deepEqual(k.seal(b).destination,bDest);
  assert.equal(k.bind('audit',{...bDest,full_name:'renamed/events'}),b);
  const branch=k.bind('audit',{...bDest,branch:'other'});assert.notEqual(branch,b);
  const file={kind:'file',path:path.join(f.tmp,'out')},local=k.bind('audit',file);
  k.append(local,'k',1);assert.deepEqual(k.seal(local).destination,file);
  assert.notEqual(k.bind('audit',dest),a); // A -> B -> A never reopens a retired stream
});
check('append allocates gap-free sequence numbers through rollback and reopen',async t=>{
  const f=fixture(t),j=f.open(),a=j.bind('audit',dest),b=j.bind('tail',dest);
  assert.equal(j.append(a,'k',1),1);assert.equal(j.append(b,'k',2),1);
  const {DatabaseSync}=await import('node:sqlite'),exec=DatabaseSync.prototype.exec;
  const spy=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
    if(sql==='COMMIT')throw Error('injected loss before commit');return exec.call(this,sql);
  });
  try{assert.throws(()=>j.append(a,'k','rolled back'),{code:'JOURNAL_IO'});}finally{spy.mock.restore();}
  assert.equal(j.streams('audit')[0].last_seq,1);j.close();const k=f.open();
  assert.equal(k.append(a,'k',3),2);assert.deepEqual(lines(k.seal(a)).map(r=>[r.seq,r.body]),[[1,1],[2,3]]);
});
check('two real producers share one contiguous sequence without duplicates',async t=>{
  const f=fixture(t),j=f.open(),id=j.bind('audit',dest);
  const src=`import fs from 'node:fs';import path from 'node:path';import {setTimeout as delay} from 'node:timers/promises';
    import {openJournalBatch} from ${JSON.stringify(url)};
    const [dir,tmp,id,me,peer]=process.argv.slice(1),j=openJournalBatch({dir});fs.writeFileSync(path.join(tmp,me),'ready');
    const end=Date.now()+10000;while(!fs.existsSync(path.join(tmp,peer))){if(Date.now()>end)throw Error('barrier timeout');await delay(5);}
    const out=[];for(let i=0;i<32;i++){
      let seq;for(;;){try{seq=j.append(id,'k',me+i);break;}catch(e){if(e.code!=='JOURNAL_LOCKED'||Date.now()>end)throw e;await delay(5);}}
      out.push([seq,me+i]);
      if(i===0){fs.writeFileSync(path.join(tmp,me+'-first'),'committed');
        while(!fs.existsSync(path.join(tmp,peer+'-first'))){if(Date.now()>end)throw Error('first-commit barrier timed out');await delay(5);}}
    }j.close();console.log(JSON.stringify(out));`;
  const run=(a,b)=>promisify(execFile)(process.execPath,['--input-type=module','-e',src,f.dir,f.tmp,id,a,b],{timeout:20000}).then(r=>JSON.parse(r.stdout));
  const reports=(await Promise.all([run('A','B'),run('B','A')])).flat().sort((x,y)=>x[0]-y[0]);
  assert.deepEqual(reports.map(r=>r[0]),range(64));assert.equal(new Set(reports.map(r=>r[1])).size,64);
  assert.deepEqual(reports.slice(0,2).map(r=>r[1]).sort(),['A0','B0']);
  assert.ok(reports.find(r=>r[1]==='A31')[0]>2 && reports.find(r=>r[1]==='B31')[0]>2);
  assert.deepEqual(lines(j.seal(id)).map(r=>[r.seq,r.body]),reports);
});
check('seal freezes canonical UTF-8 bytes and SHA-256 across reread',t=>{
  const f=fixture(t),j=f.open({now:()=>0}),id=j.bind('audit',dest),value={z:0,a:{z:2,a:'雪\n'}};
  j.append(id,'event',value);value.a.a='changed';
  const b=j.seal(id),expected=Buffer.from(`{"at":"1970-01-01T00:00:00.000Z","body":{"a":{"a":"雪\\n","z":2},"z":0},"kind":"event","seq":1,"sink":"audit","stream":"${id}"}\n`);
  assert.equal(b.id,`${id}/1-1`);assert.deepEqual(b.bytes,expected);assert.equal(b.sha256,hash(expected));
  b.bytes.fill(0);j.close();const k=f.open(),r=k.read(b.id);
  assert.deepEqual(r.bytes,expected);assert.equal(hash(r.bytes),r.sha256);assert.deepEqual(k.pending(id),[b.id]);
});
check('SIGKILL during seal leaves no batch or one complete batch, never duplicate membership',t=>{
  for(const phase of ['before','after']){
    const f=fixture(t),j=f.open(),id=j.bind('audit',dest);
    for(let i=1;i<=5;i++)j.append(id,'k',i);j.close();
    const src=`import fs from 'node:fs';import {DatabaseSync} from 'node:sqlite';import {openJournalBatch} from ${JSON.stringify(url)};
      const [dir,id,phase]=process.argv.slice(1),j=openJournalBatch({dir,env:{MCP_UPLOAD_BATCH_EVENTS:'3'}}),exec=DatabaseSync.prototype.exec;
      const die=()=>{fs.writeSync(1,phase);process.kill(process.pid,'SIGKILL');throw Error('SIGKILL returned');};
      DatabaseSync.prototype.exec=function(sql){if(sql==='COMMIT'&&phase==='before')die();
        const r=exec.call(this,sql);if(sql==='COMMIT'&&phase==='after')die();return r;};j.seal(id);`;
    const p=spawnSync(process.execPath,['--input-type=module','-e',src,f.dir,id,phase],{encoding:'utf8',timeout:15000});
    assert.ifError(p.error);assert.equal(p.stdout,phase);
    assert.ok(p.signal==='SIGKILL'||process.platform==='win32'&&p.status===1);
    const k=f.open();assert.deepEqual(k.pending(id),phase==='after'?[`${id}/1-3`]:[]);
    k.seal(id);assert.equal(k.seal(id),null);
    const all=k.pending(id).map(key=>k.read(key));for(const b of all)assert.equal(hash(b.bytes),b.sha256);
    assert.deepEqual(all.flatMap(b=>lines(b).map(r=>[r.seq,r.body])),range(5).map(n=>[n,n]));
  }
});
check('event and UTF-8 byte limits include LF; an oversized record seals alone',t=>{
  const f=fixture(t),j=f.open({env:{MCP_UPLOAD_BATCH_EVENTS:'2',MCP_UPLOAD_BATCH_KIB:'1'}}),id=j.bind('audit',dest);
  for(const b of [1,2,3,'雪'.repeat(220),'雪'.repeat(220),'雪'.repeat(500),7])j.append(id,'k',b);
  const batches=[];for(let b;(b=j.seal(id));)batches.push(b);
  assert.deepEqual(batches.map(b=>[b.first,b.last]),[[1,2],[3,4],[5,5],[6,6],[7,7]]);
  for(const b of batches)assert.equal(b.bytes.length>1024,b.first===6);
  assert.equal(lines(batches[3])[0].body,'雪'.repeat(500));
  const k=f.open(),s=k.bind('tail',dest);
  for(let i=0;i<129;i++)k.append(s,'n',i);
  assert.deepEqual([k.seal(s).last,k.seal(s).last],[128,129]);
  for(let i=0;i<2;i++)k.append(s,'big','A'.repeat(132*1024));
  assert.deepEqual([k.seal(s).last,k.seal(s).last],[130,131]); // default 256 KiB
});
check('one contiguous batch preserves UTC times on both sides of midnight',t=>{
  const f=fixture(t);let now=Date.parse('2026-12-18T23:59:59.999Z');
  const j=f.open({now:()=>now}),s=j.bind('audit',dest);j.append(s,'k',1);now++;j.append(s,'k',2);
  const b=j.seal(s);assert.deepEqual([b.first,b.last],[1,2]);
  assert.deepEqual(lines(b).map(r=>r.at),['2026-12-18T23:59:59.999Z','2026-12-19T00:00:00.000Z']);
});
check('identical legitimate records are distinct even at the same timestamp',t=>{
  const j=fixture(t).open({now:()=>0}),s=j.bind('audit',dest);
  j.append(s,'same',{n:1});j.append(s,'same',{n:1});
  assert.deepEqual(lines(j.seal(s)).map(r=>[r.seq,r.body]),[[1,{n:1}],[2,{n:1}]]);
});
function installV1(f,pruned=false){
  fs.mkdirSync(f.dir,{mode:0o700});
  const encoded=pruned?fs.readFileSync(new URL('./fixtures/journal-v1-pruned.b64',import.meta.url),'utf8'):v1;
  const bytes=inflateRawSync(Buffer.from(encoded,'base64'));
  assert.equal(hash(bytes),pruned?'a9f98df74770df6ad7a3676b89cae94ebb589cc7ca6589eebd1ef9da3b2cf6dc':
    '4dc84674a2e3bb55018ed6c2abeeb01aef7282179d1fe200084c750f678e1ccc');
  fs.writeFileSync(f.file,bytes,{mode:0o600});
}
check('migration preserves #461 bytes, receipt, quotas and rows; backfills isolated stream sequences',async t=>{
  const f=fixture(t);installV1(f);
  const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file));
  const one=q=>db.prepare(q).get(),all=q=>db.prepare(q).all();
  assert.equal(one('SELECT version FROM journal_schema').version,1);
  const batchCols='id,sink,sealed_ms,first_seq,last_seq,sha256,state,receipt,jsonl';
  const old=one('SELECT '+batchCols+' FROM batches'),rows=all('SELECT seq,sink,kind,body,created_ms,batch_id FROM records ORDER BY seq');
  const policy=all('SELECT * FROM writer_capacity ORDER BY sink'),j=f.open();
  assert.equal(one('SELECT version FROM journal_schema').version,3);
  assert.deepEqual(one('SELECT '+batchCols+' FROM batches'),old);
  assert.deepEqual(all('SELECT seq,sink,kind,body,created_ms,batch_id FROM records ORDER BY seq'),rows);
  assert.deepEqual(all('SELECT * FROM writer_capacity ORDER BY sink'),policy);
  const [unbound]=j.streams('audit');assert.equal(unbound.destination,null);assert.equal(unbound.active,false);
  assert.equal(one('SELECT stream_id FROM batches').stream_id,unbound.id);
  assert.deepEqual(all('SELECT stream_seq FROM records ORDER BY seq').map(r=>r.stream_seq),[1,1,2,3]);
  assert.equal(one('SELECT count(*) AS n FROM records WHERE stream_id IS NULL').n,0);
  const pinned=j.bind('audit',dest);assert.equal(j.seal(pinned),null);assert.throws(()=>j.seal(unbound.id),{code:'JOURNAL_STATE'});
  j.append(pinned,'new',5);const v=openJournal({dir:f.dir}),w=openJournalWriter({dir:f.dir,groupMs:0});
  try{
    assert.deepEqual(v.pending('audit')[0].bytes,Buffer.from(old.jsonl));assert.deepEqual(v.pending('audit')[0].receipt,{commit:'v1-receipt'});
    await w.append('audit','legacy',6);
    assert.deepEqual(lines(v.seal('audit')).map(r=>r.body),[4,6]);assert.deepEqual(lines(j.seal(pinned)).map(r=>r.body),[5]);
    v.ack(old.id);assert.equal(v.prune(Number.MAX_SAFE_INTEGER),1);assert.equal(w.stats().sinks.audit.usedRecords,3);
  }finally{w.close();v.close();}
});
// Construct the wire envelope independently; use its actual UTF-8 length, including LF.
function byteEdge(t,env,limit,extra){
  const j=fixture(t).open({env,now:()=>0}),stream=j.bind('audit',dest);
  const row=(seq,body)=>Buffer.from(JSON.stringify({at:'1970-01-01T00:00:00.000Z',body,kind:'k',seq,sink:'audit',stream})+'\n');
  const a=row(1,'雪'),text='x'.repeat(limit+extra-a.length-row(2,'').length),b=row(2,text);
  assert.equal(a.length+b.length,limit+extra);
  j.append(stream,'k','雪');j.append(stream,'k',text);
  const first=j.seal(stream);
  if(extra===0){assert.deepEqual([first.first,first.last],[1,2]);assert.deepEqual(first.bytes,Buffer.concat([a,b]));}
  else{assert.deepEqual([first.first,first.last],[1,1]);assert.deepEqual(first.bytes,a);
    const second=j.seal(stream);assert.deepEqual([second.first,second.last],[2,2]);assert.deepEqual(second.bytes,b);}
  assert.equal(j.seal(stream),null);
}
check('exact configured byte limit including final LF fits one batch',t=>byteEdge(t,{MCP_UPLOAD_BATCH_KIB:'1'},1024,0));
check('one UTF-8 byte over the configured limit splits between records',t=>byteEdge(t,{MCP_UPLOAD_BATCH_KIB:'1'},1024,1));
check('default byte limit is exactly 256 KiB including LF',t=>{byteEdge(t,{},256*1024,0);byteEdge(t,{},256*1024,1);});
check('default count limit is exactly 128 events',t=>{
  const j=fixture(t).open(),s=j.bind('audit',dest);for(const n of range(129))j.append(s,'k',n);
  assert.deepEqual(lines(j.seal(s)).map(r=>r.seq),range(128));assert.deepEqual(lines(j.seal(s)).map(r=>r.seq),[129]);assert.equal(j.seal(s),null);
});

const tables=db=>({
  rows:db.prepare('SELECT seq,sink,kind,body,created_ms,batch_id FROM records ORDER BY seq').all(),
  batches:db.prepare('SELECT id,sink,sealed_ms,first_seq,last_seq,sha256,state,receipt,jsonl FROM batches ORDER BY id').all(),
  quota:db.prepare('SELECT * FROM writer_capacity ORDER BY sink').all(),
  sequence:db.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all(),
});
check('SIGKILL inside migration rolls back to intact v1 before retry',async t=>{
  const f=fixture(t);installV1(f);const {DatabaseSync}=await import('node:sqlite');
  const before=new DatabaseSync(f.file);const snapshot=tables(before);before.close();
  // Child-only interception at the final version stamp. DDL and data backfill have
  // actually run on this connection, but nothing in the migration has committed.
  const src=`import fs from 'node:fs';import {DatabaseSync} from 'node:sqlite';import {openJournalBatch} from ${JSON.stringify(url)};
    const exec=DatabaseSync.prototype.exec,stamp='UPDATE journal_schema SET version=2;';
    DatabaseSync.prototype.exec=function(sql){const i=sql.indexOf(stamp);if(i<0)return exec.call(this,sql);
      exec.call(this,sql.slice(0,i));fs.writeSync(1,JSON.stringify([this.prepare('SELECT version FROM journal_schema').get().version,
        this.prepare('SELECT count(*) n FROM records WHERE stream_seq IS NOT NULL').get().n]));
      process.kill(process.pid,'SIGKILL');throw Error('kill returned');};openJournalBatch({dir:process.argv[1]});`;
  const p=spawnSync(process.execPath,['--input-type=module','-e',src,f.dir],{encoding:'utf8',timeout:15000});
  assert.ifError(p.error);assert.deepEqual(JSON.parse(p.stdout),[1,4]);assert.ok(p.signal==='SIGKILL'||process.platform==='win32'&&p.status===1);
  const raw=new DatabaseSync(f.file);
  try{
    assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(raw.prepare('SELECT version FROM journal_schema').get().version,1);assert.deepEqual(tables(raw),snapshot);
    assert.equal(raw.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='streams'").get().n,0);
    assert.ok(!raw.prepare('PRAGMA table_info(records)').all().some(r=>r.name==='stream_seq'));
    const j=f.open();assert.equal(raw.prepare('SELECT version FROM journal_schema').get().version,3);
    assert.deepEqual(tables(raw),snapshot);assert.equal(j.streams('audit')[0].last_seq,3);
  }finally{raw.close();}
});
check('two simultaneous v1 openers observe one migration and both append',async t=>{
  const f=fixture(t);installV1(f);
  const src=`import fs from 'node:fs';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';
    import {openJournalBatch} from ${JSON.stringify(url)};
    const [dir,tmp,me,peer]=process.argv.slice(1),exec=DatabaseSync.prototype.exec;
    let seen=null,migrations=0;DatabaseSync.prototype.exec=function(sql){
      if(sql==='BEGIN IMMEDIATE'&&seen===null){
        seen=this.prepare('SELECT version FROM journal_schema').get().version;fs.writeFileSync(path.join(tmp,me),'at BEGIN');
        const end=Date.now()+10000,wait=new Int32Array(new SharedArrayBuffer(4));
        while(!fs.existsSync(path.join(tmp,peer))){if(Date.now()>end)throw Error('barrier timeout');Atomics.wait(wait,0,0,5);}
      }
      if(sql.startsWith('CREATE TABLE streams('))migrations++;
      return exec.call(this,sql);};
    const j=openJournalBatch({dir}),id=j.bind('audit',${JSON.stringify(dest)}),seq=j.append(id,'k',me);
    j.close();console.log(JSON.stringify({seen,migrations,id,seq,me}));`;
  const child=(a,b)=>promisify(execFile)(process.execPath,['--input-type=module','-e',src,f.dir,f.tmp,a,b],{timeout:20000}).then(r=>JSON.parse(r.stdout));
  const both=await Promise.all([child('A','B'),child('B','A')]);assert.deepEqual(both.map(x=>x.seen),[1,1]);
  assert.deepEqual(both.map(x=>x.migrations).sort(),[0,1]);assert.equal(both[0].id,both[1].id);
  const j=f.open(),records=lines(j.seal(both[0].id));assert.deepEqual(records.map(x=>x.seq),[1,2]);
  assert.deepEqual(records.map(x=>x.body),both.sort((a,b)=>a.seq-b.seq).map(x=>x.me));
});
check('migration preserves pruned v1 history and multiple batch states',async t=>{
  const f=fixture(t);installV1(f,true);const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file));
  const before=tables(db);assert.equal(db.prepare('SELECT version FROM journal_schema').get().version,1);
  assert.deepEqual(before.rows.map(r=>r.seq),[2,4,5,6,7,8]);
  assert.deepEqual(before.batches.map(r=>r.state).sort(),['acked','sealed','sealed','uploaded']);
  const j=f.open();assert.deepEqual(tables(db),before);assert.equal(db.prepare('SELECT version FROM journal_schema').get().version,3);
  for(const b of before.batches)assert.equal(hash(b.jsonl),b.sha256);
  assert.deepEqual(db.prepare('SELECT stream_seq FROM records ORDER BY seq').all().map(r=>r.stream_seq),[1,1,2,3,4,5]);
  assert.equal(j.streams('audit')[0].last_seq,5);assert.equal(j.streams('tail')[0].last_seq,1);
  const old=f.track(openJournal({dir:f.dir}));assert.equal(old.append('audit','legacy',9),9);
  assert.deepEqual(lines(old.seal('audit')).map(r=>r.seq),[8,9]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});
check('matching_batch rejects cross-stream membership without changing either stream',async t=>{
  const f=fixture(t),j=f.open(),a=j.bind('audit',dest),b=j.bind('tail',dest);
  j.append(a,'k','a');j.append(b,'k','b');const batch=j.seal(a);
  const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file));
  assert.throws(()=>db.prepare('UPDATE records SET batch_id=? WHERE stream_id=?').run(batch.id,b),
    e=>e.errcode===1811 && e.message==='journal stream mismatch');
  assert.equal(db.prepare('SELECT batch_id FROM records WHERE stream_id=?').get(b).batch_id,null);
  assert.deepEqual(lines(j.seal(b)).map(x=>x.body),['b']);assert.deepEqual(j.read(batch.id).bytes,batch.bytes);
});
check('read rejects damaged sealed bytes with JOURNAL_CORRUPT',async t=>{
  const f=fixture(t),j=f.open(),s=j.bind('audit',dest);j.append(s,'k',1);const b=j.seal(s);j.close();
  const {DatabaseSync}=await import('node:sqlite'),db=new DatabaseSync(f.file);const damaged=Buffer.from(b.bytes);damaged[4]^=1;
  db.prepare('UPDATE batches SET jsonl=? WHERE id=?').run(damaged,b.id);db.close();
  const k=f.open();assert.throws(()=>k.read(b.id),{code:'JOURNAL_CORRUPT'});assert.deepEqual(k.pending(s),[b.id]);
});
check('seal rejects a gap after the previous range and a missing suffix',async t=>{
  const f=fixture(t),j=f.open(),s=j.bind('audit',dest);j.append(s,'k',1);const b=j.seal(s);
  j.append(s,'k',2);j.append(s,'k',3);const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file));
  for(const n of [2,3]){db.prepare('DELETE FROM records WHERE stream_id=? AND stream_seq=?').run(s,n);
    assert.throws(()=>j.seal(s),{code:'JOURNAL_CORRUPT'});assert.deepEqual(j.pending(s),[b.id]);}
  assert.deepEqual(j.read(b.id).bytes,b.bytes);
});
check('invalid destination returns JOURNAL_ARGUMENT without retiring the current stream',t=>{
  const j=fixture(t).open(),s=j.bind('audit',dest);
  for(const d of [null,{kind:'ftp'},{kind:'file',path:'relative'},{kind:'file',path:'bad\0path'},
    ...[0,-1,1.5,'1',Number.MAX_SAFE_INTEGER+1].map(repo_id=>({...dest,repo_id})),
    ...['', 'owner','a/b/c','a/..','owner/r?'].map(full_name=>({...dest,full_name})),
    ...['','@','a..b','a//b','a@{b','bad.lock','a/b.','a b','bad\\ref','bad[ref'].map(branch=>({...dest,branch}))])
    assert.throws(()=>j.bind('audit',d),{code:'JOURNAL_ARGUMENT'});
  assert.deepEqual(j.streams('audit').map(r=>[r.id,r.active]),[[s,true]]);
});
check('invalid sink names return JOURNAL_ARGUMENT for bind and list',t=>{
  const j=fixture(t).open();for(const sink of ['',null,1,'AUDIT','a/b','a'.repeat(33)]){
    assert.throws(()=>j.bind(sink,dest),{code:'JOURNAL_ARGUMENT'});assert.throws(()=>j.streams(sink),{code:'JOURNAL_ARGUMENT'});}
});
for(const key of ['MCP_UPLOAD_BATCH_EVENTS','MCP_UPLOAD_BATCH_KIB'])check(`${key} rejects empty, nondecimal and out-of-range values`,t=>{
  const f=fixture(t);
  for(const bad of ['', ' ', 'no', '0','-1','1.5','1e3','0x10','4097','9'.repeat(100)]){
    assert.throws(()=>openJournalBatch({dir:f.dir,env:{[key]:bad}}),
      {code:'JOURNAL_ARGUMENT',message:`${key} must be a decimal integer from 1 to 4096`});
    assert.equal(fs.existsSync(f.dir),false);
  }
  for(const n of ['1','4096']){const j=f.open({env:{[key]:n}});assert.deepEqual(j.streams('audit'),[]);j.close();}
});
check('row-4 full quota returns journal_full and rolls back sequence allocation',async t=>{
  const f=fixture(t),w=f.track(openJournalWriter({dir:f.dir,groupMs:0,limits:{audit:{maxRecords:1,maxBytes:1024}}}));
  await w.append('audit','old',1);const j=f.open(),s=j.bind('audit',dest),used=w.stats().sinks.audit;
  assert.throws(()=>j.append(s,'k',2),{code:'journal_full'});assert.deepEqual(w.stats().sinks.audit,used);
  assert.equal(j.streams('audit').find(r=>r.id===s).last_seq,0);assert.equal(j.seal(s),null);
  const old=f.track(openJournal({dir:f.dir})),b=old.seal('audit');old.markUploaded(b.id,'ok');old.ack(b.id);old.prune(Number.MAX_SAFE_INTEGER);
  assert.equal(j.append(s,'k',2),1);assert.deepEqual(lines(j.seal(s)).map(r=>r.body),[2]);
});
check('sink without a row-4 quota returns journal_full without consuming a sequence',t=>{
  const f=fixture(t),w=f.track(openJournalWriter({dir:f.dir,limits:{audit:{maxRecords:1,maxBytes:1024}}}));
  const j=f.open(),s=j.bind('tail',dest);assert.throws(()=>j.append(s,'k',1),{code:'journal_full'});
  assert.equal(j.streams('tail')[0].last_seq,0);assert.equal(w.stats().sinks.audit.usedRecords,0);
});
check('early v2 index cleanup keeps data and the indexed frontier seek',async t=>{
  const f=fixture(t),j=f.open(),s=j.bind('audit',dest);j.append(s,'k',1);const first=j.seal(s);j.append(s,'k',2);j.close();
  const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file));
  db.exec('CREATE INDEX IF NOT EXISTS stream_unsealed ON records(stream_id,stream_seq) WHERE batch_id IS NULL');
  const k=f.open(),names=db.prepare('PRAGMA index_list(records)').all();assert.ok(!names.some(r=>r.name==='stream_unsealed'));
  assert.ok(names.some(r=>r.name==='stream_record'&&r.unique===1));
  const plan=db.prepare('EXPLAIN QUERY PLAN SELECT stream_seq,batch_id,kind,created_ms,body FROM records WHERE stream_id=? AND stream_seq>? ORDER BY stream_seq LIMIT ?').all(s,1,128);
  assert.ok(plan.some(r=>/SEARCH records USING INDEX stream_record/.test(r.detail)));
  assert.ok(!plan.some(r=>/SCAN records|TEMP B-TREE/.test(r.detail)));
  assert.deepEqual(k.read(first.id).bytes,first.bytes);assert.deepEqual(lines(k.seal(s)).map(r=>r.seq),[2]);
});

test('journal batch: Node 20 unavailable path emits one line and creates no file',{skip:supported&&'unsupported runtime only'},t=>{
  const {dir}=fixture(t),logs=[];
  assert.equal(journalAvailable().ok,false);
  for(let i=0;i<2;i++)assert.equal(openJournalBatch({dir,log:m=>logs.push(m)}),null);
  assert.deepEqual(logs,[`journal: unavailable (node ${process.versions.node}); continuing in RAM (requires built-in node:sqlite DatabaseSync)`]);
  assert.equal(fs.existsSync(dir),false);
});

// Reproduce both raw DB hashes with Node v22.24.0 and the unmodified #461 code at
// db59dfee6b7eb59a91bbdeb1fdd446f26e98a27c: node scripts/generate-journal-v1-fixture.mjs basic
// (use "pruned" for fixtures/journal-v1-pruned.b64). This helper pins source bytes, times and UUIDs.
// Deflated, checkpointed database made by the unmodified #461 store and group writer:
// audit 1, tail 2, audit 3; seal/upload audit; append audit 4. No production data.
const v1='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';

// Row 10 (schema v3): acknowledged frontier + resolved file root.
check('v2 journal migrates forward to v3 with data, IDs and sealed bytes intact',async t=>{
  const f=fixture(t);let j=f.open();const s=j.bind('audit',dest);
  j.append(s,'k',1);j.append(s,'k',2);const sealed=j.seal(s);j.append(s,'k',3);j.close();
  const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file));
  // Take the file back to the exact v2 shape: no row 10 columns, version 2.
  db.exec(`ALTER TABLE streams DROP COLUMN real_path;ALTER TABLE streams DROP COLUMN frontier_seq;
    ALTER TABLE streams DROP COLUMN frontier_sha;UPDATE journal_schema SET version=2;`);
  const cols=()=>db.prepare('PRAGMA table_info(streams)').all().map(r=>r.name);
  assert.deepEqual(cols(),['id','sink','destination','active','last_seq']);
  const before={rows:db.prepare('SELECT * FROM records ORDER BY seq').all(),batches:db.prepare('SELECT * FROM batches').all(),
    streams:db.prepare('SELECT * FROM streams').all()};
  j=f.open();
  assert.equal(db.prepare('SELECT version FROM journal_schema').get().version,3);
  assert.deepEqual(cols(),['id','sink','destination','active','last_seq','real_path','frontier_seq','frontier_sha']);
  assert.deepEqual(db.prepare('SELECT * FROM records ORDER BY seq').all(),before.rows);
  assert.deepEqual(db.prepare('SELECT * FROM batches').all(),before.batches);
  assert.deepEqual(db.prepare('SELECT id,sink,destination,active,last_seq FROM streams').all(),before.streams);
  assert.deepEqual({...db.prepare('SELECT real_path,frontier_seq,frontier_sha FROM streams').get()},{real_path:null,frontier_seq:0,frontier_sha:null});
  assert.equal(j.bind('audit',dest),s);assert.deepEqual(j.pending(s),[sealed.id]);assert.deepEqual(j.read(sealed.id).bytes,sealed.bytes);
  assert.deepEqual(lines(j.seal(s)).map(r=>r.seq),[3]);
  j.close();j=f.open();assert.equal(db.prepare('SELECT version FROM journal_schema').get().version,3);   // second open: no-op
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
});
check('a v1 journal reaches v3 in one open',async t=>{
  const f=fixture(t);installV1(f);const j=f.open();
  const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file));
  assert.equal(db.prepare('SELECT version FROM journal_schema').get().version,3);
  const s=j.bind('audit',dest);assert.deepEqual(j.status(s).frontier,{seq:0,sha256:null});
});
check('file binding persists the resolved root; a root that resolves elsewhere is a new stream',t=>{
  const f=fixture(t),root=path.join(f.tmp,'out'),real=path.join(f.tmp,'real'),other=path.join(f.tmp,'other');
  let j=f.open();const plain=j.bind('audit',{kind:'file',path:root});
  assert.deepEqual(j.streams('audit')[0].destination,{kind:'file',path:root});assert.equal('realPath' in j.streams('audit')[0],false);
  assert.equal(j.bind('audit',{kind:'file',path:root,realPath:real}),plain);            // first resolved root is recorded
  assert.equal(j.streams('audit')[0].realPath,real);
  j.append(plain,'k',1);const b=j.seal(plain);
  assert.deepEqual(b.destination,{kind:'file',path:root,realPath:real});
  j.close();j=f.open();
  assert.equal(j.bind('audit',{kind:'file',path:root,realPath:real}),plain);assert.equal(j.bind('audit',{kind:'file',path:root}),plain);
  assert.equal(j.streams('audit')[0].realPath,real);
  const moved=j.bind('audit',{kind:'file',path:root,realPath:other});assert.notEqual(moved,plain);
  assert.deepEqual(j.streams('audit').map(r=>[r.id,r.active,r.realPath]),[[plain,false,real],[moved,true,other]]);
  assert.deepEqual(j.read(b.id).destination,{kind:'file',path:root,realPath:real});      // old backlog stays pinned
  for(const bad of ['relative','',7,null,real+path.sep+'..'+path.sep+'x'])
    assert.throws(()=>j.bind('tail',{kind:'file',path:root,realPath:bad}),{code:'JOURNAL_ARGUMENT'});
  assert.deepEqual(j.streams('tail'),[]);
  const g=j.bind('tail',{...dest,realPath:real});assert.equal('realPath' in j.streams('tail')[0],false);assert.ok(g);
});
