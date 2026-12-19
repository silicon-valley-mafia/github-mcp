import test from 'node:test';
import assert from 'node:assert/strict';
import {Script} from 'node:vm';
import {startAdmin,CANARY} from '../test-browser/click-all-server.mjs';
import {InboxControl,settings} from '../src/pc-inbox-control.js';
import {PcAuditInboxStore} from '../src/pc-audit-inbox.js';
import {InboxArchive} from '../src/pc-inbox-archive.js';
const sqlite=await import('node:sqlite').catch(()=>null);
const target={repo:'owner/private',branch:'main',auth:'pat',secret:'PC_INBOX_PAT_ARCHIVE'};
const config={days:7,targets:[target]};

async function setup(t) {
  const server=await startAdmin({listen:false});
  t.after(()=>server.close());
  const call=(path,body,cookie='',csrf=true)=>server.handle(new Request(server.base+path,{
    method:body?'POST':'GET',headers:{cookie,'content-type':'application/json',...(csrf?{'x-admin':'1'}:{})},
    body:body?JSON.stringify(body):undefined}));
  const login=await call('/admin/login',{passcode:server.passcode,password:server.password});
  assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const req=(body,c=cookie,csrf=true)=>call('/admin/api/pc-inbox',body,c,csrf);
  return {server,call,cookie,req};
}

test('dormancy, login, CSRF, unknown inbox and confirmation guard every mutation',async t=>{
  const {server,req,cookie,call}=await setup(t);
  assert.equal((await req()).status,404);
  assert.doesNotMatch(await (await call('/admin/maintenance')).text(),/id="pcInbox"/);
  server.enableInbox();
  assert.equal((await req(null,'')).status,401);
  const {box}=await (await req()).json();
  for(const action of ['now','save','reset','abandon']) {
    const body={action,box,settings:config};
    assert.equal((await req(body,'')).status,401);
    assert.equal((await req(body,cookie,false)).status,400);
    assert.equal((await req({...body,box:'other'})).status,400);
  }
  assert.equal((await req({action:'abandon',box})).status,409);
  assert.equal((await req({action:'save',box,settings:{days:7,targets:[{...target,secret:'not-a-reference'}]}})).status,400);
  assert.deepEqual(server.inboxCalls,[]);
});

test('owner page and API: independent controls, save/reset, recent events and redaction',async t=>{
  const {server,req,cookie,call}=await setup(t);server.enableInbox();
  for(const path of ['/admin/maintenance','/admin/all']) {
    const html=await (await call(path)).text();
    assert.match(html,/id="pcInbox"/);
    for(const id of ['ibSave','ibReset','ibNow','ibRefresh','ibAbandon'])assert.match(html,new RegExp(`id="${id}"`));
    for(const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g))new Script(m[1]);
  }
  const {box,sealed}=await (await req()).json();
  assert.equal((await req({box,action:'now'})).status,200);
  assert.equal((await req({box,action:'abandon',generation:sealed.generation,confirm:'ABANDON'})).status,200);
  const state=await (await call('/admin/api/state',null,cookie)).json();
  assert.ok(state.log.some(e=>e.what.includes('abandoned sealed batch; records retained')));
  assert.equal((await req({box,action:'save',settings:config})).status,200);
  assert.deepEqual((await (await req()).json()).settings,config);
  assert.equal((await req({box,action:'reset'})).status,200);
  const stub=server.env.PC_INBOX.get();
  const status=stub.ownerStatus();
  server.env.PC_CONNECTIONS=JSON.stringify({home:{principal:'a'.repeat(16),sha256:'c'.repeat(64)}});
  server.env.PC_INBOX.get=()=>({ownerStatus:()=>({...status,stream:'hidden-value',body:CANARY.main_pat,
    results:[{repo:'owner/private',result:CANARY.master_password}],error:CANARY.main_pat})});
  const text=await (await req()).text();
  for(const value of [...Object.values(CANARY),'hidden-value','home','a'.repeat(16)])assert.ok(!text.includes(value));
  assert.equal(JSON.parse(text).choices.length,2);
});

test('owner status keeps request_budget and checks the selected override against the current role',async t=>{
  const {server,req}=await setup(t);server.enableInbox();
  server.vars.set('PC_INBOX_REPO','fixture/next');
  const {box}=await (await req()).json();
  const stub=server.env.PC_INBOX.get();
  const status=stub.ownerStatus();
  server.env.PC_INBOX.get=()=>({ownerStatus:()=>({...status,settings:{days:7,targets:[{role:'pc_inbox',auth:'app'}]},
    results:[{repo:'fixture/old',result:'request_budget'}],error:'request_budget'})});
  const view=await (await req()).json();
  assert.equal(view.box,box);
  assert.equal(view.current,'fixture/next');
  assert.equal(view.access,'credential');
  assert.equal(view.error,'request_budget');
  assert.equal(view.results[0].result,'request_budget');
});

test('settings enforce age, target count, credential references and branch parser',()=>{
  assert.deepEqual(settings(config),config);
  const role={role:'pc_inbox',auth:'app',branch:'main'};
  assert.deepEqual(settings({days:7,targets:[role]}).targets,[role]);
  for(const item of [{...role,repo:'org/archive'},{...role,role:'other'}])
    assert.throws(()=>settings({days:7,targets:[item]}));
  assert.deepEqual(settings({days:0,targets:[{repo:'org/archive',auth:'app'}]}).targets[0],{repo:'org/archive',auth:'app',branch:'main'});
  for(const days of [-1,3651,1.1,'7',null])assert.throws(()=>settings({...config,days}));
  for(const targets of [[],[target,target],[{...target,auth:'app'}],[{...target,branch:'../other'}],
    [{...target,token:'value'}],[{...target,auth:'main'}],[{...target,secret:'GH_APP_PRIVATE_KEY'}]])
    assert.throws(()=>settings({days:7,targets}));
});

function fixture(t) {
  const db=new sqlite.DatabaseSync(':memory:');t.after(()=>db.close());
  const data=new Map();
  let alarm=null;
  const storage={sql:{exec(q,...args){const rows=db.prepare(q).all(...args);return {toArray:()=>rows};}},
    transactionSync(fn){db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}},
    get:k=>structuredClone(data.get(k)),put:(k,v)=>data.set(k,structuredClone(v)),delete:k=>data.delete(k),
    getAlarm:()=>alarm,setAlarm:ms=>{alarm=ms;},deleteAlarm:()=>{alarm=null;}};
  const env={PC_PROVIDER:'on',PC_AUDIT_INBOX:'on',PC_INBOX_ARCHIVE:'on',PC_INBOX_ARCHIVE_TARGETS:JSON.stringify([target]),
    PC_INBOX_PAT_ARCHIVE:'fixture-only'};
  const store=new PcAuditInboxStore(storage);
  const at=new Date().toISOString();
  const event={id:'a'.repeat(32),at,body:{at,conn:'b'.repeat(16),tool:'test',decision:'deny',code:'denied'}};
  return {storage,env,store,event,control:new InboxControl(storage,store,env)};
}
const check=(name,fn)=>test(name,{skip:!sqlite&&'requires node:sqlite'},fn);
check('post-commit alarm failure returns success, no false gap; private override survives restart',async t=>{
  const {storage,store,env,event,control}=fixture(t);
  const set=storage.setAlarm;storage.setAlarm=()=>{throw Error('schedule');};
  assert.ok((await control.submit(event)).ok);
  assert.equal(store.status().gap_count,0);
  assert.equal((await control.inspect()).error,'schedule_failed');
  storage.setAlarm=set;
  assert.ok((await control.change('save',{...config,days:2})).ok);
  const restarted=new InboxControl(storage,store,env);
  const s=await restarted.inspect();
  assert.equal(s.groups,1);assert.equal(s.rows,1);assert.equal(s.settings.days,2);assert.ok(s.conflict);
  assert.equal((await restarted.engine()).env.PC_INBOX_ARCHIVE_DAYS,2);
  assert.ok((await restarted.change('reset')).ok);
  assert.equal((await restarted.inspect()).settings.days,7);
  assert.ok((await restarted.change('now')).ok);
  assert.ok(storage.getAlarm()<=Date.now());
});
check('failed archive remains blocked when off; confirmed abandon clears only that seal',async t=>{
  const {storage,store,env,event,control}=fixture(t);
  await control.submit(event);await control.change('now');
  const archive=new InboxArchive(storage,store,env,async()=>Response.json({private:false}));
  await archive.alarm();
  const before=await control.inspect();
  assert.equal(before.error,'not_private');assert.equal(before.sealed.count,1);
  assert.deepEqual(before.sealed.repos,[target.repo]);assert.ok(before.sealed.created);
  const seal=JSON.parse(store.archiveSeal());
  const ack={stream:seal.stream,through:1,receipt:{first:1,last:1,sha256:seal.sha256}};
  const off=new InboxControl(storage,store,{...env,PC_INBOX_ARCHIVE:'off'});
  assert.equal((await off.inspect()).active,false);
  assert.equal((await off.change('now')).code,'disabled');
  assert.equal((await off.change('save',config)).code,'archive_pending');
  assert.equal((await off.change('reset')).code,'archive_pending');
  assert.equal(store.release(ack).code,'archive_pending');
  const confirmation={generation:before.sealed.generation,confirm:'ABANDON'};
  assert.equal((await off.change('abandon',{...confirmation,generation:'stale'})).code,'stale_seal');
  assert.equal((await off.change('abandon',{...confirmation,confirm:''})).code,'stale_seal');
  assert.ok((await off.change('abandon',confirmation)).ok);
  assert.equal(store.archiveSeal(),null);assert.equal(storage.getAlarm(),null);
  assert.equal(store.status().rows,1);assert.equal(store.status().released_through,0);
  assert.equal(store.peek().records[0].id,event.id);
  assert.equal((await off.change('abandon',confirmation)).code,'stale_seal');
  assert.equal(store.release(ack).released,1);
});
check('admin changes cannot race a live alarm',async t=>{
  const {control}=fixture(t);
  let resolve;
  const held=control.exclusive(()=>new Promise(r=>{resolve=r;}));
  assert.equal((await control.change('abandon',{})).code,'busy');
  await assert.rejects(control.alarm(),/archive_busy/);
  resolve();await held;
  assert.equal((await control.inspect()).busy,false);
});
