import test from 'node:test';
import assert from 'node:assert/strict';
import { publisher,bookOptions } from './book-fixture.mjs';
import { writerScope,replayPolicy } from '../src/policy-writer.js';
import { loadForWrite,policyTxn } from '../src/profiles.js';
const doc=n=>JSON.stringify({connections:{},seeded:'yes',n});
async function fixture(t) {
  const writes=[];
  const kv={value:doc(0), async get(){return this.value;},async put(k,text){assert.equal(k,'profiles');writes.push(text);this.value=text;}};
  const p=publisher(t,kv),seed=await p.book.seed(kv.value);
  return {...p,kv,writes,seed,activate:async()=>assert.equal((await p.book.setMode('book',seed.digest)).ok,true)};
}
test('4.5a fresh mode, durable follow, three-way flip guard and rollback',bookOptions,async t=>{
  const {book,reopen,kv,seed,writes}=await fixture(t);
  assert.equal(await book.mode(),'kv');
  assert.equal((await book.setMode('follow',seed.digest)).ok,true);
  assert.equal(await reopen().mode(),'follow');
  assert.equal((await book.setMode('book','wrong')).ok,false);
  kv.value+=' ';assert.equal((await book.setMode('book',seed.digest)).ok,false);
  kv.value=doc(0);assert.equal((await book.setMode('book',seed.digest)).ok,true);
  assert.equal(await reopen().mode(),'book');
  assert.equal((await book.observe(seed.digest,doc(4),'connection')).followed,false);
  assert.equal((await book.seed(doc(4))).changed,false);
  assert.equal((await book.setMode('kv',seed.digest)).ok,true);assert.deepEqual(writes,[]);
});
test('4.5a failed put survives restart, blocks rollback and cron retries only outstanding text',bookOptions,async t=>{
  const {book,reopen,kv,seed,activate,writes}=await fixture(t);await activate();
  const put=kv.put;kv.put=async()=>{throw Error('offline');};
  const r=await book.commit(seed.digest,doc(1),'connection');
  assert.ok(r.committed&&r.publish_pending);assert.equal(kv.value,doc(0));
  const next=reopen();assert.equal((await next.setMode('kv',r.digest)).code,'publish_pending');
  kv.put=put;await next.seed(doc(0),true);await next.retry();
  assert.deepEqual(writes,[doc(1)]);assert.equal((await next.status()).publish_pending,false);
  assert.equal((await next.setMode('kv',r.digest)).ok,true);
});
test('4.5a commit and outbox roll back together on metadata failure',bookOptions,async t=>{
  const {book,db,activate,seed,writes}=await fixture(t);await activate();
  db.exec("CREATE TRIGGER fail_writer BEFORE INSERT ON policy_writer BEGIN SELECT RAISE(ABORT,'fixture'); END");
  await assert.rejects(book.commit(seed.digest,doc(1),'app'),/fixture/);
  assert.equal((await book.read()).digest,seed.digest);assert.deepEqual(writes,[]);
});
test('4.5a delayed put serializes the next write, stale retry cannot publish older text',bookOptions,async t=>{
  const {book,kv,seed,activate,writes}=await fixture(t);await activate();
  const put=kv.put.bind(kv);let release,entered;
  const hold=new Promise(r=>release=r),first=new Promise(r=>entered=r);
  kv.put=async(k,text)=>{entered();await hold;await put(k,text);};
  const a=book.commit(seed.digest,doc(1),'guard');await first;
  const b=book.commit(seed.digest,doc(2),'app');assert.deepEqual(writes,[]);release();
  const winner=await a;assert.equal((await b).code,'base_changed');
  await book.commit(winner.digest,doc(2),'app');await book.retry();assert.deepEqual(writes,[doc(1),doc(2)]);
});
test('4.5a unknown KV fences; a verified Stop supersedes pending publication',bookOptions,async t=>{
  const {book,kv,seed,activate,writes}=await fixture(t);await activate();
  kv.value=doc(9);assert.equal((await book.commit(seed.digest,doc(1),'app')).code,'fenced');
  assert.equal((await book.writerRead()).fenced,true);assert.deepEqual(writes,[]);
  kv.value=doc(0);assert.equal((await book.setMode('book',seed.digest)).ok,true);
  const put=kv.put;kv.put=async()=>{throw Error('offline');};
  await book.commit(seed.digest,doc(1),'guard');kv.put=put;
  const at=new Date().toISOString();kv.value=JSON.stringify({connections:{},paused:{at,ids:[]},policy_stop:at});
  const stopped=await book.writerRead();assert.equal(stopped.text,kv.value);
  assert.equal(stopped.publish_pending,false);await book.retry();assert.deepEqual(writes,[stopped.text]);
  assert.equal(JSON.parse(stopped.text).n,1); // retained unpublished head
});
test('4.5a 32 most recent publications tolerate KV lag; the 33rd triggers the fence',bookOptions,async t=>{
  const {book,kv,activate,seed}=await fixture(t);await activate();
  let base=seed.digest;
  for(let n=1;n<=33;n++) {
    const r=await book.commit(base,doc(n),'guard');assert.ok(r.published);base=r.digest;
  }
  kv.value=doc(2);assert.equal((await book.writerRead()).fenced,false);
  kv.value=doc(1);assert.equal((await book.writerRead()).fenced,true);
});
test('4.5a a superseded pending version is never delivered after its successor',bookOptions,async t=>{
  const {book,reopen,kv,seed,activate,writes}=await fixture(t);await activate();
  const put=kv.put;kv.put=async()=>{throw Error('offline');};
  const a=await book.commit(seed.digest,doc(1),'connection');
  const b=await book.commit(a.digest,doc(2),'connection');assert.ok(b.publish_pending);
  kv.put=put;await reopen().retry();await reopen().retry();assert.deepEqual(writes,[doc(2)]);
});
test('B1 older published KV is visible and repaired on cron, not a status read',bookOptions,async t=>{
  const {book,activate,seed,kv,writes}=await fixture(t);await activate();
  await book.commit(seed.digest,doc(1),'connection');kv.value=doc(0);
  assert.equal((await book.status()).behind,true);assert.equal((await book.digests([])).behind,true);
  assert.equal(writes.length,1);await book.seed(kv.value,true);
  assert.equal(kv.value,doc(1));assert.equal((await book.status()).behind,false);
  kv.value=doc(8);await book.seed(kv.value,true);assert.equal((await book.status()).fenced,true);
  assert.equal(writes.length,2);
});
test('B3 Stop overlays unpublished narrowing; Resume cannot restore broader KV permissions',bookOptions,async t=>{
  const {book,kv,activate,seed}=await fixture(t);await activate();
  const id='a'.repeat(16),off='b'.repeat(16),at=new Date().toISOString();
  const narrow={connections:{[id]:{tier:'read-only',repos:['x/y'],enabled:true},[off]:{tier:'full',enabled:false}}};
  const put=kv.put;kv.put=async()=>{throw Error('offline');};
  assert.equal((await book.commit(seed.digest,JSON.stringify(narrow),'connection')).publish_pending,true);
  kv.put=put;kv.value=JSON.stringify({connections:{[id]:{tier:'full',enabled:false},[off]:{tier:'full',enabled:false}},paused:{at,ids:[id,off]},policy_stop:at});
  const env=writerScope({STATE:kv},()=>book),d=await loadForWrite(env);
  assert.deepEqual(d.paused.ids,[id]);assert.equal(d.connections[id].enabled,false);
  for(const key of d.paused.ids)d.connections[key].enabled=true;
  delete d.paused;await policyTxn(env,'resume',d);
  const resumed=JSON.parse(kv.value);
  assert.equal(new Date(resumed.updated_at).toISOString(),resumed.updated_at);
  assert.deepEqual(resumed,{...narrow,updated_at:resumed.updated_at});
  assert.equal((await book.read()).text,kv.value);
});
test('4.5b classic write in flight prevents flip; stale epoch cannot start another write',bookOptions,async t=>{
  const {book,seed,activate}=await fixture(t);const {epoch}=await book.writerRead();
  const token=await book.beginClassic(epoch);assert.ok(token);
  assert.equal((await book.setMode('book',seed.digest)).code,'writer_busy');
  await book.endClassic(token,seed.digest);await activate();assert.equal(await book.beginClassic(epoch),null);
  await book.setMode('kv',seed.digest);assert.equal(await book.beginClassic(epoch),null);
});
test('4.5a overlap replays the loser from a fresh document, one effect per winner',bookOptions,async t=>{
  const {book,kv,activate,writes}=await fixture(t);await activate();
  const env=writerScope({STATE:kv},()=>book);let reads=0, effects=0,release;
  const ready=new Promise(r=>release=r);
  const save=id=>replayPolicy(env,async()=>{
    const data=await loadForWrite(env);if(++reads===2)release();await ready;
    data.connections[id]={tier:'read-only'};await policyTxn(env,'connection',data);effects++;
  });
  await Promise.all([save('a'.repeat(16)),save('b'.repeat(16))]);
  assert.equal(reads,3);assert.equal(effects,2);assert.equal(writes.length,2);
  assert.deepEqual(Object.keys(JSON.parse(kv.value).connections).sort(),['a'.repeat(16),'b'.repeat(16)]);
});
