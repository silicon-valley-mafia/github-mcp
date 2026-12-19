import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {makeAuditLog} from '../audit.mjs';
import {makeFileAppend} from '../audit-sink.mjs';
import {migrateFileRoot,publishBatch,bindFileRoot} from '../journal-file.mjs';
import {projectBytes,receiptPath} from '../journal-receipt.mjs';
import {openJournalBatch} from '../journal-batch.mjs';
import {openJournalDrain} from '../journal-drain.mjs';
import {journalAvailable} from '../journal-store.mjs';

const env={MCP_JOURNAL_DRAIN_TEST:'1',MCP_UPLOAD_BATCH_MIN_AGE_S:'0'};
const stream='a'.repeat(32), day='github-mcp-audit/2026-12/2026-12-19.jsonl';
const owner='.mcp-drain-owner', refused={state:'halted',code:'LEGACY_ROOT_UNMIGRATED'};
function temp(t){
  const dir=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'hc-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  return dir;
}
function batch(dir,seq){
  const bytes=Buffer.from(JSON.stringify({stream,sink:'audit',seq,kind:'event',at:'2026-12-19T00:00:00.000Z',body:{tool:'repeat'}})+'\n');
  return {stream,sink:'audit',first:seq,last:seq,id:`${stream}/${seq}-${seq}`,bytes,state:'sealed',
    destination:bindFileRoot(dir),sha256:createHash('sha256').update(bytes).digest('hex')};
}
function flat(dir){
  const batches=[batch(dir,1),batch(dir,2)];
  for(const b of batches){
    const {receipt,files}=projectBytes(b);
    const marker=path.join(dir,receiptPath(receipt));
    fs.mkdirSync(path.dirname(marker),{recursive:true});
    fs.writeFileSync(marker,JSON.stringify(receipt)+'\n');
    for(const [rel,data] of files){
      const p=path.join(dir,rel);fs.mkdirSync(path.dirname(p),{recursive:true});fs.appendFileSync(p,data);
    }
  }
  return batches;
}
const snapshot=dir=>fs.readdirSync(dir,{recursive:true}).sort().map(p=>[p,fs.statSync(path.join(dir,p)).isFile()?fs.readFileSync(path.join(dir,p)):null]);

for (const [caller,flag] of [['local',undefined],['server','0']]) {
  test(`M1 ${caller} switch off: exact legacy filesystem calls and bytes, no guard`,async t=>{
    const dir=temp(t), file=path.join(dir,day);
    // Pin each entry point to the factory signature exercised below, without
    // starting the hosted server or connecting to a live runner.
    const source=fs.readFileSync(new URL(`../${caller}.mjs`,import.meta.url),'utf8');
    assert.ok(source.includes('makeAuditLog({ local: true, appendText: makeFileAppend(sink.dir) })'));
    const old=process.env.MCP_JOURNAL_DRAIN_TEST;
    if(flag===undefined) delete process.env.MCP_JOURNAL_DRAIN_TEST;
    else process.env.MCP_JOURNAL_DRAIN_TEST=flag;
    const calls=[];
    try {
      for(const op of ['mkdir','appendFile','writeFile','lstat','readdir','unlink','open','rename']) {
        const original=fs.promises[op];
        t.mock.method(fs.promises,op,(...args)=>{calls.push([op,...args]);return original(...args);});
      }
      const sink={dir};
      const audit=makeAuditLog({local:true,appendText:makeFileAppend(sink.dir),usage:null,dir:'github-mcp-audit',flushAt:0});
      const event={at:'2026-12-19T00:00:00.000Z',tool:'list',decision:'allow'};
      const text=JSON.stringify(event)+'\n';
      audit.add([event]);
      assert.equal((await audit.flush()).written,1);
      assert.deepEqual(calls,[['mkdir',path.dirname(file),{recursive:true}],['appendFile',file,text,'utf8']]);
      assert.equal(fs.readFileSync(file,'utf8'),text);
    } finally {
      t.mock.restoreAll();
      if(old===undefined) delete process.env.MCP_JOURNAL_DRAIN_TEST;
      else process.env.MCP_JOURNAL_DRAIN_TEST=old;
    }
  });
}
for(const fails of [false,true]) test(`M1 guard unlink throws: preserve ${fails?'original append error':'successful result and exactly one line'}`,async t=>{
  const dir=temp(t), file=path.join(dir,day), fsp=Object.create(fs.promises);
  const original=Object.assign(Error('append failed'),{code:'ENOSPC'});
  const guards=[];
  fsp.unlink=p=>{guards.push(p);throw Object.assign(Error('busy'),{code:'EBUSY'});};
  if(fails) fsp.appendFile=async()=>{throw original;};
  const write=makeFileAppend(dir,fsp,env);
  const result=write({path:day,text:'{}\n'});
  if(fails) {
    await assert.rejects(result,e=>e===original);
    assert.equal(fs.existsSync(file),false);
  } else {
    assert.deepEqual(await result,{file});
    assert.equal(fs.readFileSync(file,'utf8'),'{}\n');
  }
  assert.equal(guards.length,1);
  assert.match(path.basename(guards[0]),/^\.mcp-legacy-/);
});

test('A-W1 unmarked legacy output stays byte identical; marked root refuses twice with one diagnostic',async t=>{
  const plain=temp(t),dir=temp(t),data={path:day,text:'{}\n'};
  await makeFileAppend(plain)(data);
  assert.equal(fs.readFileSync(path.join(plain,day),'utf8'),data.text);
  assert.deepEqual(fs.readdirSync(plain),['github-mcp-audit']);
  const legacy=makeFileAppend(dir,fs.promises,env);
  assert.equal((await publishBatch(batch(dir,1),{env})).state,'published');
  const before=snapshot(dir), messages=[];
  const write=process.stderr.write;
  try {
    process.stderr.write=s=>{messages.push(String(s));return true;};
    for(let i=0;i<2;i++) await assert.rejects(legacy(data),{code:'DRAIN_ROOT_OWNED'});
  } finally {process.stderr.write=write;}
  assert.deepEqual(messages,['audit file: drain owns this root; legacy append refused\n']);
  assert.deepEqual(snapshot(dir),before);
});
test('A-W1 active legacy append prevents drain enrollment',async t=>{
  const dir=temp(t), b=batch(dir,1);
  let result;
  const fsp=Object.create(fs.promises);
  fsp.appendFile=async (...args)=>{result=await publishBatch(b,{env});return fs.promises.appendFile(...args);};
  await makeFileAppend(dir,fsp,env)({path:day,text:'{}\n'});
  assert.deepEqual(result,{state:'retry',code:'root_locked'});
  assert.deepEqual(await publishBatch(b,{env}),refused);
  assert.equal(fs.existsSync(path.join(dir,owner)),false);
});
test('A-W5 unmarked flat root is unchanged on publish or incomplete migration evidence',async t=>{
  const dir=temp(t),batches=flat(dir),before=snapshot(dir);
  assert.deepEqual(await publishBatch(batches[0],{env}),refused);
  assert.deepEqual(await migrateFileRoot(dir,batches.slice(0,1),{env}),refused);
  assert.equal((await migrateFileRoot(dir,batches,{env:{}})).code,'migration_disabled');
  assert.deepEqual(snapshot(dir),before);
});
test('A-W5 real drain refuses an unmigrated root once and retains the batch',
  {skip:journalAvailable().ok?false:'Requires node:sqlite'},async t=>{
    const dir=temp(t);flat(dir);const before=snapshot(dir),logs=[];
    const journal=openJournalBatch({dir:temp(t),env});
    const d=openJournalDrain({journal,env,log:m=>logs.push(m)});
    try {
      const id=await d.bind('audit',{kind:'file',path:dir});
      await d.append(id,'event',{tool:'new'});
      await d.tick();await d.tick();
      assert.equal(logs.filter(m=>m.includes('LEGACY_ROOT_UNMIGRATED')).length,1);
      assert.equal(journal.pending(id).length,1);
      assert.deepEqual(snapshot(dir),before);
    } finally {await d.stop();journal.close();}
  });
test('A-W5 complete retained evidence migrates idempotently and replay keeps both identical lines',async t=>{
  const dir=temp(t),batches=flat(dir),file=path.join(dir,day),before=fs.readFileSync(file);
  assert.equal((await migrateFileRoot(dir,batches,{env})).state,'migrated');
  assert.equal((await migrateFileRoot(dir,batches,{env})).state,'already_migrated');
  for(const b of batches) assert.equal((await publishBatch(b,{env})).state,'already_published');
  assert.deepEqual(fs.readFileSync(file),before);
  assert.equal((await publishBatch(batch(dir,3),{env})).state,'published');
  assert.equal(fs.readFileSync(file,'utf8').trimEnd().split('\n').length,3);
});
test('A-W5 kill after installing offsets: no ownership until verified restart',async t=>{
  const dir=temp(t),batches=flat(dir),file=path.join(dir,day),before=fs.readFileSync(file);
  const src=`import {migrateFileRoot} from ${JSON.stringify(new URL('../journal-file.mjs',import.meta.url).href)};
    const batches=JSON.parse(process.argv[2]);
    await migrateFileRoot(process.argv[1],batches,{env:{MCP_JOURNAL_DRAIN_TEST:'1'},point(n){if(n==='migration-link')process.kill(process.pid,'SIGKILL');}});`;
  const p=spawnSync(process.execPath,['--input-type=module','-e',src,dir,JSON.stringify(batches)],{timeout:90000});
  assert.ifError(p.error);
  assert.ok(p.signal==='SIGKILL'||(process.platform==='win32'&&p.status===1));
  assert.ok(fs.existsSync(path.join(dir,'.mcp-receipts/v1',stream,'offsets.bin')));
  assert.ok(!fs.existsSync(path.join(dir,owner)));
  assert.deepEqual(await publishBatch(batches[0],{env}),refused);
  assert.equal((await migrateFileRoot(dir,batches,{env})).state,'migrated');
  assert.deepEqual(fs.readFileSync(file),before);
  for(const b of batches) assert.equal((await publishBatch(b,{env})).state,'already_published');
});
