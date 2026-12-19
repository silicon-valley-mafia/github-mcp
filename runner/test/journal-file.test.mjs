import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {claimScope,scopedClaimName} from '../journal-claim.mjs';
import {publishBatch,readDay,bindFileRoot} from '../journal-file.mjs';
import {makeFileAppend} from '../audit-sink.mjs';
import {cleanEvent} from '../audit.mjs';

const stream = '0123456789abcdef'.repeat(2);
const at = '2026-12-18T23:59:59.000Z';
const event = {at,conn:'pc',decision:'allow',gh:0,ms:4,tool:'list_é'};
const line = JSON.stringify({at,conn:'pc',tool:'list_é',decision:'allow',ms:4,gh:0})+'\n';
const day = 'github-mcp-audit/2026-12/2026-12-18.jsonl';
const marker = `.mcp-receipts/v1/${stream}/1-2.json`;
const segment = `runner-logs/2026-12/pc/${stream}/1-2.jsonl`;
const win = process.platform === 'win32';
function root(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'row9-')));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  return dir;
}
function seal(dir, bodies=[event,event], sink='audit', first=1) {
  const last = first+bodies.length-1;
  const bytes = Buffer.from(bodies.map((body,i) =>
    JSON.stringify({at,body,kind:'record',seq:first+i,sink,stream})+'\n').join(''));
  return {destination:{kind:'file',path:dir},state:'sealed',id:`${stream}/${first}-${last}`,
    first,last,stream,sink,bytes,sha256:createHash('sha256').update(bytes).digest('hex')};
}
const read = (dir,p) => fs.readFileSync(path.join(dir,p),'utf8');
function put(dir,p,text) {
  const file = path.join(dir,p);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,text);
}
function snapshot(dir) {
  return Object.fromEntries(fs.readdirSync(dir,{recursive:true}).sort().map(p =>
    [p,fs.lstatSync(path.join(dir,p)).isDirectory()?null:read(dir,p)]));
}
async function check(batch,state='published') {
  const result = await publishBatch(batch);
  assert.equal(result.state,state,JSON.stringify(result));
  if (state.endsWith('published')) assert.equal(result.code,state);
}
function child(batch,stop='',tz='UTC') {
  const code = `
    import {publishBatch} from ${JSON.stringify(new URL('../journal-file.mjs',import.meta.url).href)};
    const b = JSON.parse(process.argv[1]);
    b.bytes = Buffer.from(b.bytes);
    const result = await publishBatch(b,{point(name,p){
      if (name===process.argv[2]) process.exit(77);
    }});
    if(result.state!=='published') throw Error(JSON.stringify(result));
  `;
  const r = spawnSync(process.execPath,['--input-type=module','-e',code,JSON.stringify(batch),stop],
    {env:{...process.env,TZ:tz},encoding:'utf8',timeout:30000});
  assert.ifError(r.error);
  assert.equal(r.status,stop?77:0,r.stderr);
}

test('01 publish exact legacy bytes, repeated rows and schema 1 receipt',async t => {
  const dir=root(t), b=seal(dir);
  await check(b);
  assert.equal(read(dir,day),line.repeat(2));
  assert.equal(read(dir,marker),JSON.stringify({stream,first:1,last:2,sha256:b.sha256,paths:[day],schema:1})+'\n');
});
test('02 original UTC midnight splits two days under one receipt',async t => {
  const dir=root(t), next={...event,at:'2026-12-18T19:00:00-05:00'};
  await check(seal(dir,[event,next]));
  const tomorrow=day.replace('18.jsonl','19.jsonl');
  assert.equal(read(dir,day),line);
  assert.equal(read(dir,tomorrow),line.replace(at,next.at));
  assert.deepEqual(JSON.parse(read(dir,marker)).paths,[day,tomorrow]);
  assert.deepEqual(fs.readdirSync(path.dirname(path.join(dir,marker))).sort(),['1-2.json','frontier.json','offsets.bin']);
});
test('03 replay before and after a later identical range keeps multiplicity',async t => {
  const dir=root(t), b=seal(dir);
  await check(b);
  await check(b,'already_published');
  assert.equal(read(dir,day),line.repeat(2));
  await check(seal(dir,[event],'audit',3));
  await check(b,'already_published');
  assert.equal(read(dir,day),line.repeat(3));
});
for (const stop of ['day-temp','day-rename','mid-append','before-receipt','intent-temp','intent-link','receipt-temp','receipt-link','frontier-temp','frontier-rename']) {
  test(`04 forced child exit at ${stop}: ignore poisoned scratch and publish once`,async t => {
    const dir=root(t), b=seal(dir);
    if (!stop.startsWith('day-')) put(dir,day,line);
    child(b,stop);
    const temps=fs.readdirSync(dir,{recursive:true}).filter(p=>p.endsWith('.tmp'));
    if (stop.endsWith('-temp')) assert.ok(temps.length);
    for (const p of temps) if (fs.statSync(path.join(dir,p)).nlink===1) put(dir,p,'poison');
    await check(b,['receipt-link','frontier-temp','frontier-rename'].includes(stop)?'already_published':'published');
    await check(b,'already_published');
    assert.equal(read(dir,day),line.repeat(stop.startsWith('day-')?2:3));
    assert.ok(!fs.existsSync(path.join(dir,pending)));
  });
}
test('05 killed live append leaves a partial span; replay truncates then repairs',async t => {
  const dir=root(t), b=seal(dir);
  put(dir,day,line);
  child(b,'mid-append');
  const torn=fs.readFileSync(path.join(dir,day));
  assert.ok(torn.length>Buffer.byteLength(line) && torn.length<Buffer.byteLength(line.repeat(3)));
  assert.deepEqual(torn,Buffer.from(line.repeat(3)).subarray(0,torn.length));
  await check(b);
  assert.equal(read(dir,day),line.repeat(3));
});
for (const [name,change] of Object.entries({
  'different digest':dir=>put(dir,marker,JSON.stringify({...JSON.parse(read(dir,marker)),sha256:'0'.repeat(64)})),
  'overlap':dir=>{
    put(dir,marker.replace('1-2','2-3'),read(dir,marker));
    // Avoid timestamp aliasing on coarse filesystems when simulating an external edit.
    fs.utimesSync(path.dirname(path.join(dir,marker)),1,1);
  },
  'receipt without data':dir=>fs.unlinkSync(path.join(dir,day)),
  'changed span':dir=>put(dir,day,line.repeat(2).replace('allow','block')),
})) test(`06 ${name}: halt without writes`,async t => {
  const dir=root(t), b=seal(dir);
  await check(b);
  change(dir);
  const before=snapshot(dir);
  assert.deepEqual(await publishBatch(b),{state:'halted',code:'receipt_divergent'});
  assert.deepEqual(snapshot(dir),before);
});
test('07 legacy cleanEvent and real makeFileAppend byte parity',async t => {
  const dir=root(t), legacy=root(t), events=[event,{...event,msg:'ok',repo:'a/b',risk:3}];
  await makeFileAppend(legacy)({path:day,text:events.map(e=>JSON.stringify(cleanEvent(e))+'\n').join('')});
  await check(seal(dir,events));
  assert.deepEqual(fs.readFileSync(path.join(dir,day)),fs.readFileSync(path.join(legacy,day)));
});
test('08 reopen after immutable segment link before receipt',async t => {
  const dir=root(t), b=seal(dir,undefined,'tail');
  child(b,'segment-link');
  const file=path.join(dir,segment), ino=fs.statSync(file,{bigint:true}).ino;
  assert.deepEqual(fs.readFileSync(file),b.bytes);
  await check(b);
  await check(b,'already_published');
  assert.equal(fs.statSync(file,{bigint:true}).ino,ino);
  assert.deepEqual(fs.readFileSync(file),b.bytes);
});
test('09 Windows exclusive day handle retries then publishes once',
  {skip:win?false:'Requires Windows FileShare.None',timeout:45000}, async t => {
    const dir=root(t), b=seal(dir);
    put(dir,day,line);
    const ps=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      "$f=[IO.File]::Open($env:ROW9_DAY,'Open','ReadWrite','None'); try { [Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }"],
      {env:{...process.env,ROW9_DAY:path.join(dir,day)}});
    const closed=once(ps,'close');
    try {
      const [msg]=await Promise.race([once(ps.stdout,'data'),closed.then(()=>{throw Error('lock failed');})]);
      assert.match(String(msg),/ready/);
      await check(b,'retry');
    } finally { ps.stdin.end('\n'); await closed; }
    await check(b);
    await check(b,'already_published');
    assert.equal(read(dir,day),line.repeat(3));
    assert.ok(!fs.existsSync(path.join(dir,pending)));
  });
test('10 stream at least 50 MiB in order with bounded chunks',async t => {
  const file=path.join(root(t),'large.jsonl'), pad='é'.repeat(2048), count=12800;
  const fd=fs.openSync(file,'wx');
  try {
    for (let i=0;i<count;i++) fs.writeFileSync(fd,JSON.stringify({i,pad})+'\n');
  } finally { fs.closeSync(fd); }
  const size=fs.statSync(file).size;
  assert.ok(size>=50*1024*1024);
  let chunks=0, rows=0, total=0;
  for await (const row of readDay(file,{onChunk(n){assert.ok(n<=65536); chunks++; total+=n;}})) {
    if (!rows) { assert.equal(chunks,1); assert.ok(total<size); }
    assert.equal(row.i,rows++);
    assert.equal(row.pad,pad);
  }
  assert.equal(rows,count);
  assert.equal(total,size);
  assert.ok(chunks>=800);
});
test('11a refuse symlink root',async t => {
  const dir=root(t), link=path.join(root(t),'link');
  fs.symlinkSync(dir,link,win?'junction':'dir');
  assert.deepEqual(await publishBatch(seal(link)),{state:'halted',code:'unsafe_path'});
  assert.deepEqual(fs.readdirSync(dir),[]);
});
test('11b refuse symlink day',async t => {
  const dir=root(t), target=path.join(root(t),'outside');
  fs.writeFileSync(target,line);
  fs.mkdirSync(path.dirname(path.join(dir,day)),{recursive:true});
  fs.symlinkSync(target,path.join(dir,day),'file');
  assert.deepEqual(await publishBatch(seal(dir)),{state:'halted',code:'unsafe_path'});
  assert.equal(fs.readFileSync(target,'utf8'),line);
});
test('11c refuse stream traversal before filesystem changes',async t => {
  const dir=root(t), b=seal(dir);
  b.stream='../outside';
  b.id=b.stream+'/1-2';
  b.bytes=Buffer.from(b.bytes.toString().replaceAll(stream,b.stream));
  b.sha256=createHash('sha256').update(b.bytes).digest('hex');
  await check(b,'halted');
  assert.deepEqual(fs.readdirSync(dir),[]);
});
test('12 America/Los_Angeles and Asia/Kolkata produce identical trees',t => {
  const a=root(t), b=root(t), events=[event,{...event,at:'2026-12-18T23:30:00'}];
  child(seal(a,events),'','America/Los_Angeles');
  child(seal(b,events),'','Asia/Kolkata');
  // The first index slot is a filesystem change stamp, not projected data.
  const view=dir=>{
    const tree=snapshot(dir);
    for (const p of Object.keys(tree)) if (p.endsWith('offsets.bin'))
      tree[p]=fs.readFileSync(path.join(dir,p)).subarray(8);
    return tree;
  };
  assert.deepEqual(view(a),view(b));
  assert.equal(read(a,day),line+line.replace(at,events[1].at));
});

const pending=`.mcp-pending-${stream}.json`;
const divergent={state:'halted',code:'receipt_divergent'};
const fault=(where,code,syscall)=>({point(name){
  if (name===where) throw Object.assign(Error(code),{code,syscall});
}});
test('R1 50 MiB existing day: bounded tail reads and only appended bytes written',async t=>{
  const dir=root(t), file=path.join(dir,day);
  put(dir,day,'');
  const block='x'.repeat(1024*1024-1)+'\n';
  for (let i=0;i<50;i++) fs.appendFileSync(file,block);
  const before=fs.statSync(file);
  let reads=0,writes=0;
  const r=await publishBatch(seal(dir),{point(op,p,n){
    if (path.relative(p,file)==='' && op==='read') reads+=n;
    if (path.relative(p,file)==='' && op==='write') writes+=n;
  }});
  assert.equal(r.state,'published');
  const after=fs.statSync(file);
  assert.equal(before.ino,after.ino);
  assert.equal(reads,4096);
  assert.equal(writes,Buffer.byteLength(line.repeat(2)));
  assert.equal(after.size-before.size,writes);
});
test('R2 live process owns root; contender retries; dead owner reclaimed',{timeout:90000},async t=>{
  const dir=root(t), b=seal(dir);
  const code=`
    import {publishBatch} from ${JSON.stringify(new URL('../journal-file.mjs',import.meta.url).href)};
    const b=JSON.parse(process.argv[1]);
    b.bytes=Buffer.from(b.bytes);
    const result=await publishBatch(b,{point(name){
      if(name==='locked') {
        process.stdout.write('held');
        return new Promise(resolve=>{process.stdin.once('data',resolve);setTimeout(resolve,60000).unref();});
      }
    }});
    process.exit(result.state==='published'?0:1);`;
  const proc=spawn(process.execPath,['--input-type=module','-e',code,JSON.stringify(b)]);
  const closed=once(proc,'close');
  try {
    const [msg]=await Promise.race([once(proc.stdout,'data'),closed.then(()=>{throw Error('owner exited');})]);
    assert.equal(String(msg),'held');
    assert.deepEqual(await publishBatch(seal(dir,[event])),{state:'retry',code:'root_locked'});
    assert.ok(!fs.existsSync(path.join(dir,day)));
  } finally { proc.kill('SIGKILL'); await closed; }
  await check(b);
  assert.equal(read(dir,day),line.repeat(2));
});
for (const state of ['uploaded','acked']) {
  test(`R3 ${state} verifies committed span without republishing`,async t=>{
    const dir=root(t), b=seal(dir);
    await check(b);
    await check({...b,state},'already_published');
    put(dir,day,'');
    assert.deepEqual(await publishBatch({...b,state}),divergent);
  });
  test(`R3 ${state} missing receipt never creates data`,async t=>{
    const dir=root(t);
    assert.deepEqual(await publishBatch({...seal(dir),state}),divergent);
    assert.deepEqual(fs.readdirSync(dir),[]);
  });
}
for (const [err,code,syscall] of [
  ['EROFS','read_only'],['ENOSPC','disk_full'],['EACCES','access_denied'],
  ['EPERM','access_denied','mkdir'],['ENOTSUP','fs_unsupported','link'],
  ['EPERM','fs_unsupported','link'],['EBUSY','file_io'],['EAGAIN','file_io'],
  ['EPERM',win?'file_io':'access_denied','rename']
]) test(`R4 ${err} ${syscall??'I/O'} -> ${code}`,async t=>{
  const dir=root(t), b=seal(dir);
  assert.deepEqual(await publishBatch(b,fault('intent-temp',err,syscall)),
    {state:['file_io','disk_full'].includes(code)?'retry':'halted',code});
  assert.deepEqual(fs.readdirSync(dir),[]);
});
test('R5 missing final LF gets exactly one separator',async t=>{
  const dir=root(t), b=seal(dir);
  put(dir,day,'{}');
  await check(b);
  await check(b,'already_published');
  assert.equal(read(dir,day),'{}\n'+line+line);
});
test('R6 Windows differently cased binding and path-only alias share one receipt',
  {skip:win?false:'Requires a case-insensitive Windows filesystem'},async t=>{
    const dir=root(t);
    const alias=path.join(path.dirname(dir),path.basename(dir).toUpperCase());
    assert.notEqual(alias,dir);
    const destination=bindFileRoot(alias);
    const batch=seal(alias);
    await check(batch);
    const saved=JSON.parse(JSON.stringify(destination));
    saved.path=dir;
    saved.realPath=saved.realPath.toUpperCase();
    assert.notEqual(saved.realPath,fs.realpathSync.native(dir));
    await check({...batch,destination:saved},'already_published');
    assert.equal(read(dir,day),line.repeat(2));
  });
test('R6 linked ancestor allowed; persisted binding rejects redirected ancestor',async t=>{
  const a=root(t), b=root(t), alias=path.join(root(t),'alias');
  for (const d of [a,b]) fs.mkdirSync(path.join(d,'root'));
  fs.symlinkSync(a,alias,win?'junction':'dir');
  const dir=path.join(alias,'root')+path.sep;
  const batch={...seal(dir),destination:JSON.parse(JSON.stringify(bindFileRoot(dir)))};
  await check(seal(dir));
  await check(batch,'already_published');
  assert.equal(read(path.join(a,'root'),day),line.repeat(2));
  fs.unlinkSync(alias);
  fs.symlinkSync(b,alias,win?'junction':'dir');
  assert.deepEqual(await publishBatch(batch),{state:'halted',code:'dest_mismatch'});
  assert.deepEqual(fs.readdirSync(path.join(b,'root')),[]);
});
test('R6 interior directory link returns unsafe_path',async t=>{
  const dir=root(t), out=root(t);
  fs.symlinkSync(out,path.join(dir,'github-mcp-audit'),win?'junction':'dir');
  assert.deepEqual(await publishBatch(seal(dir)),{state:'halted',code:'unsafe_path'});
  assert.deepEqual(fs.readdirSync(out),[]);
});
test('R7 frontier advances, no historical listing or retained intent; old offset verifies',async t=>{
  const dir=root(t), first=seal(dir);
  await check(first);
  let scans=0;
  const opts={point(n){if(n==='rescan') scans++;}};
  for (let i=3;i<=10;i++) {
    const b=seal(dir,[event],'audit',i);
    assert.equal((await publishBatch(b,opts)).state,'published');
    assert.deepEqual(JSON.parse(read(dir,marker.replace('1-2.json','frontier.json'))),
      {through:i,sha:b.sha256,count:i-1});
    assert.ok(!fs.existsSync(path.join(dir,pending)));
  }
  assert.equal((await publishBatch(first,opts)).state,'already_published');
  assert.equal(scans,0);
  assert.equal(read(dir,day),line.repeat(10));
});
test('T2 crash between midnight targets completes only the second day',async t=>{
  const dir=root(t), next={...event,at:'2026-12-19T00:00:00.000Z'}, b=seal(dir,[event,next]);
  const tomorrow=day.replace('18.jsonl','19.jsonl');
  child(b,'after-target');
  assert.equal(read(dir,day),line);
  assert.ok(!fs.existsSync(path.join(dir,tomorrow)));
  await check(b);
  assert.equal(read(dir,day),line);
  assert.equal(read(dir,tomorrow),line.replace(at,next.at));
});
for (const what of ['digest','pre-tail','append sha']) {
  test(`T3 intent without receipt: ${what} divergence preserves evidence`,async t=>{
    const dir=root(t), b=seal(dir);
    put(dir,day,line);
    const r=await publishBatch(b,fault('mid-append','EBUSY'));
    assert.equal(r.state,'retry');
    assert.ok(!fs.existsSync(path.join(dir,marker)));
    const saved=JSON.parse(read(dir,pending));
    if (what==='digest') saved.receipt.sha256='0'.repeat(64);
    if (what==='append sha') saved.bases[0].appendSha='0'.repeat(64);
    if (what==='pre-tail') put(dir,day,read(dir,day).replace('allow','block'));
    put(dir,pending,JSON.stringify(saved)+'\n');
    const before=snapshot(dir);
    assert.deepEqual(await publishBatch(b),divergent);
    assert.deepEqual(snapshot(dir),before);
  });
}
for (const phase of ['day-temp','mid-append']) test(`T4 EBUSY at ${phase} then clean retry`,async t=>{
  const dir=root(t), b=seal(dir);
  if (phase==='mid-append') put(dir,day,line);
  assert.deepEqual(await publishBatch(b,fault(phase,'EBUSY')),{state:'retry',code:'file_io'});
  assert.ok(!fs.existsSync(path.join(dir,marker)));
  if (phase==='day-temp') assert.ok(!fs.existsSync(path.join(dir,day)));
  else assert.ok(fs.statSync(path.join(dir,day)).size>Buffer.byteLength(line));
  put(dir,'.mcp-stale.tmp','poison');
  await check(b);
  await check(b,'already_published');
  assert.equal(read(dir,day),line.repeat(phase==='day-temp'?2:3));
});
test('R7 corrupted frontier cannot restart a completed stream',async t=>{
  const dir=root(t), b=seal(dir);
  await check(b);
  put(dir,marker.replace('1-2.json','frontier.json'),'null');
  assert.deepEqual(await publishBatch(b),divergent);
  assert.equal(read(dir,day),line.repeat(2));
});
test('T3 malformed intent cannot treat a torn span as a new prefix',async t=>{
  const dir=root(t), b=seal(dir);
  put(dir,day,line);
  assert.equal((await publishBatch(b,fault('mid-append','EBUSY'))).state,'retry');
  put(dir,pending,'null');
  const before=snapshot(dir);
  assert.deepEqual(await publishBatch(b),divergent);
  assert.deepEqual(snapshot(dir),before);
});

const claims=dir=>fs.readdirSync(dir).filter(p=>p.startsWith('.mcp-lock-'));
const busy={state:'retry',code:'root_locked'};
test('D1 concurrent publishes in one process serialize, then release',async t=>{
  const dir=root(t), b=seal(dir);
  let release,entered;
  const gate=new Promise(r=>{ release=r; });
  const ready=new Promise(r=>{ entered=r; });
  const first=publishBatch(b,{point(name){ if (name==='locked') { entered(); return gate; } }});
  try {
    await Promise.race([ready,first.then(r=>assert.fail(JSON.stringify(r)))]);
    assert.deepEqual(await publishBatch(b),busy);
    assert.equal(claims(dir).length,1);
  } finally { release(); }
  assert.equal((await first).state,'published');
  await check(b,'already_published');
  assert.deepEqual(claims(dir),[]);
});
test('D1 failed self-unlink reuses exact claim and removes it on retry',async t=>{
  const dir=root(t), b=seal(dir);
  assert.equal((await publishBatch(b,fault('before-unlock','EBUSY'))).state,'retry');
  const saved=claims(dir);
  assert.equal(saved.length,1);
  let seen;
  const r=await publishBatch(b,{point(name){if(name==='locked') seen=claims(dir);}});
  assert.deepEqual(seen,saved);
  assert.equal(r.state,'already_published');
  assert.deepEqual(claims(dir),[]);
  assert.equal(read(dir,day),line.repeat(2));
});
test('D1 live unrelated pid with different OS start identity is stale',async t=>{
  const dir=root(t), b=seal(dir);
  const proc=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);
  const closed=once(proc,'close');
  try {
    await once(proc,'spawn');
    const wrong=win?'win1':process.platform==='linux'?'linux0':'ps'+'0'.repeat(64);
    if (!await claimScope()) return t.skip('OS boot scope unavailable');
    put(dir,await scopedClaimName('.mcp-lock-',proc.pid,wrong,'abc',{}),'');
    await check(b);
    assert.equal(proc.exitCode,null);
    assert.deepEqual(claims(dir),[]);
  } finally { proc.kill(); await closed; }
});
for (const label of ['unknown','malformed']) test(`D1 ${label} identity respects heartbeat then expires`,async t=>{
  const dir=root(t), b=seal(dir);
  const name=label==='unknown'?`.mcp-lock-${process.pid}-unknown-abc`:'.mcp-lock-bad';
  put(dir,name,'');
  assert.deepEqual(await publishBatch(b),busy);
  const then=new Date(Date.now()-125000);
  fs.utimesSync(path.join(dir,name),then,then);
  await check(b);
  assert.deepEqual(claims(dir),[]);
});

function rotated(b) {
  const id='b'.repeat(32);
  const bytes=Buffer.from(b.bytes.toString().replaceAll(stream,id));
  return {...b,stream:id,id:b.id.replace(stream,id),bytes,sha256:createHash('sha256').update(bytes).digest('hex')};
}
test('D2 divergent audit intent cannot block a different tail stream',async t=>{
  const dir=root(t), a=seal(dir), b=rotated(seal(dir,undefined,'tail'));
  put(dir,day,line);
  await publishBatch(a,fault('mid-append','EBUSY'));
  put(dir,day,'x');
  assert.deepEqual(await publishBatch(a),divergent);
  const saved=read(dir,pending);
  await check(b);
  await check(b,'already_published');
  assert.equal(read(dir,pending),saved);
  assert.deepEqual(await publishBatch(a),divergent);
});
for (const cut of ['intent-link','mid-append','before-receipt']) {
  test(`D2 same day stream rotation after ${cut} preserves both published ranges`,async t=>{
    const dir=root(t), a=seal(dir), b=rotated(seal(dir,[{...event,tool:'other'}]));
    put(dir,day,line);
    assert.equal((await publishBatch(a,fault(cut,'EBUSY'))).state,'retry');
    await check(b);
    await check(a);
    await check(b,'already_published');
    await check(a,'already_published');
    const other=line.replace('list_é','other');
    assert.equal(read(dir,day),cut==='before-receipt'?line.repeat(3)+other:line+other+line.repeat(2));
  });
}
for (const [label,damage] of [
  ['zero-filled',Buffer.alloc(Buffer.byteLength(line.repeat(2)))],
  ['garbage',Buffer.from([255,0,254,1])],
  ['overlong',Buffer.alloc(5000,42)]
]) test(`D3 ${label} uncommitted suffix is replaced after pre-tail check`,async t=>{
  const dir=root(t), b=seal(dir);
  put(dir,day,line);
  child(b,'mid-append');
  put(dir,day,Buffer.concat([Buffer.from(line),damage]));
  await check(b);
  await check(b,'already_published');
  assert.equal(read(dir,day),line.repeat(3));
});
test('D3 changed byte at start of 4096-byte pre-tail halts without truncation',async t=>{
  const dir=root(t), b=seal(dir);
  const prefix=Buffer.alloc(4097,97);
  put(dir,day,prefix);
  await publishBatch(b,fault('mid-append','EBUSY'));
  prefix[1]=98;
  put(dir,day,Buffer.concat([prefix,Buffer.alloc(30)]));
  const before=snapshot(dir);
  assert.deepEqual(await publishBatch(b),divergent);
  assert.deepEqual(snapshot(dir),before);
});
test('D4 ENOSPC after partial write retries without resume and without duplicates',async t=>{
  const dir=root(t), b=seal(dir);
  put(dir,day,line);
  assert.deepEqual(await publishBatch(b,fault('mid-append','ENOSPC')),{state:'retry',code:'disk_full'});
  await check(b);
  assert.equal(read(dir,day),line.repeat(3));
});
test('POSIX chmod 0500 receipt parent after data sync halts then recovers',
  {skip:win||process.getuid?.()===0?'Requires non-root POSIX permissions':false},async t=>{
    const dir=root(t), b=seal(dir), parent=path.join(dir,'.mcp-receipts');
    fs.mkdirSync(parent);
    const result=await publishBatch(b,{point(n){if(n==='after-target') fs.chmodSync(parent,0o500);}});
    try {
      assert.deepEqual(result,{state:'halted',code:'access_denied'});
      assert.equal(read(dir,day),line.repeat(2));
    } finally { fs.chmodSync(parent,0o700); }
    await check(b);
    assert.equal(read(dir,day),line.repeat(2));
  });
test('file in place of receipt directory after data sync halts then recovers',async t=>{
  const dir=root(t), b=seal(dir);
  const result=await publishBatch(b,{point(n){if(n==='after-target') put(dir,'.mcp-receipts','not a directory');}});
  assert.deepEqual(result,{state:'halted',code:'unsafe_path'});
  assert.equal(read(dir,day),line.repeat(2));
  fs.unlinkSync(path.join(dir,'.mcp-receipts'));
  await check(b);
  assert.equal(read(dir,day),line.repeat(2));
});
for (const mode of ['truncated','damaged','missing']) test(`offsets.bin ${mode}: halt without guessing`,async t=>{
  const dir=root(t), b=seal(dir);
  await check(b);
  const file=path.join(dir,path.dirname(marker),'offsets.bin');
  const data=fs.readFileSync(file);
  if (mode==='truncated') fs.truncateSync(file,data.length-1);
  if (mode==='damaged') { data[16]^=1; fs.writeFileSync(file,data); }
  if (mode==='missing') fs.unlinkSync(file);
  const before=snapshot(dir);
  assert.deepEqual(await publishBatch(b),divergent);
  assert.deepEqual(snapshot(dir),before);
});
test('Windows native 8.3 short-name binding and long spelling share a receipt',
  {skip:win?false:'Requires Windows Scripting.FileSystemObject'},async t=>{
    const dir=path.join(root(t),'Journal hardening long folder name');
    fs.mkdirSync(dir);
    const args=['-NoLogo','-NoProfile','-NonInteractive','-Command',
      "$ErrorActionPreference='Stop'; $p=$env:ROW9_ROOT; (New-Object -ComObject Scripting.FileSystemObject).GetFolder($p).ShortPath"];
    const opts={encoding:'utf8',env:{...process.env,ROW9_ROOT:dir},timeout:60000};
    let ps=spawnSync('pwsh.exe',args,opts);
    if (ps.error?.code==='ENOENT') ps=spawnSync('powershell.exe',args,opts);
    assert.ifError(ps.error);
    assert.equal(ps.status,0,ps.stderr);
    const short=ps.stdout.trim();
    assert.ok(short);
    if (path.basename(short).length>12 || path.basename(short).includes(' '))
      return t.skip('8.3 short names disabled on this volume');
    assert.notEqual(short.toLowerCase(),dir.toLowerCase());
    const b={...seal(short),destination:bindFileRoot(short)};
    await check(b);
    await check({...b,destination:{...b.destination,path:dir}},'already_published');
    assert.equal(read(dir,day),line.repeat(2));
  });
