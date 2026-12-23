import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker, { _resetMemory, _resetSettings } from '../src/index.js';
import { PolicyBookCore } from '../src/policy-book.js';
import { keyId } from '../src/profiles.js';
import { sha256hex } from '../src/admin.js';
import { seedPolicy } from '../src/policy-copy.js';
const sqlite = await import('node:sqlite').catch(()=>null);
const sqlTest = (name,fn) => test('4.3 '+name,{skip:!sqlite && 'requires node:sqlite'},fn);
const hash = text => createHash('sha256').update(text).digest('hex');
const secret = 'fixture-DISTINCTIVE-permission';
const row = String.raw`{ "label":"${secret}", "repos":"a/b, c/d", "old":["雪",1.0,"\u0041"] }`;
const id = 'a'.repeat(16);
const text = ` {"connections": {"${id}": ${row}}, "oauth":{"${id}":{"name":"e2e-oauth probe"}}}\r\n`;
function sqliteBook(t) {
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(()=>db.close());
  const storage = {
    sql:{exec(q,...args){
      const rows = db.prepare(q).all(...args.map(x=>x instanceof ArrayBuffer ? new Uint8Array(x) : x));
      return {toArray:()=>rows};
    }},
    transactionSync(fn){
      db.exec('BEGIN');
      try {const result=fn();db.exec('COMMIT');return result;}
      catch(e){db.exec('ROLLBACK');throw e;}
    }
  };
  const reopen = ()=>new PolicyBookCore({storage});
  return {book:reopen(),reopen,changes:()=>db.prepare('SELECT total_changes() n').get().n};
}
async function fixture(t,book) {
  _resetMemory(); _resetSettings();
  const db = new Map([['profiles',text],['oauth_sweep_at',String(Date.now())]]);
  let puts=0, reads=0, gets=0;
  const env = {MCP_KEY:'fixture-client-key-only',RUNNER_KEY:'fixture-runner-key-only',GH_REPO:'o/r',MCP_GH_PAT:'fixture',
    ADMIN_MASTER_PASSWORD:'fixture-password-long-enough',AUDIT:'off',PROFILE_SNAPSHOTS:'off',POLICY_COPY:'on',
    POLICY_BOOK:{idFromName:name=>name,get(name){assert.equal(name,'profiles');gets++;return book;}},
    STATE:{async get(k,type){if(k==='profiles')reads++;return !db.has(k)?null:type==='json'?JSON.parse(db.get(k)):db.get(k);},
      async put(k,v){if(k==='profiles')puts++;db.set(k,v);},async delete(k){if(k==='profiles')puts++;db.delete(k);}}};
  const original=globalThis.fetch;
  globalThis.fetch=async()=>new Response('{}',{status:404});
  t.after(()=>{globalThis.fetch=original;assert.equal(puts,0,'zero KV profiles puts or deletes');});
  const request=(path,body,headers={})=>worker.fetch(new Request('https://x.workers.dev/admin'+path,{
    method:body?'POST':'GET',headers:{'content-type':'application/json','x-admin':'1',...headers},body:body?JSON.stringify(body):undefined
  }),env,{waitUntil(){}});
  const salt='00112233445566778899aabbccddeeff',passcode='fixture-passcode-123456';
  await request('/control',{action:'enable',salt,pass_hash:await sha256hex(salt+passcode)},{'x-runner-key':env.RUNNER_KEY});
  const login=await request('/login',{passcode,password:env.ADMIN_MASTER_PASSWORD});
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const api=async(action,status=200,headers={},post=action==='seed')=>{
    const r=await request('/api/policy/'+action,post?{text:'never use client text'}:null,{cookie,...headers});
    const payload=await r.text();
    assert.equal(r.status,status,payload);
    assert.doesNotMatch(payload,/DISTINCTIVE|a\/b|e2e-oauth probe|fixture-client-key|never use client text|雪/);
    return JSON.parse(payload);
  };
  const cron=async()=>{const jobs=[];await worker.scheduled({},env,{waitUntil:p=>jobs.push(p)});await Promise.allSettled(jobs);};
  return {env,api,db,cron,request,cookie,page:async()=> (await request('',null,{cookie})).text(),counts:()=>[reads,gets]};
}

test('4.3 disabled or missing binding: no panel, API or seed work',async t=>{
  const f=await fixture(t,{});
  const before=f.counts();
  for(const flag of [undefined,'off','ON','1','on']) {
    f.env.POLICY_COPY=flag;
    if(flag==='on')delete f.env.POLICY_BOOK;
    assert.doesNotMatch(await f.page(),/policySeed/);
    for(const action of ['seed','status','digests'])await f.api(action,404);
    await seedPolicy(f.env);
  }
  assert.deepEqual(f.counts(),before);
});
test('4.3 authentication, CSRF and method guards precede all Book access',async t=>{
  const f=await fixture(t,{});
  for(const action of ['seed','status','digests'])await f.api(action,401,{cookie:''});
  await f.api('seed',400,{'x-admin':''});
  await f.api('seed',404,{},false);await f.api('status',404,{},true);await f.api('read',404);
  assert.equal(f.counts()[1],0);
  const page=await f.page();assert.match(page,/Policy store/);assert.match(page,/Re-seed copy/);
});
sqlTest('6h clear-stop uses an authenticated, confirmed, fresh comparison and cannot resume',async t=>{
  const {publisher}=await import('./book-fixture.mjs');
  const binding={};
  const f=await fixture(t,binding);
  const {book}=publisher(t,f.env.STATE);
  f.env.POLICY_BOOK.get=()=>book;
  f.env.POLICY_FOLLOW='on';
  const seed=await book.seed(text);
  assert.ok((await book.setMode('book',seed.digest)).ok);
  const stamp=new Date().toISOString();
  await book.markStop(stamp);
  const proof=await f.api('digests');
  const body={confirm:'clear-stop',intent:proof.stop_intent,digest:proof.kv_digest,prior:proof.digest,from:'book'};
  const path='/api/policy/clear-stop';
  assert.equal((await f.request(path,body)).status,401);
  assert.equal((await f.request(path,body,{cookie:f.cookie,'x-admin':''})).status,400);
  assert.equal((await f.request(path,{...body,confirm:'retry'},{cookie:f.cookie})).status,409);
  assert.equal((await f.request(path,body,{cookie:f.cookie})).status,200);
  assert.equal((await f.request(path,body,{cookie:f.cookie})).status,409);
  assert.equal(f.db.get('profiles'),text);
  assert.match(await f.page(),/Clear Stop intent/);
});

test('archive requires session and CSRF, returns metadata only until a verified download',async t=>{
  const key={revision:2,live_digest:hash(text),pending_digest:hash(text+' ')};
  const book={reviews:()=>[{...key,text}],reviewBytes:()=>new TextEncoder().encode(text).buffer};
  const f=await fixture(t,book);
  await f.api('reviews',404,{},true);
  f.env.POLICY_FOLLOW='on';
  for (const action of ['reviews','download']) {
    await f.api(action,401,{cookie:''},true);
    await f.api(action,400,{'x-admin':''},true);
    await f.api(action,404);
  }
  assert.equal(f.counts()[1],0);
  const post=(action,body)=>f.request('/api/policy/'+action,body,{cookie:f.cookie});
  const list=await post('reviews',{offset:0});
  assert.equal(list.headers.get('cache-control'),'no-store');
  assert.deepEqual(await list.json(),{reviews:[key],more:false});
  const r=await post('download',{...key,side:'live'});
  assert.equal(r.headers.get('cache-control'),'no-store');
  assert.equal(r.headers.get('x-content-type-options'),'nosniff');
  assert.match(r.headers.get('content-disposition'),/^attachment; filename="policy-2-live-/);
  assert.ok(await r.text()===text);
  const bad=await post('download',{...key,side:'pending'});
  assert.equal(bad.status,503);assert.ok(!(await bad.text()).includes(secret));
  assert.ok(!(await f.page()).includes(secret));
  assert.ok(!f.db.get('admin').includes(secret));
});
sqlTest('page seed, raw UTF-8 bytes, inherited keys, revision and identical seed with zero SQLite changes',async t=>{
  const {book,reopen,changes}=sqliteBook(t), f=await fixture(t,book);
  const initial=await f.api('status');assert.equal(initial.revision,0);assert.equal(initial.identical,false);
  const seeded=await f.api('seed');assert.equal(seeded.changed,true);assert.equal(seeded.digest,hash(text));
  assert.equal(seeded.revision,1);assert.equal(seeded.mode,'kv');assert.ok(Date.parse(seeded.last_seed_at));
  assert.equal((await reopen().read()).text,text);
  const n=changes();
  assert.deepEqual(await f.api('seed'),{...seeded,changed:false});
  const details=await f.api('digests');assert.equal(details.count,2);assert.equal(details.identical,true);
  assert.deepEqual(details.kv,details.book);assert.deepEqual(details.different,[]);
  assert.deepEqual(details.book[id],{stored:true,sha256:hash(row)});
  assert.deepEqual(details.book[await keyId(f.env.MCP_KEY)],{stored:false,sha256:null});
  assert.equal((await f.api('status')).identical,true);
  assert.equal(changes(),n);assert.equal(f.db.get('profiles'),text);
});
sqlTest('cron copies once per tick, unchanged tick writes nothing, mismatch and missing source fail safely',async t=>{
  const {book,changes}=sqliteBook(t),f=await fixture(t,book);
  const before=f.counts();await f.cron();
  assert.deepEqual(f.counts(),before.map(x=>x+1));assert.equal((await book.read()).text,text);
  const n=changes();await f.cron();assert.equal(changes(),n);
  const next=text.replace('1.0','1');f.db.set('profiles',next);
  const mismatch=await f.api('digests');assert.equal(mismatch.identical,false);assert.deepEqual(mismatch.different,[id]);
  await f.cron();assert.equal((await book.read()).text,next);assert.equal(book.status().revision,2);
  f.db.set('profiles',JSON.stringify({connections:{}}));
  const deleted=await f.api('digests');assert.equal(deleted.kv[id].stored,false);assert.deepEqual(deleted.different,[id]);
  f.db.delete('profiles');await f.api('seed',503);await f.cron();
  f.db.set('profiles',secret);await f.api('seed',503);await f.api('digests',503);
  assert.equal((await book.read()).text,next);
});
test('4.3 RPC failure never echoes error text or alters permissions',async t=>{
  const fail=()=>{throw new Error(secret);};
  const f=await fixture(t,{status:fail,seed:fail,digests:fail});
  for(const action of ['seed','status','digests'])await f.api(action,503);
  assert.equal(f.db.get('profiles'),text);
});

sqlTest('4.4 followed and gap repair persist; repeated base reports conflict without publishing',async t=>{
  const {book,reopen}=sqliteBook(t), f=await fixture(t,book);
  f.env.POLICY_FOLLOW='on';
  await book.seed(text);
  const next=text+' ', truth=text+'  ';
  let repairs=0;
  const readKV=async()=>{repairs++;return f.db.get('profiles');};
  await book.observe(hash(text),next,'connection',readKV);
  assert.equal((await reopen().read()).text,next);assert.equal(repairs,0);
  f.db.set('profiles',truth);
  await book.observe(hash(text),text,'app',readKV);
  assert.equal(repairs,1);assert.equal((await reopen().read()).text,truth);
  assert.deepEqual(reopen().status().counters,{followed:1,gap:1,would_conflict:1,seed_equal:null});
  await book.observe(hash('unseen'),next,'guard',readKV);
  const result=await f.api('digests');assert.equal(result.follow,true);assert.equal(result.identical,true);
  assert.deepEqual(result.counters,{followed:1,gap:2,would_conflict:1,seed_equal:null});
  assert.deepEqual((await f.api('status')).counters,result.counters);
  assert.equal(f.db.get('profiles'),truth);
});
sqlTest('4.4 seed_equal is the pre-repair cron result; manual seed cannot clear a failed check',async t=>{
  const {book,changes}=sqliteBook(t), f=await fixture(t,book);
  f.env.POLICY_FOLLOW='on'; await f.cron();
  assert.equal(book.status().counters.seed_equal,false);
  await book.seed(text);assert.equal(book.status().counters.seed_equal,false);
  await f.cron();assert.equal(book.status().counters.seed_equal,true);
  const n=changes();await f.cron();assert.equal(changes(),n);
  f.db.set('profiles',text+' ');await f.cron();
  assert.equal(book.status().counters.seed_equal,false);assert.equal((await book.read()).text,text+' ');
});
sqlTest('4.4 delayed gap recovery cannot replace a newer observation',async t=>{
  const {book}=sqliteBook(t);await book.seed(text);
  const result=await book.observe(hash('missing'),text,'stop',async()=>{
    await book.observe(hash(text),text+' ','resume',()=>assert.fail());return text;
  });
  assert.equal(result.reseeded,false);assert.equal((await book.read()).text,text+' ');
  await assert.rejects(book.observe(hash('unknown'),text,'guard',async()=>null));
  assert.equal(book.status().counters.gap,2);assert.equal((await book.read()).text,text+' ');
});
