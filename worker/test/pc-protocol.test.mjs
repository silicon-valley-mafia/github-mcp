import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {setImmediate as turn} from 'node:timers/promises';
import {PcHub,pcConnect,pcForward} from '../src/pc-provider.js';

const sqlite=await import('node:sqlite').catch(()=>null);
const token='only-a-fixture-'.repeat(3),principal='1'.repeat(16);
const who={v:1,boot_id:randomUUID(),generation:1,connection_id:'pc_A'};
const cfg={PC_PROVIDER:'on',PC_CONNECTIONS:JSON.stringify({pc_A:{principal,
  sha256:createHash('sha256').update(token).digest('hex')}})};
const rpc=(id=7)=>({jsonrpc:'2.0',method:'tools/call',params:{name:'server_info',arguments:{}},id});
const send=(env,msg,key=token)=>pcConnect(new Request('https://worker.test/pc/connect',{
  method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(msg)}),env);
const code=async p=>(await (await p).json()).error.data.code;
async function until(predicate) {
  const end=Date.now()+5000;
  while(!predicate()){assert.ok(Date.now()<end,'exchange did not reach expected state');await turn();}
}
function setup(t,settings={}) {
  const db=new sqlite.DatabaseSync(':memory:');
  const storage={
    sql:{exec(q,...args){const result=db.prepare(q).all(...args);return {toArray:()=>result};}},
    transactionSync(fn){db.exec('BEGIN');try{fn();db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}}
  };
  let now=1000000,hub;
  const env={...cfg,...settings,PC_HUB:{idFromName:s=>s,get(id){
    assert.equal(id,who.connection_id);
    return {fetch:(url,init)=>hub.fetch(new Request(url,init))};
  }}};
  const reopen=()=>{hub=new PcHub({storage},env);hub.now=()=>now;};
  reopen();
  t.after(()=>{hub.reset(new Response(null,{status:204}));db.close();});
  const post=(type,extra={})=>send(env,{...who,type,...extra});
  return {env,post,reopen,get hub(){return hub;},call:id=>pcForward(env,principal,rpc(id)),
    advance(ms){now+=ms;hub.sweep();}};
}
const check=(label,fn)=>test('pc-v1 '+label,{timeout:15000,skip:!sqlite&&'requires node:sqlite'},async t=>{
  const f=setup(t);
  assert.deepEqual(await (await f.post('register')).json(),{...who,type:'registered'});
  await fn(f);
});
const cap={capabilities:['v1.1']};
for(const scenario of ['noncontiguous','evicted'])test('inbox HTTP: refuses '+scenario+' proof',{skip:!sqlite},async t=>{
  let releases=0,checks=0;
  const stream='a'.repeat(32);
  const box={
    peek:({after})=>({stream,records:[{seq:after+1,id:(after+1).toString(16).padStart(32,'0'),
      at:'2026-12-19T00:00:00.000Z',body:{code:'PC_BUSY'}}],released_through:0,more:true}),
    status(){checks++;return {stream,released_through:0};},
    release(){releases++;return {ok:true,released:1};}
  };
  const f=setup(t,{PC_AUDIT_INBOX:'on',PC_INBOX:{idFromName:s=>s,get:()=>box}});
  await f.post('register',cap);
  const after=scenario==='evicted'?0:1;
  const page=await (await f.post('inbox_fetch',{after,limit:1})).json();
  const receipt_hash=createHash('sha256').update(JSON.stringify(page.records[0])+'\n').digest('hex');
  if(!after)for(let i=1;i<=16;i++)assert.equal((await f.post('inbox_fetch',{after:i,limit:1})).status,200);
  const denied=await f.post('inbox_release',{through_seq:after+1,receipt_hash});
  assert.equal((await denied.json()).code,'PC_BAD_REQUEST');
  assert.equal(checks,after?1:0);assert.equal(releases,0);
});
test('inbox HTTP: generation replacement during status prevents release',{skip:!sqlite},async t=>{
  const record={seq:1,id:'1'.repeat(32),at:'2026-12-19T00:00:00.000Z',body:{code:'PC_BUSY'}};
  let resume,releases=0;
  const box={peek:()=>({stream:'a'.repeat(32),records:[record],released_through:0,more:false}),
    status:()=>new Promise(resolve=>{resume=resolve;}),release(){releases++;}};
  const f=setup(t,{PC_AUDIT_INBOX:'on',PC_INBOX:{idFromName:s=>s,get:()=>box}});
  await f.post('register',cap);
  assert.equal((await f.post('inbox_fetch')).status,200);
  const receipt_hash=createHash('sha256').update(JSON.stringify(record)+'\n').digest('hex');
  const held=f.post('inbox_release',{through_seq:1,receipt_hash});
  await until(()=>resume);
  assert.equal((await (await f.post('inbox_fetch')).json()).code,'PC_BUSY');
  assert.equal((await f.post('register',{...cap,generation:2})).status,200);
  resume({stream:'a'.repeat(32),released_through:0});
  assert.equal((await held).status,409);
  assert.equal(releases,0);
});
test('inbox HTTP: disabled and legacy registrations never look up inbox',{skip:!sqlite},async t=>{
  for(const flags of [{},{PC_AUDIT_INBOX:'on',AUDIT:'off'},{PC_AUDIT_INBOX:'on'}]) {
    const f=setup(t,flags);
    let touches=0;
    Object.defineProperty(f.env,'PC_INBOX',{get(){touches++;throw Error();}});
    const legacy=flags.PC_AUDIT_INBOX && !flags.AUDIT;
    assert.deepEqual(await (await f.post('register',legacy?{}:cap)).json(),{...who,type:'registered'});
    assert.equal((await (await f.post('inbox_fetch')).json()).code,'PC_BAD_REQUEST');
    assert.equal(touches,0);
  }
});
test('inbox HTTP: real SQLite, bounded pages, exact receipt after wake and generation fencing',{skip:!sqlite},async t=>{
  const {PcAuditInboxStore}=await import('../src/pc-audit-inbox.js');
  const db=new sqlite.DatabaseSync(':memory:');t.after(()=>db.close());
  const store=new PcAuditInboxStore({sql:{exec(q,...args){const rows=db.prepare(q).all(...args);return {toArray:()=>rows};}},
    transactionSync(fn){db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}});
  const at='2026-12-19T00:00:00.000Z';
  for(let i=1;i<=130;i++) assert.equal(store.submit({at,id:i.toString(16).padStart(32,'0'),
    body:{at,conn:principal,decision:'deny',code:'denied',tool:'é'+i,path:'p'.repeat(1900)}}).seq,i);
  const names=[];
  const f=setup(t,{PC_AUDIT_INBOX:'on',PC_INBOX:{idFromName:s=>s,get:s=>{names.push(s);return store;}}});
  const rpc=async(type,data)=> (await f.post(type,data)).json();
  assert.deepEqual(await rpc('register',cap),{...who,...cap,type:'registered'});
  for(const opts of [{limit:0},{limit:129},{limit:1.2},{after:-1},{stream:'other'}])
    assert.equal((await rpc('inbox_fetch',opts)).code,'PC_BAD_REQUEST');
  assert.equal((await rpc('inbox_fetch',{generation:2})).code,'PC_STALE');
  assert.equal(names.length,0);
  const page=await rpc('inbox_fetch',{limit:128});
  assert.equal(page.type,'inbox');assert.ok(page.more && page.records.length<128);
  assert.ok(Buffer.byteLength(JSON.stringify(page.records))<=262144);
  const through_seq=page.records.at(-1).seq;
  const receipt_hash=createHash('sha256').update(page.records.map(r=>JSON.stringify(r)+'\n').join('')).digest('hex');
  const ack={through_seq,receipt_hash};
  f.reopen();
  for(const bad of [{...ack,through_seq:through_seq+1},{...ack,receipt_hash:'0'.repeat(64)}])
    assert.equal((await rpc('inbox_release',bad)).code,'PC_BAD_REQUEST');
  assert.equal(store.status().rows,130);
  for(const n of [through_seq,0])assert.equal((await rpc('inbox_release',ack)).released,n);
  const last=await rpc('inbox_fetch',{after:through_seq});
  assert.equal(last.records[0].seq,through_seq+1);assert.equal(last.more,false);
  assert.ok(names.every(s=>s==='pc:pc_A'));
  await rpc('register',{...cap,generation:2});
  assert.equal((await rpc('inbox_release',ack)).code,'PC_STALE');
  assert.equal((await rpc('inbox_release',{...ack,generation:2})).code,'PC_BAD_REQUEST');
  f.advance(60001);
  assert.equal((await rpc('inbox_fetch',{generation:2})).code,'PC_OFFLINE');
});
test('pc-v1 auth, version and malformed messages fail before object access',async()=>{
  let touches=0;
  const env={...cfg,get PC_HUB(){touches++;throw Error();}};
  const reg={...who,type:'register'};
  assert.equal((await send(env,reg,'bad')).status,401);
  assert.equal((await send(env,reg,'x'.repeat(32))).status,403);
  assert.equal((await send(env,{...reg,connection_id:'other'})).status,403);
  const wrong=await send(env,{...reg,v:2});
  assert.equal(wrong.status,400);
  assert.equal(await wrong.text(),'{"code":"PC_BAD_VERSION","message":"Expected PC protocol v1."}');
  for(const extra of [{generation:0},{generation:1.2},{boot_id:'BAD'},{type:'heartbeat'},
    {type:'poll',extra:true},{type:'reply',call_id:'1',response:{},code:'PC_BUSY'}])
    assert.equal((await send(env,{...reg,...extra})).status,400);
  assert.equal(touches,0);
});
test('pc-v1 nonrequests never enter dispatch',async()=>{
  for(const m of [[rpc()],{...rpc(),id:null},{...rpc(),id:1.5},{...rpc(),id:undefined},
    {...rpc(),result:{}},{...rpc(),error:{}},{...rpc(),method:'notifications/initialized'}])
    assert.equal(await code(pcForward(cfg,principal,m)),'PC_BAD_REQUEST');
});
check('heartbeat only renews a live owner; expiry survives reopen',async f=>{
  f.advance(59000);await f.post('register');f.advance(1000);f.reopen();
  for(const type of ['heartbeat','poll','reply']) {
    const r=await f.post(type,type==='heartbeat'?{draining:false}:type==='reply'?{call_id:'x',code:'PC_BUSY'}:{});
    assert.equal(r.status,503);assert.deepEqual(await r.json(),{code:'PC_OFFLINE',reregister:true});
  }
  assert.equal((await f.post('register')).status,409);
  assert.equal((await f.post('register',{generation:2})).status,200);
  f.advance(59000);assert.equal((await f.post('heartbeat',{generation:2,draining:false})).status,200);
  f.advance(2000);assert.equal((await f.post('unregister',{generation:2})).status,200);
});
check('competition, high-water mark, tombstone restart and 30-day cutoff',async f=>{
  const other={boot_id:randomUUID()};
  assert.equal((await f.post('register',{generation:17})).status,200);
  assert.equal((await f.post('register',other)).status,409);
  assert.equal((await f.post('unregister')).status,409);
  f.advance(60000);
  assert.equal((await f.post('register',other)).status,200);
  f.reopen();
  assert.equal((await f.post('unregister',other)).status,200);
  f.advance(30*86400000-1);
  assert.equal((await f.post('register',{generation:18})).status,409);
  f.advance(1);
  assert.equal((await f.post('register',{generation:18})).status,200);
});
check('second poll displaces first; superseded poll receives 409',async f=>{
  const first=f.post('poll');await until(()=>f.hub.poll);
  const second=f.post('poll');
  const r=await first;assert.equal(r.status,204);assert.equal(await r.text(),'');
  await f.post('register',{generation:2});
  assert.equal((await second).status,409);
  assert.equal((await f.post('reply',{call_id:'late',code:'PC_BUSY'})).status,409);
});
check('20 second idle deadline; a lost poll never redelivers',async f=>{
  const call=f.call();const first=await (await f.post('poll')).json();
  assert.equal(first.type,'call');assert.deepEqual(first.request,rpc());
  const next=f.post('poll');await until(()=>f.hub.poll);f.advance(20000);
  assert.equal((await (await next).json()).type,'idle');
  f.advance(40000);
  assert.equal(await code(call),'OUTCOME_UNKNOWN');
});
check('draining is sticky, permits replies and resets only on replacement',async f=>{
  const call=f.call('7'),msg=await (await f.post('poll')).json();
  await f.post('heartbeat',{draining:true});await f.post('heartbeat',{draining:false});await f.post('register');
  assert.equal(await code(f.call()),'PC_DRAINING');
  const response={jsonrpc:'2.0',id:'7',result:{ok:true}};
  const payload={call_id:msg.call_id,response};
  assert.equal((await f.post('reply',{...payload,response:{...response,id:7}})).status,400);
  assert.deepEqual(await (await f.post('reply',payload)).json(),{...who,type:'ack'});
  assert.deepEqual(await (await call).json(),response);
  for(const call_id of [msg.call_id,'unknown'])assert.equal(await (await f.post('reply',{...payload,call_id})).text(),'{"ack":true,"discarded":true}');
  await f.post('register',{generation:2});
  assert.equal(f.hub.owner.draining,false);
});
for(const end of ['unregister','register','expiry'])check(`${end}: delivered unknown, undelivered offline`,async f=>{
  const a=f.call();await until(()=>f.hub.calls.size===1);
  const b=f.call();await until(()=>f.hub.calls.size===2);await f.post('poll');
  if(end==='expiry')f.advance(60000);else await f.post(end,end==='register'?{generation:2}:{});
  assert.equal(await code(a),'OUTCOME_UNKNOWN');assert.equal(await code(b),'PC_OFFLINE');
});
check('16 outstanding, 17th busy, independent call IDs and out-of-order replies',async f=>{
  const pending=[];
  for(let i=1;i<=16;i++){pending.push(f.call(1));await until(()=>f.hub.calls.size===i);}
  assert.equal(await code(f.call(1)),'PC_BUSY');
  const ids=[];
  for(let i=0;i<16;i++)ids.push((await (await f.post('poll')).json()).call_id);
  assert.equal(new Set(ids).size,16);
  for(let i=15;i>=0;i--)await f.post('reply',{call_id:ids[i],response:{jsonrpc:'2.0',id:1,result:{i}}});
  for(let i=0;i<16;i++)assert.equal((await (await pending[i]).json()).result.i,i);
});
test('pc-v1 deadline bounds, late discard and connector outcome codes',{skip:!sqlite&&'requires node:sqlite'},async t=>{
  for(const [seconds,expected] of [[4,60],[5,5],[300,300],[301,60]]) {
    const f=setup(t,{PC_CALL_TIMEOUT_S:String(seconds)});
    assert.equal(f.hub.timeout,expected*1000);
    if(seconds!==5)continue;
    await f.post('register');
    const call=f.call(),id=(await (await f.post('poll')).json()).call_id;
    f.advance(5000);assert.equal(await code(call),'OUTCOME_UNKNOWN');
    assert.deepEqual(await (await f.post('reply',{call_id:id,code:'PC_BUSY'})).json(),{ack:true,discarded:true});
    for(const outcome of ['PC_BUSY','PC_BAD_REQUEST','PC_DRAINING','OUTCOME_UNKNOWN']) {
      const p=f.call(),msg=await (await f.post('poll')).json();
      await f.post('reply',{call_id:msg.call_id,code:outcome});assert.equal(await code(p),outcome);
    }
  }
});
check('UTF-8 envelope limit: 8 MiB accepted, one byte over rejected',async f=>{
  const msg={...who,type:'reply',call_id:'unknown',response:{jsonrpc:'2.0',id:1,result:{text:'é'}}};
  msg.response.result.text+='a'.repeat(8388608-Buffer.byteLength(JSON.stringify(msg)));
  assert.equal((await send(f.env,msg)).status,200);
  msg.response.result.text+='a';
  assert.equal((await send(f.env,msg)).status,400);
});
