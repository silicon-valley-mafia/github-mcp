import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {connectPC} from '../pc-connector.mjs';
import {PC,pcTransport,sameOwner} from '../pc-transport.mjs';

const env={MCP_PC_URL:'https://worker.invalid',MCP_PC_CONNECTION_ID:'fixture',MCP_PC_TOKEN:'x'.repeat(40)};
const call=id=>({type:'call',call_id:'call-'+id,request:{jsonrpc:'2.0',id,method:'ping'}});
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const held=signal=>new Promise((_,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
function fixture(poll) {
  const events=[];let owner;
  const transport=pcTransport(env,async(url,{body,headers,signal,redirect})=>{
    assert.equal(url,'https://worker.invalid/pc/connect');assert.equal(redirect,'error');
    assert.equal(headers.authorization,'Bearer '+env.MCP_PC_TOKEN);
    const m=JSON.parse(body);events.push({...m,time:performance.now()});
    const {v,connection_id,boot_id,generation}=m,id={v,connection_id,boot_id,generation};
    const stale=()=>Response.json({code:'PC_STALE'},{status:409});
    if(m.type==='register') {
      if(owner && (owner.boot_id!==boot_id||generation<owner.generation))return stale();
      owner=id;return Response.json({...id,type:'registered'});
    }
    if(!sameOwner(id,owner))return stale();
    if(m.type==='poll')return Response.json({...id,...await poll(m,signal)});
    if(m.type==='unregister')owner=null;
    return Response.json({...id,type:'ack'});
  });
  return {transport,events,owner:()=>owner};
}
async function until(fn){for(let i=0;i<500;i++){if(fn())return;await wait(10);}assert.fail('fixture timed out');}

test('pc-connect: reject invalid origins, credentials and HTTP conflict',()=>{
  for(const patch of [{MCP_PC_URL:'http://worker.invalid'},{MCP_PC_URL:'https://name@worker.invalid'},
    {MCP_PC_URL:'https://worker.invalid/path'},{MCP_PC_TOKEN:''},{MCP_HTTP_PORT:'0'},{MCP_PC_CONNECTION_ID:'a/b'}])
    assert.throws(()=>pcTransport({...env,...patch}),{code:'PC_CONFIG'});
  assert.equal(PC.heartbeatMs,15000);assert.equal(PC.leaseMs,60000);
});
test('pc-connect: heartbeat continues across held work, draining refuses raced call before unregister',async t=>{
  const release=deferred(),race=deferred();let polls=0,runs=0;
  const f=fixture((m,s)=>++polls===1?call(1):polls===2?race.promise:held(s));
  const c=connectPC({transport:f.transport,heartbeatMs:25,execute:async r=>{runs++;await release.promise;return {...r,result:{}};}});
  t.after(()=>{release.resolve();race.resolve(call(2));return c.stop();});
  const beats=()=>f.events.filter(e=>e.type==='heartbeat');
  await until(()=>beats().length>=2 && polls===2);assert.ok(beats()[1].time-beats()[0].time>=15);
  const done=c.stop();race.resolve(call(2));await until(()=>f.events.some(e=>e.code==='PC_DRAINING'));
  assert.ok(f.owner());assert.equal(runs,1);release.resolve();await done;
  assert.deepEqual(f.events.filter(e=>e.type==='reply').map(e=>e.call_id),['call-2','call-1']);
  assert.equal(f.events.at(-1).type,'unregister');assert.equal(f.owner(),null);
});
test('pc-connect: dropped poll backs off, fences old registration, unregister and replies',async t=>{
  const release=deferred();let polls=0;
  const f=fixture((m,s)=>{
    if(++polls===1)return call(1);
    if(polls===2)throw Error('offline');
    return held(s);
  });
  const c=connectPC({transport:f.transport,baseMs:50,execute:async r=>{await release.promise;return r;}});
  t.after(()=>{release.resolve();return c.stop();});
  await until(()=>polls===2);const old=f.owner();release.resolve();await until(()=>polls===3);
  const regs=f.events.filter(e=>e.type==='register');assert.ok(regs[1].time-regs[0].time>=40);
  assert.equal(f.owner().generation,old.generation+1);assert.equal(f.owner().boot_id,old.boot_id);
  assert.ok(!f.events.some(e=>e.type==='reply'));
  for(const type of ['register','heartbeat','unregister','reply'])await assert.rejects(f.transport.send(old,type),{code:'PC_STALE'});
  assert.equal(f.owner().generation,2);await c.stop();
});
test('pc-connect: stale call never reaches handler; auth refusal never retries',async()=>{
  let runs=0;
  const f=fixture(()=>({...call(1),generation:0}));
  await assert.rejects(connectPC({transport:f.transport,execute:()=>runs++}).done,{code:'PC_STALE'});
  assert.equal(runs,0);
  const transport=pcTransport(env,async()=>new Response(null,{status:403}));
  await assert.rejects(connectPC({transport}).done,{code:'PC_AUTH'});
});
