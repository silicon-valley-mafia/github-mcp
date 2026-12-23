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
test('6h: expired classic Stop request cannot allocate a marker; late replies release theirs',bookOptions,async t=>{
  const {book}=await fixture(t);
  assert.equal(await book.beginClassic(0,Date.now()-1),null);
  assert.equal((await book.status()).outstanding_markers,0);
  t.mock.timers.enable({apis:['setTimeout']});
  let reply,entered,stored=false;
  const started=new Promise(resolve=>entered=resolve);
  const late=new Promise(resolve=>reply=resolve);
  const token=await book.beginClassic(0);
  const env=writerScope({STATE:{get:async()=>JSON.parse(doc(0)),put:async()=>{stored=true}}},()=>({
    writerRead:()=>({mode:'kv',epoch:0}),
    beginClassic:()=>{entered();return late},
    endClassic:t=>book.endClassic(t)
  }));
  const data=await loadForWrite(env,true);
  data.paused={at:new Date().toISOString(),ids:[]};
  const saving=policyTxn(env,'stop',data);
  await started;t.mock.timers.tick(5000);
  await saving;assert.equal(stored,true);
  reply(token);await new Promise(r=>setImmediate(r));
  assert.equal((await book.status()).outstanding_markers,0);
});

test('6h: a failed Stop mark leaves only the preparation lease, not a permanent fence',bookOptions,async t=>{
  const {book,activate,seed,kv,reopen}=await fixture(t);await activate();
  let now=Date.now(),release,entered;
  t.mock.method(Date,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const started=new Promise(r=>entered=r),put=kv.put.bind(kv);
  kv.put=(k,v)=>{entered();return new Promise(r=>release=()=>r(put(k,v)))};
  const saving=book.commit(seed.digest,doc(1),'app');
  await started;t.mock.timers.tick(10000);
  const saved=await saving;
  assert.equal(await book.markStop(new Date(now).toISOString()),false);
  kv.put=put;release();await new Promise(r=>setImmediate(r));
  now+=60001;
  assert.equal((await reopen().commit(saved.digest,doc(2),'app')).published,true);
});

test('6h: expired unconfirmed stamp unblocks writes; confirmed KV Stop wins past expiry',bookOptions,async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  for(const completed of [false,true]){
    const f=await fixture(t);await f.activate();
    const stamp=new Date(now).toISOString();
    assert.equal(await f.book.markStop(stamp),true);
    if(completed)f.kv.value=JSON.stringify({connections:{},updated_at:stamp,paused:{at:stamp,ids:[]},policy_stop:stamp});
    now+=599999;
    if(!completed)assert.equal((await f.book.writerRead()).fenced,true);
    now++;
    const next=f.reopen(),head=await next.writerRead();
    if(completed)assert.equal(JSON.parse(head.text).paused.at,stamp);
    else assert.equal((await next.commit(head.digest,doc(4),'app')).published,true);
  }
});

test('6h: owner clear requires fresh intent, both digests and confirmation, never resumes',bookOptions,async t=>{
  const f=await fixture(t);await f.activate();
  const env={POLICY_COPY:'on',POLICY_FOLLOW:'on',STATE:f.kv,POLICY_BOOK:{idFromName:n=>n,get:()=>f.book}};
  const stamp=new Date().toISOString();
  await f.book.markStop(stamp);
  const proof=await policyResponse(env,'digests',()=>[]);
  assert.equal(proof.stop_intent,stamp);
  const clear=changes=>policyControl(env,'clear-stop',{confirm:'clear-stop',intent:stamp,from:'book',digest:proof.kv_digest,prior:proof.digest,...changes},()=>[]);
  for(const x of [{confirm:''},{prior:'0'.repeat(64)},{digest:'1'.repeat(64)},{intent:'old'}])
    assert.equal((await clear(x)).ok,false);
  assert.equal((await clear()).ok,true);
  assert.equal((await clear()).ok,false);
  assert.deepEqual(f.writes,[]);
  await f.book.markStop(stamp);
  f.kv.value=JSON.stringify({connections:{},paused:{at:stamp,ids:[]},policy_stop:stamp});
  const live=await policyResponse(env,'digests',()=>[]);
  assert.equal((await clear({digest:live.kv_digest})).ok,false);
  assert.equal(JSON.parse(f.kv.value).paused.at,stamp);
});

test('6h: Stop bypasses a hung publication in five seconds and repairs its late overwrite',bookOptions,async t=>{
  const {book,activate,seed,kv,reopen}=await fixture(t);await activate();
  const get=kv.get.bind(kv),put=kv.put.bind(kv);
  kv.get=async(k,kind)=>kind==='json'?JSON.parse(kv.value):get(k);
  t.mock.timers.enable({apis:['setTimeout']});
  let release,entered;
  const started=new Promise(r=>entered=r);
  kv.put=(k,v)=>{kv.put=put;entered();return new Promise(r=>release=()=>r(put(k,v)))};
  const save=book.commit(seed.digest,doc(1),'app');
  await started;
  const env=writerScope({STATE:kv},()=>book);
  const loading=loadForWrite(env,true);
  t.mock.timers.tick(5000);
  const data=await loading;
  data.paused={at:new Date().toISOString(),ids:[]};
  data.code_guard={lock:true};
  assert.equal((await policyTxn(env,'stop',data)).emergency,true);
  assert.equal(JSON.parse(kv.value).policy_stop,data.paused.at);
  release();await save;
  await book.retry();
  const restored=JSON.parse(kv.value);
  assert.equal(restored.paused.at,data.paused.at);
  assert.equal(restored.code_guard.lock,true);
  assert.equal(restored.n,1);
  assert.equal(JSON.parse((await reopen().writerRead()).text).paused.at,data.paused.at);
});

test('6h: emergency KV success is not refused when Book operations are unreachable',bookOptions,async()=>{
  const unavailable=async()=>{throw Error('offline')};
  const book={writerRead:unavailable,markStop:unavailable,confirmStop:unavailable};
  let saved;
  const env=writerScope({STATE:{get:async()=>JSON.parse(doc(0)),put:async(k,v)=>saved=JSON.parse(v)}},()=>book);
  const data=await loadForWrite(env,true);
  data.paused={at:new Date().toISOString(),ids:[]};
  assert.equal((await policyTxn(env,'stop',data)).emergency,true);
  assert.equal(saved.policy_stop,data.paused.at);
});

test('F2 abandoned Stop blocks at 59999 ms and permits a save at 60000 ms across restart',bookOptions,async t=>{
  const {book,activate,seed,reopen,writes}=await fixture(t);await activate();
  let now=1800000000000;
  t.mock.method(Date,'now',()=>now);
  await book.writerRead(true);
  now+=59999;
  const next=reopen();
  assert.equal((await next.commit(seed.digest,doc(1),'app')).code,'fenced');
  assert.deepEqual(writes,[]);
  now++;
  assert.equal((await next.commit(seed.digest,doc(2),'app')).published,true);
  assert.deepEqual(writes,[doc(2)]);
});

test('F2 completed Stop stamp outlives the preparation lease and fences retry and save',bookOptions,async t=>{
  const {book,activate,seed,reopen,writes}=await fixture(t);await activate();
  let now=1800000000000;
  t.mock.method(Date,'now',()=>now);
  await book.writerRead(true);
  assert.equal(await book.markStop(new Date(now).toISOString()),true);
  now+=120000;
  const next=reopen();
  assert.equal((await next.retry()).fenced,true);
  assert.equal((await next.commit(seed.digest,doc(1),'app')).code,'fenced');
  assert.deepEqual(writes,[]);
});

test('S5e-05 Stop between live read and publication wins even when the read returns old bytes',bookOptions,async t=>{
  const {book,activate,seed,kv,writes,reopen}=await fixture(t);await activate();
  const at='2026-12-22T00:00:00Z';
  const stop=JSON.stringify({connections:{},paused:{at,ids:[]},policy_stop:at});
  let arrived,release;
  const read=new Promise(r=>arrived=r), held=new Promise(r=>release=r);
  const get=kv.get;
  kv.get=async()=>{const old=kv.value;kv.get=get;arrived();await held;return old;};
  const save=book.commit(seed.digest,doc(1),'connection');
  await read;
  const barrier=book.markStop(at);
  kv.value=stop;
  release();
  assert.equal((await save).committed,false);assert.equal(await barrier,true);
  assert.deepEqual(writes,[]);
  assert.equal(kv.value,stop);
  // A stale replica must not clear the durable interlock on retry.
  kv.value=doc(0);
  const next=reopen();
  await next.retry();
  assert.deepEqual(writes,[]);
  kv.value=stop;
  assert.equal(JSON.parse((await next.writerRead()).text).paused.at,at);
});

test('S5e-05 a Stop missed by the first KV read is caught immediately before put',bookOptions,async t=>{
  const {book,activate,seed,kv,writes}=await fixture(t);await activate();
  const at='2026-12-22T00:00:00Z';
  const get=kv.get;
  kv.get=async()=>{kv.get=get;kv.value=JSON.stringify({connections:{},paused:{at,ids:[]},policy_stop:at});return doc(0);};
  await book.commit(seed.digest,doc(1),'connection');
  assert.deepEqual(writes,[]);
  await book.retry();
  assert.equal(JSON.parse(kv.value).paused.at,at);
});

test('S5e-05 Stop intent interrupts an in-progress outbox retry before the Worker receives its snapshot',bookOptions,async t=>{
  const {book,activate,seed,kv,writes}=await fixture(t);await activate();
  const put=kv.put;
  kv.put=async()=>{throw Error('offline');};
  await book.commit(seed.digest,doc(1),'connection');kv.put=put;
  let release,entered;
  const started=new Promise(r=>entered=r), get=kv.get;
  kv.get=()=>{kv.get=get;entered();return new Promise(r=>release=r);};
  const retry=book.retry();await started;
  const env=writerScope({STATE:kv},()=>book);
  const stopping=loadForWrite(env,true);
  release(doc(0));await retry;
  const data=await stopping;
  assert.deepEqual(writes,[]);
  data.paused={at:new Date().toISOString(),ids:[]};
  await policyTxn(env,'stop',data);
  assert.deepEqual(writes,[JSON.stringify(data)]);
});

test('S5e-05 Stop marks before commit and suppresses retry of a pending grant',bookOptions,async t=>{
  const {book,activate,seed,kv,writes}=await fixture(t);await activate();
  const env=writerScope({STATE:kv},()=>book);
  const put=kv.put;
  kv.put=async()=>{throw Error('offline');};
  assert.ok((await book.commit(seed.digest,doc(1),'connection')).publish_pending);
  kv.put=put;
  const data=await loadForWrite(env,true);
  data.paused={at:new Date().toISOString(),ids:[]};
  const commit=book.commit.bind(book);
  book.commit=async(...args)=>{
    await book.retry();
    assert.deepEqual(writes,[]);
    return commit(...args);
  };
  await policyTxn(env,'stop',data);
  assert.deepEqual(writes,[JSON.stringify(data)]);
  assert.equal((await book.writerRead()).fenced,false);
});

test('S5e-07 hung read expires after 10 s; late result cannot resume the queue item',bookOptions,async t=>{
  const {book,activate,kv,seed,writes}=await fixture(t);await activate();
  t.mock.timers.enable({apis:['setTimeout']});
  let release,entered;
  const started=new Promise(r=>entered=r), get=kv.get;
  kv.get=()=>{kv.get=get;entered();return new Promise(r=>release=r);};
  const failed=assert.rejects(book.commit(seed.digest,doc(1),'guard'),/timeout/);
  await started;
  const next=book.commit(seed.digest,doc(2),'app');
  t.mock.timers.tick(10000);await failed;
  assert.ok((await next).published);
  release(doc(0));await book.retry();
  assert.deepEqual(writes,[doc(2)]);
});

test('S5e-07 timed-out put retains order and blocks another write until settlement',bookOptions,async t=>{
  const {book,activate,kv,seed,writes}=await fixture(t);await activate();
  t.mock.timers.enable({apis:['setTimeout']});
  let release,entered;
  const started=new Promise(r=>entered=r), put=kv.put.bind(kv);
  kv.put=(k,v)=>{entered();return new Promise(r=>release=()=>r(put(k,v)));};
  const first=book.commit(seed.digest,doc(1),'guard');
  await started;
  const blocked=assert.rejects(book.retry(),/unresolved/);
  t.mock.timers.tick(10000);
  const saved=await first;assert.ok(saved.publish_pending);await blocked;
  assert.deepEqual(writes,[]);
  kv.put=put;release();await new Promise(r=>setImmediate(r));
  assert.ok((await book.commit(saved.digest,doc(2),'app')).published);
  assert.deepEqual(writes,[doc(1),doc(2)]);
});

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
test('4.5c oldest marker age survives restart and tracks overflow after inline finishes',bookOptions,async t=>{
  const {book,reopen,seed}=await fixture(t);
  let now=1800000000000;
  t.mock.method(Date,'now',()=>now);
  assert.equal((await book.status()).oldest_marker_age_ms,null);
  const inline=[];
  for(let i=0;i<32;i++) inline.push(await book.beginClassic(0));
  now+=7000;
  const extra=await book.beginClassic(0);
  now+=1200;
  const next=await book.beginClassic(0), restored=reopen();
  assert.equal((await restored.status()).oldest_marker_age_ms,8200);
  for(const token of inline) assert.ok(await restored.endClassic(token));
  assert.equal((await restored.digests([])).oldest_marker_age_ms,1200);
  assert.ok(await restored.endClassic(extra));
  const last=await restored.status();assert.equal(last.oldest_marker_age_ms,0);
  assert.equal((await restored.clearMarkers(seed.digest,last.marker_generation)).cleared,1);
  assert.equal(await restored.endClassic(next,seed.digest),false);
  assert.equal((await restored.status()).oldest_marker_age_ms,null);
});
test('4.5c pending Book deletion stays disabled on Resume despite stale KV Stop membership',bookOptions,async t=>{
  const {book,kv,activate,seed}=await fixture(t);await activate();
  const deleted='c'.repeat(16), kept='d'.repeat(16), at=new Date().toISOString();
  const live={connections:{[deleted]:{enabled:true,tier:'full'},[kept]:{enabled:true,tier:'read-only'}}};
  await book.commit(seed.digest,JSON.stringify(live),'connection');
  assert.equal(kv.value,JSON.stringify(live));
  const head=await book.read(), put=kv.put;
  kv.put=async()=>{throw Error('offline');};
  const pending={connections:{[kept]:live.connections[kept]}};
  assert.equal((await book.commit(head.digest,JSON.stringify(pending),'connection')).publish_pending,true);
  assert.equal(Object.hasOwn(JSON.parse((await book.read()).text).connections,deleted),false);
  kv.put=put;
  const stale=JSON.parse(kv.value);
  for(const row of Object.values(stale.connections)) row.enabled=false;
  kv.value=JSON.stringify({...stale,paused:{at,ids:[deleted,kept]},policy_stop:at});
  const env=writerScope({STATE:kv},()=>book), stopped=await loadForWrite(env);
  assert.deepEqual(stopped.paused.ids,[kept]);
  for(const id of stopped.paused.ids) stopped.connections[id].enabled=true;
  delete stopped.paused;await policyTxn(env,'resume',stopped);
  const resumed=JSON.parse(kv.value);
  assert.equal(resumed.connections[deleted].enabled,false);
  assert.deepEqual(resumed.connections[kept],live.connections[kept]);
  assert.equal((await book.read()).text,kv.value);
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

import {policyResponse,policyControl,policyArchive} from '../src/policy-copy.js';
async function blockedFixture(t,live=doc(9)){
  const f=await fixture(t);await f.activate();
  const put=f.kv.put;f.kv.put=async()=>{throw Error('offline');};
  const pending=doc(1);
  const saved=await f.book.commit(f.seed.digest,pending,'connection');assert.ok(saved.publish_pending);
  f.kv.value=live;
  const env={POLICY_COPY:'on',POLICY_FOLLOW:'on',STATE:f.kv,POLICY_BOOK:{idFromName:n=>n,get:()=>f.book}};
  const proof=await policyResponse(env,'digests',()=>[]);
  assert.ok(proof.blocked&&proof.fenced&&proof.publish_pending);assert.match(proof.warning,/^BLOCKED/);
  assert.doesNotMatch(JSON.stringify(proof),/seeded.*yes/);
  const body={confirm:'reconcile',reviewed:true,from:'book',revision:proof.revision,digest:proof.kv_digest,prior:proof.digest};
  const review=overrides=>policyControl(env,'reconcile',{...body,...overrides},()=>[]);
  return {f,env,put,pending,live,proof,review};
}
test('S5e-08 status and digests report transient drift without writing flags or Stop leases',bookOptions,async t=>{
  const {book,activate,seed,kv,db,writes}=await fixture(t);await activate();
  await book.commit(seed.digest,doc(1),'connection');
  const changes=()=>db.prepare('SELECT total_changes() n').get().n;
  const before=changes();
  for(const [text,behind,fenced] of [[doc(0),true,false],[doc(9),false,true],[doc(1),false,false]]){
    kv.value=text;
    for(const view of [await book.status(),await book.digests([])]){
      assert.equal(view.behind,behind);
      assert.equal(view.fenced,fenced);
    }
  }
  assert.equal(changes(),before);
  db.exec("INSERT INTO policy_stop_guard VALUES (1,'preparing')");
  const marked=changes();
  assert.equal((await book.status()).fenced,true);
  assert.equal((await book.digests([])).fenced,true);
  assert.equal(changes(),marked);
  assert.deepEqual(writes,[doc(1)]);
});

test('S5e-06 reconcile prunes two complete review pairs per transaction, including same-revision retries',bookOptions,async t=>{
  const {f,review,proof,live,pending}=await blockedFixture(t);
  const insert=f.db.prepare('INSERT INTO policy_reviews VALUES (?,?,?,?,?,?)');
  for(let i=0;i<23;i++){
    for(const side of ['live','pending'])for(let seq=0;seq<2;seq++)
      insert.run(1,String(i).padStart(64,'0'),proof.digest,side,seq,Buffer.from('part'));
  }
  const count=()=>f.db.prepare('SELECT count(*) n FROM policy_reviews').get().n;
  // Publication fails, but both archived versions and the pruning commit together.
  assert.equal((await review()).ok,false);
  assert.equal(count(),21*4+2);
  assert.equal((await review()).ok,false);
  assert.equal(count(),19*4+2);
  const next=f.reopen(),list=await next.reviews(0);
  assert.equal(list.length,20);
  assert.deepEqual(list.filter(k=>k.revision===1).map(k=>Number(k.live_digest)),Array.from({length:19},(_,i)=>22-i));
  assert.equal(list[0].revision,proof.revision);
  for(const [side,text] of [['live',live],['pending',pending]])
    assert.equal(Buffer.from(await next.reviewBytes(list[0],side)).toString(),text);
  assert.deepEqual(f.writes,[]);
});

test('S5e-06 failed pruning rolls back archival and prevents publication',bookOptions,async t=>{
  const {f,review,put}=await blockedFixture(t);f.kv.put=put;
  const insert=f.db.prepare('INSERT INTO policy_reviews VALUES (?,?,?,?,?,?)');
  for(let i=0;i<20;i++)for(const side of ['live','pending'])insert.run(1,String(i),'prior',side,0,Buffer.from('old'));
  f.db.exec("CREATE TRIGGER fail_trim BEFORE DELETE ON policy_reviews BEGIN SELECT RAISE(ABORT,'trim failed'); END");
  await assert.rejects(review(),/trim failed/);
  assert.equal(f.db.prepare('SELECT count(*) n FROM policy_reviews').get().n,40);
  assert.deepEqual(f.writes,[]);
});

test('blocked pending write needs current reviewed proof, not Retry or reseed',bookOptions,async t=>{
  const {f,env,review,put,live,pending}=await blockedFixture(t);f.kv.put=put;
  for(const action of ['retry','reseed'])assert.equal((await policyControl(env,action,{confirm:action},()=>[])).ok,false);
  for(const change of [{reviewed:false},{revision:0},{from:'kv'},{confirm:'retry'},{prior:'0'.repeat(64)},{digest:'1'.repeat(64)}])assert.equal((await review(change)).ok,false);
  assert.deepEqual(f.writes,[]);assert.equal(f.kv.value,live);
  assert.equal((await review()).ok,true);assert.deepEqual(f.writes,[pending]);
  assert.equal((await review()).ok,false);
  const rows=f.db.prepare('SELECT side,body FROM policy_reviews ORDER BY side,seq').all();
  assert.deepEqual(rows.map(r=>[r.side,Buffer.from(r.body).toString()]),[['live',live],['pending',pending]]);
  const status=await f.reopen().status();assert.ok(!status.fenced&&!status.publish_pending);
});
test('archive reads exact multipart bytes after restart without publishing or changing SQLite',bookOptions,async t=>{
  const {f,env,review,live,pending,proof}=await blockedFixture(t,doc('雪'.repeat(100000))+'\r\n');
  assert.equal((await review()).ok,false);
  f.book=f.reopen();
  const changes=()=>f.db.prepare('SELECT total_changes() n').get().n, before=changes();
  const key={revision:proof.revision,live_digest:proof.kv_digest,pending_digest:proof.digest};
  const list=await policyArchive(env,'reviews',{offset:0});
  assert.deepEqual(await list.json(),{reviews:[key],more:false});
  const get=(side,extra={})=>policyArchive(env,'download',{...key,side,...extra});
  for (const [side,value] of [['live',live],['pending',pending]]) {
    const r=await get(side);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(Buffer.from(value)));
  }
  assert.equal((await get('pending',{live_digest:'0'.repeat(64)})).status,404);
  await assert.rejects(get('head'));
  assert.equal(changes(),before);assert.deepEqual(f.writes,[]);assert.ok(f.kv.value===live);
  f.db.exec("DELETE FROM policy_reviews WHERE side='live' AND seq=0");
  await assert.rejects(get('live'));
});
test('failed reviewed publication retains both copies, pending revision and fence across restart',bookOptions,async t=>{
  const {f,review,put,live,pending}=await blockedFixture(t);
  assert.equal((await review()).ok,false);assert.equal(f.kv.value,live);
  f.book=f.reopen();f.kv.put=put;
  const status=await f.book.retry();assert.ok(status.fenced&&status.publish_pending);assert.deepEqual(f.writes,[]);
  assert.equal((await f.book.read()).text,pending);assert.ok((await review()).ok);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM policy_reviews').get().n,2);
});
test('archive failure prevents KV publication and a changed snapshot cannot reuse approval',bookOptions,async t=>{
  const {f,review,put,proof}=await blockedFixture(t);f.kv.put=put;
  f.db.exec("CREATE TRIGGER reject_review BEFORE INSERT ON policy_reviews BEGIN SELECT RAISE(ABORT,'no space'); END");
  await assert.rejects(review(),/no space/);assert.deepEqual(f.writes,[]);
  f.kv.value=doc(8);assert.equal((await f.book.reconcile(proof.kv_digest,proof.digest,proof.revision)).ok,false);
  assert.ok((await f.book.status()).publish_pending);
});
test('review never overwrites emergency Stop',bookOptions,async t=>{
  const {f,env,review,put}=await blockedFixture(t);f.kv.put=put;
  const at=new Date().toISOString();f.kv.value=JSON.stringify({connections:{},paused:{at,ids:[]},policy_stop:at});
  const fresh=await policyResponse(env,'digests',()=>[]);
  assert.equal((await review({digest:fresh.kv_digest})).ok,false);assert.deepEqual(f.writes,[]);
});
