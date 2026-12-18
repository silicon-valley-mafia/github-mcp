import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {publishBatch,readDay} from '../journal-file.mjs';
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
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'row9-')));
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
}
function child(batch,stop='',tz='UTC') {
  const code = `
    import {publishBatch} from ${JSON.stringify(new URL('../journal-file.mjs',import.meta.url).href)};
    const b = JSON.parse(process.argv[1]);
    b.bytes = Buffer.from(b.bytes);
    const result = await publishBatch(b,{point(name,p){
      if (name===process.argv[2] && (name==='before-receipt'||p.endsWith('.jsonl'))) process.exit(77);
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
  assert.deepEqual(fs.readdirSync(path.dirname(path.join(dir,marker))),['1-2.json']);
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
for (const stop of ['temp','rename','mid-append','before-receipt']) {
  test(`04 forced child exit at ${stop}: ignore poisoned scratch and publish once`,async t => {
    const dir=root(t), b=seal(dir);
    put(dir,day,line);
    child(b,stop);
    const temps=fs.readdirSync(dir,{recursive:true}).filter(p=>p.endsWith('.tmp'));
    if (['temp','mid-append'].includes(stop)) assert.ok(temps.length);
    for (const p of temps) put(dir,p,'poison');
    await check(b);
    await check(b,'already_published');
    assert.equal(read(dir,day),line.repeat(3));
  });
}
test('05 killed append leaves old view intact; matching torn day suffix repaired',async t => {
  const dir=root(t), b=seal(dir);
  put(dir,day,line);
  child(b,'mid-append');
  assert.equal(read(dir,day),line);
  const temp=fs.readdirSync(dir,{recursive:true}).find(p=>p.endsWith('.tmp'));
  const torn=fs.readFileSync(path.join(dir,temp)).subarray(0,-5);
  put(dir,day,torn);
  await check(b);
  assert.equal(read(dir,day),line.repeat(3));
});
for (const [name,change] of Object.entries({
  'different digest':dir=>put(dir,marker,JSON.stringify({...JSON.parse(read(dir,marker)),sha256:'0'.repeat(64)})),
  'overlap':dir=>put(dir,marker.replace('1-2','2-3'),read(dir,marker)),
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
  child(b,'link');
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
  await check(seal(link),'halted');
  assert.deepEqual(fs.readdirSync(dir),[]);
});
test('11b refuse symlink day',async t => {
  const dir=root(t), target=path.join(root(t),'outside');
  fs.writeFileSync(target,line);
  fs.mkdirSync(path.dirname(path.join(dir,day)),{recursive:true});
  fs.symlinkSync(target,path.join(dir,day),'file');
  await check(seal(dir),'halted');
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
  assert.deepEqual(snapshot(a),snapshot(b));
  assert.equal(read(a,day),line+line.replace(at,events[1].at));
});
