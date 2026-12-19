import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {connectPC} from '../pc-connector.mjs';
import {pcTransport,WS,sameOwner} from '../pc-transport.mjs';
const env={MCP_PC_URL:'https://fixture.invalid',MCP_PC_TOKEN:'x'.repeat(40),MCP_PC_CONNECTION_ID:'test'};
const ok=({id})=>({jsonrpc:'2.0',id,result:{}});
const call=id=>({type:'call',call_id:'c'+id,request:{jsonrpc:'2.0',method:'ping',id}});

// Model the hibernating server boundary. Only attachment, persistent owner and
// runtime auto-response timestamp survive wake; counts are fixture measurements.
function hub({early=false}={}) {
  const sockets=[],frames=[],db={writes:0},pulses=new Set();
  let time=0,alarms=0,pings=0;
  const timers={setTimeout,clearTimeout,setInterval(fn,ms){assert.equal(ms,30000);pulses.add(fn);return fn;},clearInterval(fn){pulses.delete(fn);}};
  function wake(ws) {
    const owner=JSON.parse(ws.attachment);
    return {push(m){assert.ok(sameOwner(owner,db.owner));ws.receive({...owner,...m});},
      alarm(){if(ws.readyState!==1)return;alarms++;if(time-ws.last>=90000)ws.remote(4503);}};
  }
  class Socket {
    readyState=1;bufferedAmount=0;
    constructor(url,{headers}) {
      this.url=url;this.headers=headers;sockets.push(this);queueMicrotask(()=>this.onopen());
    }
    receive(m){this.onmessage({data:JSON.stringify(m)});}
    remote(code){this.readyState=3;this.onclose({code});}
    close(code){this.closed=code;this.readyState=3;}
    send(text) {
      if(text===WS.ping && this.attachment){pings++;this.last=time;this.onmessage({data:WS.pong});return;}
      const m=JSON.parse(text);frames.push(m);
      if(!this.attachment) {
        if(m.type!=='register')return this.remote(4400);
        this.last=time;this.attachment=text;db.owner=m;db.writes++;
        this.receive({...m,...(early?call(99):{type:'registered'})});
      } else if(!sameOwner(db.owner,m))this.remote(4409);
      else if(m.type==='unregister'){db.owner=null;db.writes++;}
    }
  }
  const transport=pcTransport(env,undefined,Socket),open=transport.open;
  transport.open=(id,callbacks)=>open(id,{...callbacks,timers,now:()=>time});
  return {transport,frames,sockets,db,wake,step(ping=true){time+=30000;if(ping)for(const fn of pulses)fn();
    if(time%60000===0)for(const s of sockets)if(s.attachment&&s.readyState===1)wake(s).alarm();},
    stats:()=>({alarms,pings,writes:db.writes})};
}

test('pc-ws: auto chooses native WS, missing WebSocket falls back to HTTP, explicit modes validated',()=>{
  assert.equal(pcTransport(env,undefined,null).mode,'http');
  assert.equal(pcTransport(env,undefined,class {}).mode,'ws');
  assert.equal(pcTransport({...env,MCP_PC_TRANSPORT:'http'}).mode,'http');
  for(const mode of ['ws','invalid'])assert.throws(()=>pcTransport({...env,MCP_PC_TRANSPORT:mode},undefined,null),{code:'PC_CONFIG'});
});
test('pc-ws: register first, no work before registered, close 4400',async()=>{
  const h=hub({early:true});let ran=0;
  await assert.rejects(connectPC({transport:h.transport,execute:()=>ran++}).done,{code:'PC_PROTOCOL'});
  assert.equal(h.frames[0].type,'register');assert.equal(h.sockets[0].closed,4400);assert.equal(ran,0);
});
test('pc-ws: hibernation round trip, 120 auto pongs, 60 checks, zero idle data writes',async t=>{
  const h=hub(),c=connectPC({transport:h.transport,execute:ok});t.after(()=>c.stop());await tick();
  const ws=h.sockets[0];assert.equal(ws.url,'wss://fixture.invalid/pc/connect');
  assert.equal(ws.headers.Authorization,'Bearer '+env.MCP_PC_TOKEN);assert.equal(ws.headers['X-PC-Connection-ID'],'test');
  assert.equal(h.db.writes,1);for(let n=0;n<120;n++)h.step();
  assert.deepEqual(h.stats(),{alarms:60,pings:120,writes:1});assert.equal(h.frames.length,1);
  h.wake(ws).push(call(7));await tick();const m=h.frames.at(-1);
  assert.equal(m.type,'reply');assert.equal(m.call_id,'c7');assert.deepEqual(m.response,ok({id:7}));
  await c.stop();assert.equal(h.frames.at(-1).type,'unregister');assert.equal(ws.closed,1000);
  h.step();h.step();assert.equal(h.stats().alarms,60);
});
test('pc-ws: 17th call busy; stop drains accepted work and refuses raced push',async()=>{
  let release,runs=0;const gate=new Promise(r=>release=r),h=hub();
  const c=connectPC({transport:h.transport,execute:async r=>{runs++;await gate;return ok(r);}});await tick();
  const server=h.wake(h.sockets[0]);for(let i=1;i<=17;i++)server.push(call(i));
  assert.equal(h.frames.at(-1).code,'PC_BUSY');assert.equal(runs,16);
  const done=c.stop();assert.equal(h.frames.at(-1).draining,true);server.push(call(18));
  assert.equal(h.frames.at(-1).code,'PC_DRAINING');release();await done;
  assert.equal(h.frames.filter(m=>m.response).length,16);assert.equal(h.frames.at(-1).type,'unregister');
});
test('pc-ws: 4409 fences a delayed reply and ignores further frames',async()=>{
  let release,runs=0;const gate=new Promise(r=>release=r),h=hub();
  const c=connectPC({transport:h.transport,execute:async r=>{runs++;await gate;return ok(r);}});await tick();
  const ws=h.sockets[0];h.wake(ws).push(call(1));h.db.owner={...h.db.owner,generation:2};ws.remote(4409);
  ws.receive({...h.db.owner,...call(2)});release();await assert.rejects(c.done,{code:'PC_STALE'});
  assert.equal(runs,1);assert.equal(h.frames.length,1);assert.equal(h.sockets.length,1);
});
test('pc-ws: half-open alarm after missed pongs closes 4503 and registers N+1',async t=>{
  const h=hub(),c=connectPC({transport:h.transport,execute:ok});t.after(()=>c.stop());await tick();
  for(let i=0;i<4;i++)h.step(false);await tick();
  assert.equal(h.stats().alarms,2);assert.equal(h.sockets.length,2);assert.equal(h.frames[1].generation,2);
  assert.equal(h.frames[0].boot_id,h.frames[1].boot_id);h.wake(h.sockets[1]).push(call(8));await tick();
  assert.equal(h.frames.at(-1).response.id,8);
});
