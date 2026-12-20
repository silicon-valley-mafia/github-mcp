import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { _resetMemory } from '../src/index.js';
import { restoreState } from '../src/backups.js';
import { publisher, bookOptions } from './book-fixture.mjs';

const A='a'.repeat(16), B='b'.repeat(16), C='c'.repeat(16);
function fixture(rows,paused,admin=true) {
  _resetMemory();
  const profiles={version:1,seeded:'fixture',connections:rows,paused,presets:{keep:{tier:'read-only'}}};
  const m=new Map([['profiles',JSON.stringify(profiles)]]),writes=[];
  if(admin)m.set('admin',JSON.stringify({enabled:false,log:[],sessions:[]}));
  const env={RUNNER_KEY:'runner-fixture-only-12345',STATE:{
    async get(k,t){return !m.has(k)?null:t==='json'?JSON.parse(m.get(k)):m.get(k);},
    async put(k,v){writes.push(k);m.set(k,v);},async delete(k){writes.push(k);m.delete(k);}
  }};
  async function send(connections,status=200) {
    const pending=[];
    const response=await worker.fetch(new Request('https://fixture.invalid/admin/control',{
      method:'POST',headers:{'content-type':'application/json','x-runner-key':env.RUNNER_KEY},
      body:JSON.stringify({action:'import_profiles',config:{connections,paused:null,presets:{}}})
    }),env,{waitUntil:p=>pending.push(p)});
    await Promise.all(pending);
    const body=await response.json();
    assert.equal(response.status,status,JSON.stringify(body));return body;
  }
  return {env,m,writes,send,read:(k='profiles')=>JSON.parse(m.get(k))};
}

test('F1 import during stop holds existing and new connections until Resume, like restore',async()=>{
  const rows={[A]:{tier:'read-only',enabled:false},[C]:{tier:'full',enabled:false,label:'untouched'}};
  const paused={at:'2026-12-19T00:00:00Z',ids:[A]};
  const f=fixture(rows,paused),other=fixture(rows,paused);
  const input={[A]:{tier:'full',enabled:true},[B]:{tier:'read-write'}};
  const r=await f.send(input);
  const restore=await restoreState(other.env,{from:'latest',parts:'profiles',profiles:{connections:input}},{});
  assert.deepEqual(r.held_off_by_emergency_stop,[A,B]);
  assert.deepEqual(r.widened,restore.done.profiles.widened);
  assert.deepEqual(f.read().connections,other.read().connections);
  assert.deepEqual(f.read().paused,{...paused,ids:[A,B]});
  assert.equal(f.read().connections[A].enabled,false);
  assert.equal(f.read().connections[B].enabled,false);
  assert.deepEqual(f.read().connections[C],rows[C]);
  assert.deepEqual(f.read().presets,{keep:{tier:'read-only'}});
  const before=[...f.m];f.writes.length=0;
  assert.equal((await f.send(input)).changed,0);
  assert.deepEqual(f.writes,[]);assert.deepEqual([...f.m],before);
});

test('F1 widening reports tier and lifted limits in response and audit, not a narrowing',async()=>{
  const f=fixture({[A]:{tier:'read-only',repos:['fixture/one']},[B]:{tier:'full'}});
  const r=await f.send({[A]:{tier:'full'},[B]:{tier:'read-only'}});
  assert.equal(r.imported,2);assert.equal(r.changed,2);
  assert.deepEqual(Object.keys(r.widened),[A]);
  assert.ok(r.widened[A].includes('tier read-only -> full'));
  assert.ok(r.widened[A].includes('repos emptied (= no limit)'));
  const log=f.read('admin').log[0].what;
  assert.ok(log.includes('WIDENED 1: '+A));assert.match(log,/tier read-only -> full/);
  assert.match(log,/repos emptied/);assert.ok(!log.includes(B));
  assert.equal(f.read('admin').enabled,false);
  assert.equal(f.read().history[A].length,1);
});

test('F1 widening with no admin page records a summary without enabling the page or logging supplied values',async()=>{
  const f=fixture({[A]:{tier:'read-only',repos:['fixture/one']}},undefined,false);
  const r=await f.send({[A]:{tier:'read-only',repos:['fixture/one','fixture/private-canary']}});
  assert.ok(r.widened[A].length);
  const s=f.read('admin');assert.equal(s.enabled,false);assert.deepEqual(s.sessions,[]);
  assert.match(s.log[0].what,/repos added/);assert.ok(!JSON.stringify(s).includes('private-canary'));
});

test('F1 identical effective import leaves stored bytes, history, timestamps and snapshots untouched',async()=>{
  const f=fixture({[A]:{tier:'read-only',enabled:true,extra_server_field:'keep'}});
  const before=[...f.m];
  const r=await f.send({[A]:{tier:'read-only'}});
  assert.deepEqual(r,{ok:true,accepted:true,published:true,publish_pending:false,imported:1,changed:0,snapshot:null});
  assert.deepEqual(f.writes,[]);assert.deepEqual([...f.m],before);
});

test('W2-06 an accepted Book import remains pending across no-op imports until its revision publishes', bookOptions, async t => {
  const {env, send, m} = fixture({[A]:{tier:'full'}});
  const {book} = publisher(t, env.STATE);
  const seed = await book.seed(m.get('profiles'));
  assert.ok((await book.setMode('book', seed.digest)).ok);
  Object.assign(env, {POLICY_COPY:'on', POLICY_FOLLOW:'on', POLICY_BOOK:{idFromName:v=>v, get:()=>book}});
  const put = env.STATE.put;
  env.STATE.put = async (k,v) => { if (k === 'profiles') throw Error('offline'); return put(k,v); };
  const input = {[A]:{tier:'read-only'}};
  const first = await send(input);
  assert.deepEqual([first.accepted, first.published, first.publish_pending], [true, false, true]);
  const unchanged = await send(input);
  assert.equal(unchanged.changed, 0);
  assert.equal(unchanged.publish_pending, true);
  env.STATE.put = put;
  const check = async publication_id => {
    const response = await worker.fetch(new Request('https://fixture.invalid/admin/control', {
      method:'POST', headers:{'content-type':'application/json','x-runner-key':env.RUNNER_KEY},
      body:JSON.stringify({action:'import_profiles_status', publication_id})
    }), env, {waitUntil(){}});
    assert.equal(response.status, 200);
    return response.json();
  };
  const status = await check(first.publication_id);
  assert.equal(status.published, true);
  assert.equal(status.publish_pending, false);
  assert.equal((await check('0'.repeat(64))).published, false);
});

test('F1 validates all rows before writes, including malformed maps and mixed valid and invalid rows',async()=>{
  const f=fixture({[A]:{tier:'read-only'}}),before=[...f.m];
  for(const bad of [[],{bad:{}},{[A]:{tier:'full'},[B]:{tier:'bad'}},{[A]:null},{[A]:[]}])await f.send(bad,400);
  assert.deepEqual(f.writes,[]);assert.deepEqual([...f.m],before);
});
