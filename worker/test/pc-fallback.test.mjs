import test from 'node:test';
import assert from 'node:assert/strict';
import {startAdmin} from '../test-browser/click-all-server.mjs';
import {wake,wakePlan} from '../src/index.js';
import {adminCleanupTick} from '../src/admin.js';

const key='pc_actions_fallback',path='/admin/api/pc-fallback';
async function fixture(t){
  const a=await startAdmin({listen:false});
  t.after(()=>a.close());
  a.env.PC_PROVIDER='on';
  let cookie='';
  a.call=(body,url=path,headers={})=>a.handle(new Request(a.base+url,{
    method:body?'POST':'GET',headers:{cookie,'x-admin':'1','content-type':'application/json',...headers},
    body:JSON.stringify(body)
  }));
  a.login=async()=>{
    const r=await a.call({passcode:a.passcode,password:a.password},'/admin/login');
    assert.equal(r.status,200);cookie=r.headers.get('set-cookie').split(';')[0];
  };
  return a;
}

test('fallback: session and CSRF required; PC control independent of inbox',async t=>{
  const a=await fixture(t);
  assert.equal((await a.call()).status,401);
  assert.equal((await a.call({enabled:false})).status,401);
  await a.login();
  assert.equal((await a.call({enabled:false},path,{'x-admin':'0'})).status,400);
  const page=await (await a.call(undefined,'/admin/maintenance')).text();
  assert.match(page,/id="pcFallback"/);assert.match(page,/use Actions minutes/);
  assert.doesNotMatch(page,/id="pcInbox"/);
  delete a.env.PC_PROVIDER;
  assert.equal((await a.call()).status,404);
  assert.doesNotMatch(await (await a.call(undefined,'/admin/all')).text(),/id="pcFallback"/);
});

test('fallback: missing is OFF; no early enable; disable persists across reload',async t=>{
  const a=await fixture(t);await a.login();
  a.env.PC_FALLBACK_READY='on';
  const get=async()=> (await a.call()).json();
  assert.equal((await get()).enabled,false);
  assert.equal((await a.call({enabled:'false'})).status,400);
  const r=await a.call({enabled:true,confirm:'actions'});
  assert.equal(r.status,409);assert.match((await r.json()).error,/unavailable/);
  assert.ok(!a.m.has(key));
  a.m.set(key,JSON.stringify({enabled:true,updated_at:new Date(0).toISOString(),by:'admin'}));
  assert.equal((await get()).enabled,false);
  assert.equal((await a.call({enabled:false,by:'other'})).status,200);
  const p=await get();
  assert.ok(Date.parse(p.updated_at)>0);
  assert.deepEqual(JSON.parse(a.m.get(key)),{enabled:false,updated_at:p.updated_at,by:'admin'});
});

test('fallback: corrupt and failed reads refuse edits; write failure never reports success',async t=>{
  const a=await fixture(t);await a.login();
  const kv=a.env.STATE,get=kv.get;
  for(const raw of ['bad','{}','null',null]){
    kv.get=async(k,...args)=>{
      if(k!==key)return get(k,...args);
      if(raw===null)throw Error('private-detail');
      return raw;
    };
    const p=await (await a.call()).json();
    assert.equal(p.enabled,false);assert.match(p.error,/Cannot read/);
    assert.doesNotMatch(p.error,/private-detail/);
    assert.equal((await a.call({enabled:false})).status,409);
    assert.ok(!a.m.has(key));
  }
  kv.get=get;
  kv.put=async()=>{throw Error('private-detail');};
  assert.equal((await a.call({enabled:false})).status,503);
});

test('fallback: direct wake, handover, both slots and runner workflow alias stay closed',async t=>{
  const a=await fixture(t);await a.login();
  const e=a.env;e.RUNNER_WORKFLOW='custom.yml';e.ADMIN_DISABLE_WORKFLOW='custom.yml';
  a.m.set('admin_cleanup','{}');
  for(const raw of ['bad',JSON.stringify({enabled:true,updated_at:new Date(0).toISOString(),by:'admin'})]){
    a.m.set(key,raw);
    for(const action of ['wake','handover']){
      const r=await a.call({confirm:'handover'},'/admin/api/'+action);
      assert.equal((await r.json()).error.data.code,'PC_OFFLINE');
    }
    for(const slot of ['a','b']){
      assert.equal(await wake(e,slot),'error: PC offline');
      assert.equal(await wakePlan(e,e.GH_REPO,'custom.yml',slot),null);
    }
    assert.equal(await adminCleanupTick(e),'error: PC offline');
  }
  assert.ok(!a.outbound.some(x=>/dispatches|cancel/.test(x)));
});
