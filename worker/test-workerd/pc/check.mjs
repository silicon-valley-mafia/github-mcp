import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { connectPC } from '../../../runner/pc-connector.mjs';
import { pcTransport, PC } from '../../../runner/pc-transport.mjs';

const origin = 'http://127.0.0.1:8798';
const children = new Set();
const mode = process.argv[2];
if (process.send) {
  process.on('disconnect', () => process.exit(1));
  // Observe the actual wire response and close code; no synthetic messages.
  class ObservedSocket extends WebSocket {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({data}) => {
        const m = JSON.parse(data);
        if (m.type === 'registered') process.send(['registered',m.connection_id,m.boot_id,m.generation]);
      });
      this.addEventListener('close', e => process.send(['close',e.code]));
    }
  }
  const transport = pcTransport({ MCP_PC_URL: origin, MCP_PC_CONNECTION_ID: 'home',
    MCP_PC_TOKEN: process.env.MCP_PC_TOKEN, MCP_PC_TRANSPORT: mode }, undefined, ObservedSocket);
  assert.equal(transport.mode,mode);
  if (mode === 'http') {
    const send = transport.send;
    transport.send = async (...args) => {
      const m = await send(...args);
      if (m.type === 'registered') process.send(['registered',m.connection_id,m.boot_id,m.generation]);
      return m;
    };
  }
  const client = connectPC({transport, execute: async ({id,method,params}) => {
    const result = method === 'tools/list' ? {tools:[{name:'server_info',description:mode,inputSchema:{type:'object'}}]}
      : {content:[{type:'text',text:`${mode}:${process.pid}:${params.name}:${params.arguments.nonce}`}]};
    return {jsonrpc:'2.0',id,result};
  }});
  await client.done.catch(e => process.send(['end',e.code]));
} else {
  try { await main(); } finally { for (const child of children) child.kill('SIGKILL'); }
}

async function start(mode) {
  const p = fork(new URL(import.meta.url),[mode]);
  children.add(p);
  p.messages = [];
  p.on('message', m => p.messages.push(m));
  p.on('exit', () => children.delete(p));
  await until(() => p.messages.length || !children.has(p));
  assert.equal(p.messages[0]?.[0],'registered',JSON.stringify(p.messages));
  p.identity = p.messages[0].slice(1);
  assert.equal(p.identity[0],'home'); assert.equal(p.identity[2],1);
  return p;
}
async function until(ok) {
  const end = Date.now()+15000;
  while (!(await ok())) { assert.ok(Date.now()<end,'event timed out'); await wait(50); }
}
async function kill(p) {
  const exited = once(p,'exit');
  assert.ok(p.kill('SIGKILL'));
  assert.equal((await exited)[1],'SIGKILL');
}
async function rpc(method='tools/call') {
  const id = crypto.randomUUID();
  const params = method === 'tools/list' ? {} : {name:'server_info',arguments:{nonce:id}};
  const response = await fetch(origin+'/mcp',{method:'POST',signal:AbortSignal.timeout(10000),
    headers:{authorization:'Bearer '+process.env.MCP_KEY,'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id,method,params})});
  assert.equal(response.status,200);
  const msg = await response.json();
  assert.equal(msg.id,id); assert.equal(msg.jsonrpc,'2.0'); return msg;
}
async function call(mode,p) {
  const msg = await rpc();
  assert.deepEqual(msg.result?.content,[{type:'text',text:`${mode}:${p.pid}:server_info:${msg.id}`}],JSON.stringify(msg));
}
async function observe() {
  return (await fetch(origin+'/observe',{signal:AbortSignal.timeout(5000)})).json();
}
async function check(name,fn) {
  const t = performance.now();
  const result = await fn();
  const state = await observe();
  console.log(`W1 PASS ${name} ms=${Math.round(performance.now()-t)} instance=${state.instance} SQL_rowsWritten_cumulative=${state.writes ?? 'unavailable'}`);
  return result;
}
async function main() {
  for (const mode of ['ws','http']) {
    const p = await check(mode+' register',()=>start(mode));
    await check(mode+' tools/list',async()=>{
      const msg = await rpc('tools/list');
      assert.equal(msg.result?.tools.find(t=>t.name==='server_info')?.description,mode,JSON.stringify(msg));
    });
    await check(mode+' tools/call',()=>call(mode,p));
    if (mode === 'ws') {
      const before = await observe();
      assert.deepEqual(before.attachment,p.identity);
      await check('ws idle wake and attachment',async()=>{
        await wait(16000); // no status requests during idle; the MCP call must wake the object
        await call(mode,p);
        const after = await observe();
        assert.notEqual(after.instance,before.instance,'no DO reconstruction observed');
        assert.deepEqual(after.attachment,p.identity);
        assert.equal(p.messages.length,1,'unexpected reconnect');
      });
      const replacement = await check('ws replacement 4409',async()=>{
        const next = await start(mode);
        await until(()=>p.messages.some(([type])=>type==='end'));
        assert.deepEqual(p.messages.slice(1),[['close',4409],['end','PC_STALE']]);
        assert.notEqual(next.identity[1],p.identity[1]);
        await call(mode,next); return next;
      });
      await check('ws kill -> PC_OFFLINE',async()=>{
        await kill(replacement);
        await until(async () => (await observe()).attachment === null);
        assert.equal((await rpc()).error?.data?.code,'PC_OFFLINE');
      });
    } else {
      await check('http kill + lease expiry -> PC_OFFLINE',async()=>{
        await kill(p); await wait(PC.leaseMs+1500);
        assert.equal((await rpc()).error?.data?.code,'PC_OFFLINE');
      });
    }
  }
}
