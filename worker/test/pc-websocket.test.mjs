import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {PcHub,pcConnect} from '../src/pc-provider.js';

const sqlite=await import('node:sqlite').catch(()=>null);
const owner={v:1,boot_id:randomUUID(),generation:1,connection_id:'pc_A'};
const token='only-a-fixture-'.repeat(3);
const config={PC_PROVIDER:'on',PC_CONNECTIONS:JSON.stringify({pc_A:{principal:'1'.repeat(16),
  sha256:createHash('sha256').update(token).digest('hex')}})};
const headers={Upgrade:'websocket',Authorization:`Bearer ${token}`,'X-PC-Connection-ID':'pc_A'};
const upgrade=(h={},suffix='')=>new Request('https://worker.test/pc/connect'+suffix,{headers:{...headers,...h}});
const code=async p=>(await (await p).json()).error.data.code;
const ping='{"t":"ping"}',pong='{"t":"pong"}';
const rpc=id=>({jsonrpc:'2.0',id,method:'tools/call',params:{name:'server_info',arguments:{}}});
const frame=(type,extra={})=>JSON.stringify({...owner,type,...extra});

test('pc-ws rejects wrong token, ID, query or subprotocol before DO access',async()=>{
  let touched=0;
  const env={...config,get PC_HUB(){touched++;throw Error();}};
  for(const [req,status] of [[upgrade({Authorization:'Bearer invalid'}),401],
    [upgrade({Authorization:'Bearer '+'x'.repeat(32)}),403],
    [upgrade({'X-PC-Connection-ID':'pc_B'}),403],[upgrade({'X-PC-Connection-ID':''}),400],
    [upgrade({'Sec-WebSocket-Protocol':'other'}),400],[upgrade({},'?x=y'),400]]) {
    assert.equal((await pcConnect(req,env)).status,status);
  }
  assert.equal(touched,0);
});
test('pc-ws authenticates upgrade and passes only connection ID and Upgrade',async()=>{
  let seen;
  const env={...config,PC_HUB:{idFromName:s=>s,get:id=>({fetch(url,init){
    seen={id,url,init};return new Response('fixture');
  }})}};
  assert.equal(await (await pcConnect(upgrade({'x-other':'not forwarded'}),env)).text(),'fixture');
  assert.deepEqual(seen,{id:'pc_A',url:'https://pc.internal/socket',init:{method:'GET',
    headers:{Upgrade:'websocket','X-PC-Connection-ID':'pc_A'}}});
});
test('pc-ws fallback HTTP POST needs no WebSocket global',async()=>{
  const prior=Object.getOwnPropertyDescriptor(globalThis,'WebSocket');
  try {
    Object.defineProperty(globalThis,'WebSocket',{value:undefined,configurable:true});
    const env={...config,PC_HUB:{idFromName:s=>s,get:()=>({fetch(url,init){
      assert.equal(init.method,'POST');assert.equal(url,'https://pc.internal/connect');
      return Response.json({...owner,type:'registered'});
    }})}};
    const r=await pcConnect(new Request('https://worker.test/pc/connect',{method:'POST',
      headers:{authorization:headers.Authorization,'content-type':'application/json'},body:frame('register')}),env);
    assert.deepEqual(await r.json(),{...owner,type:'registered'});
  } finally {
    if(prior)Object.defineProperty(globalThis,'WebSocket',prior);else delete globalThis.WebSocket;
  }
});

class Socket {
  readyState=1;
  frames=[];
  serializeAttachment(a){this.data=structuredClone(a);}
  deserializeAttachment(){return structuredClone(this.data);}
  close(code,reason){this.readyState=3;this.code=code;this.reason=reason;}
  send(text){assert.equal(this.readyState,1);this.frames.push(JSON.parse(text));}
}
function fixture(t,env={}) {
  const original=globalThis.WebSocketRequestResponsePair;
  globalThis.WebSocketRequestResponsePair=class {constructor(request,response){Object.assign(this,{request,response});}};
  const db=new sqlite.DatabaseSync(':memory:'), sockets=[],events=[];
  let hub,now=100000,next=null,alarmWrites=0,auto;
  const storage={
    sql:{exec(q,...args){const rows=db.prepare(q).all(...args);return {toArray:()=>rows};}},
    transactionSync(fn){db.exec('BEGIN');try{fn();db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}},
    async setAlarm(time){next=time;alarmWrites++;},
    async deleteAlarm(){next=null;}
  };
  const ctx={storage,acceptWebSocket(ws){sockets.push(ws);},getWebSockets:()=>sockets.filter(s=>s.readyState===1),
    setWebSocketAutoResponse(pair){auto=pair;},getWebSocketAutoResponseTimestamp:ws=>ws.at,
    waitUntil:p=>events.push(p)};
  function reopen() {
    if(hub)for(const c of hub.calls.values())clearTimeout(c.timer);
    hub=new PcHub(ctx,{PC_CALL_TIMEOUT_S:'5',...env});hub.now=()=>now;
  }
  reopen();
  t.after(async()=>{
    for(const ws of ctx.getWebSockets())hub.webSocketClose(ws);
    await Promise.all(events);db.close();
    if(original)globalThis.WebSocketRequestResponsePair=original;else delete globalThis.WebSocketRequestResponsePair;
  });
  function open(register=true,extra={}) {
    const ws=new Socket();hub.accept(ws,owner.connection_id);
    if(register)hub.webSocketMessage(ws,frame('register',extra));
    return ws;
  }
  return {open,reopen,get hub(){return hub;},get next(){return next;},get writes(){return alarmWrites;},
    changes:()=>db.prepare('SELECT total_changes() n').get().n,
    advance(ms){now+=ms;},async alarm(){assert.equal(next,now);next=null;await hub.alarm();},
    ping(ws){assert.equal(auto.request,ping);assert.equal(auto.response,pong);ws.at=new Date(now);},
    send:(ws,type,extra)=>hub.webSocketMessage(ws,frame(type,extra)),
    call:(id=1)=>hub.admit({connection_id:'pc_A',request:rpc(id)}),
    http:(type,extra)=>hub.fetch(new Request('https://pc.internal/connect',{method:'POST',body:frame(type,extra)}))};
}
const check=(name,fn)=>test('pc-ws '+name,{skip:!sqlite&&'requires node:sqlite',timeout:15000},t=>fn(fixture(t)));
test('pc-ws inbox: explicit negotiation, wake, hash fence, replay and stale socket',{skip:!sqlite},async t=>{
  let through=0,reads=0;
  const record={seq:1,id:'1'.repeat(32),at:'2026-12-19T00:00:00.000Z',body:{code:'PC_BUSY'}};
  const box={peek(){reads++;return {stream:'a'.repeat(32),records:through?[]:[record],more:false,released_through:through};},
    status(){return {stream:'a'.repeat(32),released_through:through};},
    release(a){through=a.through;return {ok:true,released:1};}};
  const f=fixture(t,{PC_PROVIDER:'on',PC_AUDIT_INBOX:'on',PC_INBOX:{idFromName:s=>s,get:()=>box}});
  const legacy=f.open();
  assert.deepEqual(legacy.frames,[{...owner,type:'registered'}]);
  await f.send(legacy,'inbox_fetch');
  assert.equal(legacy.frames.at(-1).code,'PC_BAD_REQUEST');assert.equal(reads,0);
  const cap={generation:2,capabilities:['v1.1']};
  const ws=f.open(true,cap);
  assert.deepEqual(ws.frames,[{...owner,...cap,type:'registered'}]);
  const send=(type,fields)=>f.send(ws,type,{generation:2,...fields});
  await send('inbox_fetch');
  assert.deepEqual(ws.frames.at(-1).records,[record]);
  f.reopen();
  const receipt_hash=createHash('sha256').update(JSON.stringify(record)+'\n').digest('hex');
  await send('inbox_release',{through_seq:1,receipt_hash:'0'.repeat(64)});
  assert.equal(ws.frames.at(-1).code,'PC_BAD_REQUEST');assert.equal(through,0);
  for(const n of [1,0]) {
    await send('inbox_release',{through_seq:1,receipt_hash});
    assert.equal(ws.frames.at(-1).released,n);
  }
  await send('inbox_fetch');assert.deepEqual(ws.frames.at(-1).records,[]);
  f.open(true,{generation:3});
  await send('inbox_fetch');assert.equal(reads,2);assert.equal(ws.code,4409);
});
check('register first, 10 s limit, text, ID, version and no polls',async f=>{
  for(const raw of [ping,'[]','{',new Uint8Array(2),frame('heartbeat',{draining:true}),
    frame('register',{connection_id:'pc_B'}),frame('register',{v:2})]) {
    const ws=f.open(false);f.hub.webSocketMessage(ws,raw);assert.equal(ws.code,4400);
    if(typeof raw==='string' && raw.includes('"v":2'))assert.equal(ws.reason,'PC_BAD_VERSION');
  }
  const late=f.open(false);f.advance(10000);f.send(late,'register');assert.equal(late.code,4400);
  assert.equal(f.next,null);
  const ws=f.open(false);assert.equal(await code(f.call()),'PC_OFFLINE');
  f.send(ws,'register');assert.deepEqual(ws.frames,[{...owner,type:'registered'}]);
  f.send(ws,'poll');assert.equal(ws.code,4400);
});
check('16 pushed calls, 17th busy, strict IDs, out-of-order replies and late discard',async f=>{
  const ws=f.open(),calls=Array.from({length:16},(_,i)=>f.call(i));
  assert.equal(await code(f.call()),'PC_BUSY');assert.equal(ws.frames.length,17);
  const pushed=ws.frames.slice(1);
  assert.equal(new Set(pushed.map(m=>m.call_id)).size,16);
  for(let i=15;i>=0;i--) {
    const msg=pushed[i];assert.deepEqual(msg.request,rpc(i));
    const response={jsonrpc:'2.0',id:i,result:{i}};
    f.send(ws,'reply',{call_id:msg.call_id,response});
    assert.deepEqual(await (await calls[i]).json(),response);
    assert.deepEqual(ws.frames.at(-1),{...owner,type:'ack'});
  }
  f.send(ws,'reply',{call_id:pushed[0].call_id,code:'PC_BUSY'});
  assert.deepEqual(ws.frames.at(-1),{ack:true,discarded:true});
});
check('replacement closes 4409, ignores stale replies and delayed close',async f=>{
  const a=f.open(),old=f.call(),b=f.open(true,{generation:2});
  assert.equal(a.code,4409);assert.equal(await code(old),'OUTCOME_UNKNOWN');
  const current=f.call('new'),call_id=b.frames.at(-1).call_id;
  f.send(a,'reply',{call_id,code:'PC_BUSY'});f.hub.webSocketClose(a);
  assert.equal(f.hub.calls.size,1);
  f.send(b,'reply',{generation:2,call_id,code:'PC_DRAINING'});
  assert.equal(await code(current),'PC_DRAINING');
  assert.equal(f.open(true,{boot_id:randomUUID()}).code,4409);
});
check('drain persists across wake; unregister acknowledges before 1000',async f=>{
  const ws=f.open();f.send(ws,'heartbeat',{draining:true});f.reopen();
  assert.equal(await code(f.call()),'PC_DRAINING');
  f.send(ws,'unregister');assert.equal(ws.code,1000);assert.equal(ws.frames.at(-1).type,'ack');
  assert.equal(f.next,null);assert.equal(await code(f.call()),'PC_OFFLINE');
});
check('half-open alarm closes 4503 and permits same-boot N+1, never replays',async f=>{
  const ws=f.open();f.advance(30000);f.ping(ws);f.advance(30000);await f.alarm();
  const p=f.call();f.advance(60000);await f.alarm();
  assert.equal(ws.code,4503);assert.equal(f.next,null);assert.equal(await code(p),'OUTCOME_UNKNOWN');
  assert.equal(f.open().code,4409);
  const b=f.open(true,{generation:2});assert.equal(b.frames.length,1);assert.equal(b.frames[0].type,'registered');
});
check('reconstruct socket and outstanding IDs from attachment and SQLite after wake',async f=>{
  const ws=f.open();f.advance(50000);f.ping(ws);f.advance(20000);f.reopen();
  const result=f.call('7'),msg=ws.frames.at(-1);
  f.send(ws,'reply',{call_id:msg.call_id,response:{jsonrpc:'2.0',id:'7',result:{ok:true}}});
  assert.equal((await (await result).json()).result.ok,true);
  f.call(9);const sent=ws.frames.at(-1);f.reopen();
  assert.equal(f.hub.calls.size,1);assert.equal(f.hub.calls.get(sent.call_id).id,9);
  assert.equal(ws.frames.filter(m=>m.type==='call').length,2);
  f.send(ws,'reply',{call_id:sent.call_id,code:'PC_BUSY'});
  assert.equal(ws.frames.at(-1).type,'ack');assert.equal(f.hub.calls.size,0);
});
check('5 s deadline independent of liveness; close during call is unknown',async f=>{
  const ws=f.open(),p=f.call();f.advance(5000);f.hub.sweep();
  assert.equal(await code(p),'OUTCOME_UNKNOWN');assert.equal(ws.readyState,1);
  const q=f.call();ws.readyState=3;f.hub.webSocketClose(ws);
  assert.equal(await code(q),'OUTCOME_UNKNOWN');assert.equal(f.next,null);
});
check('HTTP and WebSocket share a high-water mark and never mix transports',async f=>{
  const ws=f.open();assert.equal((await f.http('poll')).status,409);
  assert.equal((await f.http('register',{generation:2})).status,200);assert.equal(ws.code,4409);
  const p=f.call(),r=await (await f.http('poll',{generation:2})).json();
  assert.equal(r.type,'call');
  const b=f.open(true,{generation:3});assert.equal(b.frames[0].type,'registered');
  assert.equal(await code(p),'OUTCOME_UNKNOWN');
  assert.equal((await f.http('unregister',{generation:2})).status,409);
});
check('idle hour: 120 auto-pongs, 60 alarms, zero application row changes',async f=>{
  assert.equal(f.next,null);const ws=f.open(),initial=f.changes(),writes=f.writes;
  for(let i=0;i<60;i++) {
    f.advance(30000);f.ping(ws);f.advance(30000);f.ping(ws);
    f.reopen();await f.alarm();
  }
  assert.equal(f.changes()-initial,0);assert.equal(f.writes-writes,60);
  assert.equal(ws.frames.length,1);assert.equal(ws.readyState,1);
  f.send(ws,'unregister');assert.equal(f.next,null);
  await f.hub.alarm();assert.equal(f.next,null);
});
