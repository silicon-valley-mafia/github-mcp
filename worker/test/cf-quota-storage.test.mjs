import test from 'node:test';
import assert from 'node:assert/strict';
import {AuthGuard} from '../src/auth-guard.js';
import {readCron,writeCron,markDeferred,deferredScan} from '../src/cron-state.js';
import {registerDeferred} from '../src/oauth.js';
import {writerScope} from '../src/policy-writer.js';

function setup() {
  const kv=new Map(),db=new Map(),puts=[];
  let lists=0;
  const env={STATE:{get:async(k,t)=>!kv.has(k)?null:t==='json'?JSON.parse(kv.get(k)):kv.get(k),
    put:async(k,v)=>{puts.push(k);kv.set(k,v);},delete:async k=>kv.delete(k),
    list:async({prefix})=>{lists++;return {keys:[...kv.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true};}}};
  env.AUTH_GUARD={idFromName:n=>n,get:id=>({fetch:async(url,init)=>{
    const storage={get:async k=>structuredClone(db.get(id+k)),put:async(k,v)=>{db.set(id+k,structuredClone(v));},delete:async k=>db.delete(id+k),list:async()=>new Map()};
    // Cold instance per call: only durable state crosses requests.
    return new AuthGuard({storage,blockConcurrencyWhile:fn=>fn()},env).fetch(new Request(url,init));
  }})};
  return {env,kv,db,puts,lists:()=>lists};
}

test('cron timestamps are durable; unchanged payloads and repo markers do not rewrite KV',async()=>{
  const {env,puts,kv}=setup();
  for(const key of ['rerun_dropped','schedule_watch:list','schedule_watch:repo:o/r','schedule_watch:crons:o/r','schedule_watch:wf:o/r:a.yml']) {
    for(let i=0;i<144;i++) {
      const prev=await readCron(env,key);
      await writeCron(env,key,{checked_at:i,at:i,list:['o/r']},prev);
    }
    assert.equal((await readCron(env,key)).at,143);
  }
  assert.deepEqual(puts,['rerun_dropped','schedule_watch:list']);
  assert.deepEqual(JSON.parse(kv.get('schedule_watch:list')),{list:['o/r']});
  await writeCron(env,'schedule_watch:list',{at:144,list:[]},await readCron(env,'schedule_watch:list'));
  assert.equal(puts.length,3);
});

test('288 quiet writer ticks need one repair list; a concurrent notification survives acknowledgement',async()=>{
  const s=setup(),env=writerScope(s.env,()=>{});
  for(let i=0;i<288;i++)await registerDeferred(env);
  assert.equal(s.lists(),1);
  await markDeferred(env);
  const scan=await deferredScan(env);
  await markDeferred(env);await scan.ack(false);
  await registerDeferred(env);await registerDeferred(env);await registerDeferred(env);
  assert.equal(s.lists(),3);assert.deepEqual(s.puts,[]);
});
