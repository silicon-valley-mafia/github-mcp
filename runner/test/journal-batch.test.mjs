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
  for(const id of [a,b])assert.match(id,/^[a-f0-9]{32}$/);
  assert.notEqual(a,b);j.close();const k=f.open();
  assert.equal(k.bind('tail',dest),b);assert.equal(k.bind('audit',dest),a);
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
    const out=[];for(let i=0;i<32;i++)out.push([j.append(id,'k',me+i),me+i]);j.close();console.log(JSON.stringify(out));`;
  const run=(a,b)=>promisify(execFile)(process.execPath,['--input-type=module','-e',src,f.dir,f.tmp,id,a,b],{timeout:20000}).then(r=>JSON.parse(r.stdout));
  const reports=(await Promise.all([run('A','B'),run('B','A')])).flat().sort((x,y)=>x[0]-y[0]);
  assert.deepEqual(reports.map(r=>r[0]),range(64));assert.equal(new Set(reports.map(r=>r[1])).size,64);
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
check('migration preserves #461 bytes, receipt, quotas and rows; backfills isolated stream sequences',async t=>{
  const f=fixture(t);fs.mkdirSync(f.dir,{mode:0o700});
  const bytes=inflateRawSync(Buffer.from(v1,'base64'));
  assert.equal(hash(bytes),'4dc84674a2e3bb55018ed6c2abeeb01aef7282179d1fe200084c750f678e1ccc');
  fs.writeFileSync(f.file,bytes,{mode:0o600});
  const {DatabaseSync}=await import('node:sqlite'),db=f.track(new DatabaseSync(f.file));
  const one=q=>db.prepare(q).get(),all=q=>db.prepare(q).all();
  assert.equal(one('SELECT version FROM journal_schema').version,1);
  const batchCols='id,sink,sealed_ms,first_seq,last_seq,sha256,state,receipt,jsonl';
  const old=one('SELECT '+batchCols+' FROM batches'),rows=all('SELECT seq,sink,kind,body,created_ms,batch_id FROM records ORDER BY seq');
  const policy=all('SELECT * FROM writer_capacity ORDER BY sink'),j=f.open();
  assert.equal(one('SELECT version FROM journal_schema').version,2);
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
test('journal batch: Node 20 unavailable path emits one line and creates no file',{skip:supported&&'unsupported runtime only'},t=>{
  const {dir}=fixture(t),logs=[];
  assert.equal(journalAvailable().ok,false);
  for(let i=0;i<2;i++)assert.equal(openJournalBatch({dir,log:m=>logs.push(m)}),null);
  assert.deepEqual(logs,[`journal: unavailable (node ${process.versions.node}); continuing in RAM (requires built-in node:sqlite DatabaseSync)`]);
  assert.equal(fs.existsSync(dir),false);
});

// Deflated, checkpointed database made by the unmodified #461 store and group writer:
// audit 1, tail 2, audit 3; seal/upload audit; append audit 4. No production data.
const v1='7d1NbxtFGAfwWdu1HSfptqBgJAtpZF7iVWzwxq7jBorYOJPWwnVaeyPak1l7x8lSvzTeNVBVOTSUCx8AiQsSCCHEDYkLB74AByRuiAsHLkigHqhULj2gHa+d2HlRDry1+v8Oye7OzLMzz46drO1JqldLlsNps9trGw7NkDPE5yOvUUoICRBCZsieiHeMeMclb1siRwuQFz/6alb+kMwG7xH549NJeXP21ZnfZ96fyU3/Evl6+rOpV8PR4D0CAADwD9p9YTYUU2Lhu086PWtzk/fe6VkO79V6vMUNm/d4o9sz7UKFaTqjeqV48SKr0PE6VFvTWYWushLTGV0vU68RXWEXi2W6cWXVbeu1aRg3jYbl3KJVptO+zc2aV/vC/p2UmhS79VsO90rEZiqRWVxo8c6ms5UoaFU9sV5afdG2OjeoVqUrpfUVRTlQfMPqmMcU17vmrb1ihb5xiVUYdWNeGAZ/mbLy6u5zM6HYfCx89+x4ohpbRm/z+DwNqnhpKparrKL/PWlaOCJNC5NpKrM3jkuTW3xMmtziY9I0DD5Ikz0dij0fC7+vjqfJMNuWc2yWRA26wtbWK+yoLEWoUGUlVtBpQasytyNlWl7XKbtWrOrVhFem0rXK+uUD6Tyk21Qrr46l+JW28e5we6/wX0rsKxfcs4uTKVR3x1bRilWW0FbWK3py/q1uv9cxWrVmv9WaV9yEi6zfaU+FogsL0ntnHaPe4hOjntidHuZfWykdmHAJMRqdXdPplUrxsla5Tl9n10WCyxulUnLUO1os68y9fGNFw7QdKNzL4YEyusrWtI2STtPJ/ZfhmHrKhUgwenVBIlbH5O/a2y3L4TWj73TFfm1iSDV14sDM1XAw+mxMskX1uuE0tmrbfd7nYpPbES9BxfIqu0b3lbvz0asj8pRsWj3bqdl8W7kcCkafj0mWCDkYQU1U9UYzNRZzf4V9kzwxOJdlKjwYcsPdie6PJ/rgVQ0fFm/UyWE80Um3e97EH8anxapI6ZVTQXfaXBezxsujzbf7vNOY3A2NzZqJwkTHaHNxojs3AqFoLCa9lxIxvY5434JjMUad5Nuja71/zmkb+nqxXKiwy6ysJ+nexBxNKioeW+PHxFOEeFBN1G30uOFws9Y+ZHbuJUY0qrA1VmHlAquOLrdlKm5ivR9yBa1a0FaZspv3idHevShG61X2vgXGRrsX6JhH16GDtLnROqLfYrCjSXjIuFrGkUX2lrF4LndY9mzHcPh4AS1cYoXXE4OSYpkm5ge9mk/O92+2uoYpNo3GDW7OK0rSvbbcuumIIEn6lt3ttMQz3CigkvIHo1rsqIewl62a6m2cIoSE3d9X3pSCUUWRdkS+h8+GdmOLt43xPf9Y9sfLEm/znm11O4dNO0Ua3cGf9AsAAAAAAAAAPGpm3dt6+SGRHyIXAAAAAAAAAI8jn+Qb3P+f/p6c/h75AAAAAAAAgEfF7kvSzEb01JR0Z/aZl3ezWSO3xHP5espsnk+nshm1karX07lUXc2l8/n0YlM1l4y+aTnSpx+0lK/9hprLLqUXjYyxtJhPL+Wy3DDUrJrPpvNGYzGbM87lmtlmJsuzzUY+X29kcua5RjPLjXOZfCPL1eHigNvxRrfdtpz4cvxtNeWtDojv3I7bfDu+rCbj7sKH+HJcnDuejLsLO+LL8W7LjCfj7moOUWlvCUd8WV06v5RT87mlbDqf24l4kTIniZQ5MtL59E4kIt7//5HIP2L2AAAAAAAAADxq5v0bUyd5+WNW/pUEZI3IO/IPsiZ/g8wBAAAAAAAAHGLZHyLRJ+VTG+It+G7LzIgPE3x5kpvvZWmirSrafn6Stk8FBm3JsG1WtP12zhcic+5xx7Ba3Za5KA5/QQh5eqy6d6rB+v/7RL6PSwkAAAAAAADwGJmW/DHJ+3cUgYj8gPjkn4n8s/yb/BuSAwAAAAAAAPAo3usHopIk3vIPBCKBOUlyPxXg8xFCIlPicER+SALyJ0T+U/5D/k7+BCkDAAAAAAAA+A8k/BvSSdYD+E+64j/gJ1LA/eK+ChAY/P2/B0R+gFQDAAAAAAAAPF6mAtGpwfv/7vp/n/wTkX+S7yEvAAAAAAAAAP93Z6Vg1O+TBrf1bxLyxGBfGu5Tctt/xhecc+u4qwDEoURE3P/fcz//j/t/AAAAAAAAgMdC2D83+AsAYX908ELBXw==';
