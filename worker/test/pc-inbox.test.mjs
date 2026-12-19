import test from 'node:test';
import assert from 'node:assert/strict';
import { PcAuditInboxStore, inboxLimits } from '../src/pc-audit-inbox.js';
const { DatabaseSync } = await import('node:sqlite').catch(err => {
  if (err.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw err;
  return {};
});
const check = (name, fn) => test('pc-inbox: '+name,{skip:DatabaseSync ? false : 'requires node:sqlite'},fn);
const at = '2026-12-19T23:59:00.000Z';
function event(i, bytes) {
  const body = {at,conn:'a'.repeat(16),tool:'get_commit',decision:'deny',code:'denied',path:'é'};
  if (bytes) body.path += 'x'.repeat(bytes-Buffer.byteLength(JSON.stringify(body)));
  return {id:i.toString(16).padStart(32,'0'),at,body};
}
const ack = (stream,first,last) => ({stream,through:last,receipt:{first,last,sha256:'b'.repeat(64)}});
function fixture(t, limits) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const state = {now:Date.parse(at),writes:0,reads:0};
  const storage = {
    sql:{exec(q,...args) {
      const stmt = db.prepare(q);
      if (q.startsWith('SELECT')) {
        const rows = stmt.all(...args);
        // Node lacks workerd's rowsRead. Charge scans by input, not output.
        const scan = /FROM records/i.test(q) && !/WHERE |ORDER BY seq (DESC )?LIMIT 1$/i.test(q);
        const rowsRead = scan ? db.prepare('SELECT COUNT(*) n FROM records').get().n : rows.length;
        state.reads += rowsRead;
        return {rowsRead,toArray:()=>rows};
      }
      const {changes} = stmt.run(...args);
      // Include a conservative extra index write per inserted/deleted record.
      state.writes += changes * (/INTO records|DELETE FROM records/.test(q) ? 2 : 1);
      return {toArray:()=>[]};
    }},
    transactionSync(fn) {
      db.exec('BEGIN');
      try {
        const answer = fn();
        state.beforeCommit?.();
        db.exec('COMMIT');
        return answer;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    }
  };
  const open = () => new PcAuditInboxStore(storage,limits,()=>state.now);
  const box = open();
  state.writes = 0;
  return {box,open,state,db};
}
check('commit precedes answer; restart retry and reads cost zero writes', t=>{
  const {box,state,open} = fixture(t);
  const order = [];
  state.beforeCommit = ()=>order.push('commit');
  const r = box.submit(event(1)); order.push('answer');
  assert.deepEqual(order,['commit','answer']);
  assert.equal(state.writes,3);
  const next = open();
  assert.deepEqual(next.submit(event(1)),{...r,duplicate:true});
  assert.deepEqual(next.peek().records,[{seq:1,...event(1)}]);
  assert.equal(next.status().day_admitted,1);
  assert.equal(state.writes,3);
});
check('receipt replay, stream and range fencing, no sequence reuse', t=>{
  const {box,state,open} = fixture(t);
  const {stream} = box.submit(event(1)); box.submit(event(2));
  const first = ack(stream,1,1);
  for (const bad of [ack('wrong',1,1),ack(stream,1,3),ack(stream,2,2),ack(stream,1,0),
    {...first,through:1.5},{...first,receipt:{...first.receipt,args:'x'}}])
    assert.equal(box.release(bad).ok,false);
  assert.equal(state.writes,6);
  assert.equal(box.release(first).released,1);
  assert.equal(open().release(first).released,0);
  assert.equal(state.writes,9);
  assert.equal(box.release(ack(stream,2,2)).released,1);
  assert.equal(box.release(first).ok,false);
  assert.equal(box.status().bytes,0);
  assert.equal(open().submit(event(3)).seq,3);
});
check('peek limits count and encoded array bytes with continuous paging', t=>{
  for (const bytes of [180,2048]) {
    const {box,state} = fixture(t);
    for(let i=1;i<=150;i++) assert.equal(box.submit(event(i,bytes)).seq,i);
    const page = box.peek({limit:999});
    assert.ok(page.more);
    assert.ok(Buffer.byteLength(JSON.stringify(page.records))<=262144);
    if (bytes===180) assert.equal(page.records.length,128);
    else assert.ok(page.records.length<128);
    const rest = box.peek({after:page.records.at(-1).seq});
    assert.equal(rest.more,false);
    assert.deepEqual([...page.records,...rest.records].map(r=>r.seq),Array.from({length:150},(_,i)=>i+1));
    assert.equal(box.peek({limit:1}).records.length,1);
    assert.equal(box.peek({limit:0}).code,'bad_range');
    assert.equal(state.writes,450);
  }
});
check('settings reject invalid bounds; 1000 records survive day rollover and overflow', t=>{
  const defaults = inboxLimits();
  assert.deepEqual(defaults,{records:1000,bytes:2097152,daily:1000});
  for (const [k,v] of Object.entries(defaults))
    for (const bad of [0,1.5,'1',v+1]) assert.throws(()=>inboxLimits({[k]:bad}));
  assert.throws(()=>inboxLimits({bytes:4095}));
  const {box,state} = fixture(t);
  for(let i=1;i<=1000;i++) assert.equal(box.submit(event(i)).seq,i);
  assert.equal(box.submit(event(1001)).code,'day_limit');
  state.now+=60000;
  assert.equal(box.submit(event(1001)).code,'inbox_full');
  assert.equal(box.status().rows,1000);
  assert.equal(box.peek().records[0].seq,1);
});
check('byte ceiling includes gap and never evicts', t=>{
  const {box} = fixture(t,{bytes:4096});
  const {stream} = box.submit(event(1,2048)); box.submit(event(2,2048));
  assert.equal(box.status().bytes,4096);
  assert.equal(box.submit(event(3)).code,'inbox_full');
  box.release(ack(stream,1,1));
  assert.equal(box.submit(event(3,2048)).code,'inbox_full');
  assert.equal(box.submit(event(3)).seq,4);
  assert.equal(box.peek().records[0].seq,2);
  assert.ok(box.status().bytes<=4096);
});
check('gap checkpoint per minute, lower bound on restart, reserved slot', t=>{
  const {box,state,open} = fixture(t,{records:1});
  const {stream} = box.submit(event(1));
  for(let i=2;i<=10;i++) assert.equal(box.submit(event(i)).code,'inbox_full');
  assert.equal(state.writes,4);
  assert.equal(box.status().gap_count,9);
  assert.ok(box.submit(event(1)).duplicate);
  state.now+=60000;
  box.submit(event(11));box.submit(event(12));
  assert.equal(state.writes,5);
  const next=open();
  assert.equal(next.status().gap_count,10);
  next.release(ack(stream,1,1));
  assert.equal(next.submit(event(13)).seq,3);
  const [gap,real]=next.peek().records;
  assert.deepEqual(gap.body,{decision:'gap',code:'inbox_full',count:10,first_at:at,last_at:at,at_least:true});
  assert.equal(real.id,event(13).id);
  assert.equal(next.status().gap_count,0);
  assert.equal(next.status().day_admitted,1);
});
check('UTC admissions use store clock, not event time; release does not reset quota',t=>{
  const {box,state}=fixture(t,{daily:1});
  const {stream}=box.submit(event(1));box.release(ack(stream,1,1));
  assert.equal(box.submit(event(2)).code,'day_limit');
  state.now+=59999;assert.equal(box.status().day_admitted,1);
  state.now++;assert.equal(box.status().day_admitted,0);
  assert.equal(box.submit(event(2)).seq,3);
  assert.equal(box.peek().records[0].body.code,'day_limit');
});
check('UTF-8 body boundary, strict projection, token-like values never reach SQL or status',t=>{
  const {box,db}=fixture(t);
  const secret='ghp_'+'fixture'.repeat(6);
  for(const field of [{args:{token:secret}},{headers:{}},{token:secret},{repo:{value:secret}},
    {path:'dir/'+secret},{branch:'Bearer fake'},{code:'PC_OFFLINE'},{decision:'gap'}]) {
    const e=event(1); Object.assign(e.body,field);
    assert.equal(box.submit(e).code,'bad_record');
  }
  assert.equal(box.submit(event(1,2049)).code,'too_large');
  assert.equal(box.submit(event(1,2048)).seq,2);
  assert.equal(Buffer.byteLength(JSON.stringify(box.peek().records[1].body)),2048);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM records').all()).includes(secret));
  assert.doesNotMatch(JSON.stringify(box.status()),/get_commit|"id"|"body"/);
});
check('wake reads at most five rows with 1,000 waiting and does not write',t=>{
  const {box,open,state}=fixture(t);
  for(let i=1;i<=1000;i++) assert.equal(box.submit(event(i)).seq,i);
  const before=state.writes;
  state.reads=0;
  const next=open();
  assert.ok(state.reads>0 && state.reads<=5);
  assert.equal(next.status().rows,1000);
  assert.equal(state.writes,before);
});
check('unrecordable gap survives restart, counts oversized input and stores no rejected values',t=>{
  const {box,open,state,db}=fixture(t);
  assert.equal(box.submit({...event(1),args:'private-fixture'}).code,'bad_record');
  assert.equal(state.writes,1);
  const next=open();
  assert.equal(next.submit(event(2,2049)).code,'too_large');
  assert.equal(state.writes,1);
  assert.equal(next.submit(event(3)).seq,2);
  assert.deepEqual(next.peek().records[0].body,{decision:'gap',code:'unrecordable',
    count:2,first_at:at,last_at:at,at_least:true});
  assert.equal(next.status().day_admitted,1);
  for (const table of ['meta','records'])
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM '+table).all()).includes('private-fixture'));
});
check('null arguments and changed replay proof refuse; released IDs are not retained',t=>{
  const {box,state}=fixture(t);
  const {stream}=box.submit(event(1));
  assert.equal(box.peek(null).code,'bad_range');
  assert.equal(box.release(null).code,'bad_receipt');
  assert.equal(state.writes,3);
  const a=ack(stream,1,1);
  assert.equal(box.release(a).released,1);
  a.receipt.sha256='c'.repeat(64);
  assert.equal(box.release(a).code,'bad_receipt');
  assert.equal(state.writes,6);
  assert.deepEqual(box.submit(event(1)),{ok:true,stream,seq:2,duplicate:false});
});
check('failed commit rolls back both gap and record, and failed release deletes nothing',t=>{
  const {box,state}=fixture(t,{daily:1});
  const {stream}=box.submit(event(1));box.submit(event(2));box.submit(event(3));
  state.now+=60000;
  const before=box.status();
  state.beforeCommit=()=>{throw Error('offline');};
  assert.equal(box.submit(event(4)).code,'unavailable');
  assert.equal(box.release(ack(stream,1,1)).code,'unavailable');
  assert.deepEqual(box.status(),before);
  assert.equal(box.peek().records.length,1);
  state.beforeCommit=null;
  assert.equal(box.submit(event(4)).seq,3);
  assert.equal(box.peek().records[1].body.count,2);
});
check('missing or unknown metadata fails closed without deleting records',t=>{
  for(const sql of ['DELETE FROM meta','UPDATE meta SET schema=2','UPDATE meta SET rows=0']) {
    const {box,db,open}=fixture(t);
    const {stream}=box.submit(event(1));db.exec(sql);
    const b=open();
    for(const result of [b.status(),b.peek(),b.submit(event(2)),b.release(ack(stream,1,1))])
      assert.equal(result.code,'unavailable');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n,1);
  }
});
