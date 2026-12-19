import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker, { _resetMemory, _resetSettings } from '../src/index.js';
import { compareUnderLock, policyScope } from '../src/policy-copy.js';
import { loadProfiles, policyTxn } from '../src/profiles.js';
import { flushPolicy } from '../src/policy-follow.js';
import { withStateLock } from '../src/auth-guard.js';
const hash = text => createHash('sha256').update(text).digest('hex');
const initial = ' {"seeded":"fixture", "connections":{"aaaaaaaaaaaaaaaa":{"enabled":true,"old":1.0,"repos":" a/b , c/d "}}}\r\n';
const target = 'bbbbbbbbbbbbbbbb';
function fixture(flags={}) {
  _resetMemory(); _resetSettings();
  const db = new Map([['profiles',initial]]), puts=[],observed=[],jobs=[],events=[];
  let gets=0;
  const ctx={waitUntil(job){jobs.push(job);}};
  const stub={writerRead:async()=>({mode:'kv',epoch:0}),beginClassic:async()=>1,endClassic:async()=>true,observe(...args){events.push('observe');observed.push(args);}};
  const env={POLICY_COPY:'on',POLICY_FOLLOW:'on',PROFILE_SNAPSHOTS:'off',AUDIT:'off',
    MCP_KEY:'fixture-key-0000000000',RUNNER_KEY:'runner-fixture-0000000000',GH_REPO:'o/r',MCP_GH_PAT:'fixture',
    STATE:{async get(k,type){if(k==='profiles')events.push('get');return !db.has(k)?null:type==='json'?JSON.parse(db.get(k)):db.get(k);},
      async put(k,v){if(k==='profiles'){events.push('put');puts.push(v);}db.set(k,v);},async delete(k){db.delete(k);}},
    POLICY_BOOK:{idFromName:v=>v,get(){gets++;return stub;}},...flags};
  async function save(){
    const r=await worker.fetch(new Request('https://x.workers.dev/admin/control',{method:'POST',
      headers:{'content-type':'application/json','x-runner-key':env.RUNNER_KEY},
      body:JSON.stringify({action:'import_profiles',config:{connections:{[target]:{tier:'read-write'}}}})}),env,ctx);
    events.push('reply');assert.equal(r.status,200);return r.json();
  }
  return {env,ctx,stub,db,puts,observed,events,save,gets:()=>gets,settle:()=>Promise.all(jobs)};
}
for(const [label,flags] of [['unset',{POLICY_FOLLOW:undefined}],['wrong case',{POLICY_FOLLOW:'ON'}],
  ['no copy',{POLICY_COPY:undefined}],['no binding',{POLICY_BOOK:undefined}],['enabled',{}]]) {
  test('4.4 '+label+': same classic get/put, replay is inert, exact original base and payload',async()=>{
    const f=fixture(flags);
    assert.equal((await f.save()).changed,1);await f.settle();
    assert.equal((await f.save()).changed,0);await f.settle();
    assert.equal(f.puts.length,1);
    assert.equal(f.events.filter(e=>e==='get').length,2);
    assert.deepEqual(JSON.parse(f.puts[0]).connections.aaaaaaaaaaaaaaaa,JSON.parse(initial).connections.aaaaaaaaaaaaaaaa);
    const on=label==='enabled';assert.equal(f.gets(),on?3:0); // two mode lookups plus one post-commit observation
    assert.deepEqual(f.observed,on?[[hash(initial),f.puts[0],'import']]:[]);
    if(on)assert.deepEqual(f.events.slice(0,4),['get','put','reply','observe']);
  });
}
test('4.4 cold seed then import: two exact chained observations; first rejection does not cancel second',async()=>{
  const f=fixture();f.db.delete('profiles');
  f.stub.observe=async(...args)=>{f.observed.push(args);throw Error('offline');};
  await f.save();await f.settle();assert.equal(f.puts.length,2);
  assert.deepEqual(f.observed,[[null,f.puts[0],'seed'],[hash(f.puts[0]),f.puts[1],'import']]);
});
test('4.4 held Book cannot block a save or retain the state lock',{timeout:5000},async()=>{
  const f=fixture();let release,started;
  const barrier=new Promise(r=>release=r),entered=new Promise(r=>started=r);
  f.stub.observe=()=>{f.events.push('rpc');started();return barrier;};
  f.env.AUTH_GUARD={idFromName:x=>x,get:()=>({fetch:async(url,init)=>{
    const req=new Request(url,init);const b=await req.json();
    // The widening import also queues an admin event. Acknowledge it so
    // settling waitUntil measures the Book barrier, not outbox retries.
    if (b.op==='ev' && b.args.op==='add') {
      return Response.json({ok:true,known:b.args.events.map(e=>e.id),added:b.args.events.length});
    }
    if(b.op==='lock'||b.op==='unlock')f.events.push(b.op);
    return Response.json({token:'fixture',has:false,ok:true});
  }})};
  try {
    await f.save();await entered;
    assert.deepEqual(f.events,['lock','get','put','unlock','reply','rpc']);
    await withStateLock(f.env,async()=>{});
    assert.deepEqual(f.events.slice(-2),['lock','unlock']);
  } finally {release();await f.settle();}
});
test('4.4 failed put makes no handoff; scopes on shared env drain independently and only once',async()=>{
  const f=fixture(),a=policyScope(f.env),b=policyScope(f.env);
  const x=await loadProfiles(a),y=await loadProfiles(b);
  const put=f.env.STATE.put;f.env.STATE.put=async()=>{throw Error('fixture');};
  await assert.rejects(policyTxn(a,'guard',x));f.env.STATE.put=put;
  await policyTxn(a,'presets',x);await policyTxn(b,'connection',y);
  flushPolicy(b,f.ctx);flushPolicy(b,f.ctx);await f.settle();
  assert.deepEqual(f.observed,[[hash(initial),f.puts[1],'connection']]);
  flushPolicy(a,f.ctx);await f.settle();assert.deepEqual(f.observed[1],[hash(initial),f.puts[0],'presets']);
  assert.equal(f.observed.length,2);
});
test('4.4 compareUnderLock retries a racing save and rejects continuing churn',async()=>{
  const f=fixture();let calls=0;
  f.stub.digests=()=>{if(++calls===1)f.db.set('profiles',initial+' ');return {revision:calls};};
  const {copy,kv}=await compareUnderLock(f.env,[]);
  assert.equal(copy.revision,2);assert.equal(kv.sha256,hash(initial+' '));
  f.stub.digests=()=>{calls++;f.db.set('profiles',f.db.get('profiles')+' ');return {};};
  await assert.rejects(compareUnderLock(f.env,[]),/Unstable/);assert.equal(calls,5);assert.equal(f.puts.length,0);
});
