import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import http from 'node:http';
import {setTimeout as wait} from 'node:timers/promises';
import {pcTransport,PC} from '../pc-transport.mjs';
import {connectPC} from '../pc-connector.mjs';

const env={MCP_PC_CONNECTION_ID:'fixture',MCP_PC_TOKEN:'x'.repeat(40),MCP_PC_URL:'https://fixture.invalid'};
const call=id=>({type:'call',call_id:`req-${id}`,request:{jsonrpc:'2.0',id,method:'ping'}});
const ok=({id})=>({id,jsonrpc:'2.0',result:{}});
const held=signal=>new Promise((_,reject)=>{
  if(signal.aborted)reject(signal.reason);
  else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
});
async function until(fn){for(let i=0;i<500;i++){if(fn())return;await wait(10);}assert.fail('fixture timed out');}
function start(t,respond,execute=ok) {
  const events=[];
  const transport=pcTransport(env,async(_,{body,signal})=>{
    const m=JSON.parse(body),{v,boot_id,connection_id,generation}=m;
    events.push(m);
    const answer=await respond(m,signal);
    if(answer instanceof Response)return answer;
    return Response.json({v,boot_id,connection_id,generation,type:m.type==='register'?'registered':'ack',...answer});
  });
  const c=connectPC({transport,execute,heartbeatMs:50,baseMs:30000});
  c.done.catch(()=>{});t.after(()=>c.stop());
  return {events,c};
}
for(const op of ['poll','heartbeat','reply'])test(`pc-connect v1: asleep beyond lease during ${op}, renew same boot at N+1`,async t=>{
  let time=0,expires,issued=false;
  const {events,c}=start(t,(m,signal)=>{
    if(m.type==='register'){expires=time+PC.leaseMs;return;}
    if(m.generation===1 && m.type===op) {
      time+=PC.leaseMs+1;
      if(time>expires)return Response.json({code:'PC_OFFLINE',reregister:true},{status:503});
    }
    if(m.type==='poll') {
      if(op==='reply' && !issued){issued=true;return call(1);}
      return held(signal);
    }
  });
  await until(()=>events.some(m=>m.generation===2 && m.type==='poll'));
  const regs=events.filter(m=>m.type==='register');
  assert.deepEqual(regs.map(m=>m.generation),[1,2]);assert.equal(regs[0].boot_id,regs[1].boot_id);
  assert.equal(events.filter(m=>m.generation===1 && m.type===op).length,1);
  await c.stop();assert.equal(events.at(-1).generation,2);assert.equal(events.at(-1).type,'unregister');
});
test('pc-connect v1: displaced poll and discarded reply do not end registration',async t=>{
  let n=0,discarded=false;
  const {events,c}=start(t,(m,signal)=>{
    if(m.type==='poll') {
      if(++n===1)return new Response(null,{status:204});
      if(n===2)return call(1);
      if(n===3)return call(2);
      return held(signal);
    }
    if(m.type==='reply' && m.call_id==='req-1') {discarded=true;return Response.json({ack:true,discarded:true});}
  });
  await until(()=>discarded && events.some(m=>m.call_id==='req-2'));
  await c.stop();assert.equal(events.at(-1).type,'unregister');assert.ok(events.every(m=>m.generation===1));
  assert.deepEqual(events.filter(m=>m.type==='reply').map(m=>m.response.id),[1,2]);
});
test('pc-connect v1: seventeenth outstanding call is PC_BUSY and not executed',async t=>{
  let n=0,release;const gate=new Promise(r=>release=r),ran=[];
  const {events,c}=start(t,(m,signal)=>{
    if(m.type==='poll')return ++n<=17?call(n):held(signal);
  },async r=>{ran.push(r.id);await gate;return ok(r);});
  try {
    await until(()=>events.some(m=>m.call_id==='req-17'));
    assert.equal(events.find(m=>m.call_id==='req-17').code,'PC_BUSY');
    assert.deepEqual(ran,Array.from({length:16},(_,i)=>i+1));
  } finally {release();await c.stop();}
  assert.equal(events.filter(m=>m.response).length,16);
});
test('pc-connect v1: PC_BAD_VERSION prints one diagnostic and exits without retry',{timeout:30000},async t=>{
  let posts=0;
  const server=http.createServer((req,res)=>{
    req.resume();posts++;res.writeHead(400,{'content-type':'application/json'});
    res.end(JSON.stringify({code:'PC_BAD_VERSION',message:'Unsupported protocol version.\nUntrusted detail'}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const child=spawn(process.execPath,[fileURLToPath(new URL('../local.mjs',import.meta.url))],{
    env:{...process.env,...env,MCP_PC_URL:`http://127.0.0.1:${server.address().port}`,MCP_PC_CONNECT:'1',
      MCP_HTTP_PORT:'',MCP_GH_PAT:'fixture-only',ALLOWED_OWNERS:'probe',REMOTE_MCP_URL:'off',AUDIT_SINK:'off',
      MCP_AUDIT_DURABLE:'0',MCP_TAIL_DURABLE:'0',LOCAL_LOG_TAIL:'off'},timeout:20000,stdio:['ignore','pipe','pipe']});
  let err='',out='';child.stderr.on('data',s=>err+=s);child.stdout.on('data',s=>out+=s);
  const [status]=await once(child,'close');assert.equal(status,1,err);assert.equal(posts,1);assert.equal(out,'');
  assert.equal(err.split(/\r?\n/).filter(s=>s.endsWith('PC_BAD_VERSION')).length,1);
  assert.ok(!err.includes('Untrusted detail'));
});
