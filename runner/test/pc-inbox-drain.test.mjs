import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {setImmediate as turn} from 'node:timers/promises';
import {openAuditGate} from '../pc-audit-gate.mjs';
import {openJournalConnection,journalAvailable} from '../journal-store.mjs';
import {bindFileRoot} from '../journal-file.mjs';
import {openFakeGithub,toFake} from './fake-github.mjs';
import {collectInbox,decodePage,preparePage} from '../pc-inbox.mjs';
import {connectPC} from '../pc-connector.mjs';
import {pcTransport} from '../pc-transport.mjs';
import {PcHub,pcConnect} from '../../worker/src/pc-provider.js';
import {PcAuditInboxStore} from '../../worker/src/pc-audit-inbox.js';

const check=(name,fn)=>test('PC inbox: '+name,{skip:!journalAvailable().ok&&'requires node:sqlite'},fn);
const at='2026-12-19T13:14:15.000Z',stream='c'.repeat(32);
const record=seq=>({body:{code:'PC_BUSY',decision:'offline',tool:'list_files',path:'é/雪/}],"',
  at,conn:'b'.repeat(16),n:8,level:1,at_least:true,last_at:at},at,id:seq.toString(16).padStart(32,'0'),seq});
const page=(records=[record(1)],released_through=0,more=false)=>({type:'inbox',stream,records,released_through,more});
const decode=(...args)=>decodePage(JSON.stringify(page(...args)));
const day='github-mcp-audit/2026-12/2026-12-19.jsonl';
const env={MCP_UPLOAD_BATCH_MIN_AGE_S:'0',MCP_PC_CONNECTION_ID:'home',MCP_PC_URL:'https://fixture.invalid',MCP_PC_TOKEN:'x'.repeat(40)};
const live=()=>true;
const ack=through_seq=>({type:'ack',released:1,through_seq});
function fixture(t,opts={}) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pc-inbox-')));
  const dir=path.join(root,'db'),destination=bindFileRoot(root);
  const start=()=>openAuditGate({dir,destination,env,autoStart:false,...opts});
  const f={root,dir,start};
  t.after(async()=>{await f.gate?.stop();fs.rmSync(root,{recursive:true,force:true,maxRetries:5});});
  return f;
}

check('v1.1 HTTP through the real hub: offline refusal reaches the file before release',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  function storage() {
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    return {sql:{exec(q,...args){const rows=db.prepare(q).all(...args);return {toArray:()=>rows};}},
      transactionSync(fn){db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}
        catch(e){db.exec('ROLLBACK');throw e;}}};
  }
  const box=new PcAuditInboxStore(storage(),{},()=>Date.parse(at)),r=record(1);
  assert.ok(box.archiveGap(3).ok);
  const {level,n,last_at,at_least,...body}=r.body;
  assert.ok(box.submit({id:r.id,at,body,n,at_least}).ok);
  const f=fixture(t),g=f.gate=f.start();
  const cfg={PC_PROVIDER:'on',PC_AUDIT_INBOX:'on',PC_CONNECTIONS:JSON.stringify({home:{
    principal:body.conn,sha256:createHash('sha256').update(env.MCP_PC_TOKEN).digest('hex')}}),
    PC_INBOX:{idFromName:s=>s,get:()=>box}};
  const hub=new PcHub({storage:storage()},cfg);
  cfg.PC_HUB={idFromName:s=>s,get:()=>({fetch:(url,init)=>hub.fetch(new Request(url,init))})};
  const seen=[];
  const transport=pcTransport(env,async(url,init)=>{
    const msg=JSON.parse(init.body);seen.push(msg.type);
    if(msg.type==='inbox_release') {
      assert.equal(box.status().rows,2);
      const [gap,event]=fs.readFileSync(path.join(f.root,day),'utf8').trim().split('\n').map(s=>JSON.parse(s));
      assert.equal(gap.decision,'gap');assert.equal(gap.count,3);
      assert.equal(gap.reasons.archive_failed.count,3);
      assert.equal(event.id,r.id);
    }
    return pcConnect(new Request(url,init),cfg);
  });
  const who={v:1,boot_id:crypto.randomUUID(),connection_id:'home',generation:1};
  const exchange=(type,data)=>transport.send(who,type,data);
  assert.deepEqual((await exchange('register',{capabilities:['v1.1']})).capabilities,['v1.1']);
  await collectInbox(exchange,g,live);
  assert.equal(box.status().rows,0);
  await collectInbox(exchange,g,live);
  assert.deepEqual(seen,['register','inbox_fetch','inbox_release','inbox_fetch']);
  await exchange('unregister');
});

check('changed destination: replay checks every mapped stream and an extended page adds only the suffix',async t=>{
  const f=fixture(t),g=f.gate=f.start();
  g.ingestInbox(decode());
  await g.stop();
  const other=path.join(f.root,'second');fs.mkdirSync(other);
  const next=f.gate=openAuditGate({dir:f.dir,destination:bindFileRoot(other),env,autoStart:false});
  const p=next.ingestInbox(decode([record(1),record(2)]));
  assert.equal(p.added,1);
  assert.equal(next.inboxPublished(p),false);
  await next.flush();
  assert.equal(next.inboxPublished(p),true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,day),'utf8')).id,record(1).id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(other,day),'utf8')).id,record(2).id);
});

test('HTTP rejects mismatched release echo, stale generation and unsolicited poll page',async()=>{
  const who={v:1,boot_id:crypto.randomUUID(),connection_id:'home',generation:1};
  for(const [type,reply,code] of [['inbox_release',ack(2),'PC_PROTOCOL'],
    ['inbox_fetch',{...page(),generation:2},'PC_STALE'],['poll',page(),'PC_PROTOCOL']]) {
    const transport=pcTransport(env,async()=>Response.json({...who,...reply}));
    await assert.rejects(transport.send(who,type,{through_seq:1}),{code});
  }
});

test('raw digest preserves received order, escaped Unicode, non-ASCII and final LF',()=>{
  const original=JSON.stringify(record(1)).replace('é','\\u00e9');
  const text=JSON.stringify(page()).replace(JSON.stringify(record(1)),original);
  const p=preparePage(decodePage(text),x=>x);
  assert.equal(p.hash,createHash('sha256').update(original+'\n').digest('hex'));
  assert.notEqual(p.hash,preparePage(decode(),x=>x).hash);
  assert.throws(()=>preparePage(decode([record(2)]),x=>x));
  assert.throws(()=>decodePage(JSON.stringify(page(Array.from({length:129},(_,i)=>record(i+1))))));
  assert.throws(()=>decodePage(JSON.stringify(page([],0,true))));
  assert.throws(()=>decodePage(JSON.stringify(page([{...record(1),body:{path:'x'.repeat(262144)}}]))));
});

check('crash after ingest, refetch after restart, publish once and recover lost release ack',async t=>{
  const f=fixture(t);
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {openAuditGate} from '${new URL('../pc-audit-gate.mjs',import.meta.url).href}';
    import {decodePage} from '${new URL('../pc-inbox.mjs',import.meta.url).href}';
    const gate=openAuditGate({dir:process.argv[1],destination:{kind:'file',path:process.argv[2]},env:{},autoStart:false});
    gate.ingestInbox(decodePage(process.argv[3]));
    process.exit(37);
  `,f.dir,f.root,JSON.stringify(page())],{encoding:'utf8'});
  assert.equal(child.status,37,child.stderr);
  const g=f.gate=f.start(), proof=g.ingestInbox(decode());
  assert.equal(proof.added,0);assert.equal(g.stats().backlog,1);
  assert.equal(g.inboxPublished(proof),false);
  let releases=0;
  const exchange=async(type,data)=>{
    if(type==='inbox_fetch')return decode();
    assert.equal(g.inboxPublished(proof),true);
    assert.equal(data.receipt_hash,proof.hash);
    if(++releases===1)throw Error('ack lost');
    return {...ack(1),released:0};
  };
  await assert.rejects(collectInbox(exchange,g,live),/ack lost/);
  assert.equal(g.stats().backlog,0);
  await collectInbox(exchange,g,live);
  assert.equal(releases,2);
  assert.throws(()=>g.ingestInbox(decode()));
  const lines=fs.readFileSync(path.join(f.root,day),'utf8').trim().split('\n');
  assert.equal(lines.length,1);
  const event=JSON.parse(lines[0]);
  assert.deepEqual([event.at,event.id,event.inbox_stream,event.inbox_seq,event.n,event.path],
    [at,record(1).id,stream,1,8,record(1).body.path]);
});

check('second row capacity failure rolls back records, mapping and watermark; replay mismatch is refused',async t=>{
  const f=fixture(t),g=f.gate=f.start(),db=openJournalConnection({dir:f.dir});
  try {
    db.stmt("UPDATE writer_capacity SET max_records=1 WHERE sink='audit'").run();
    assert.throws(()=>g.ingestInbox(decode([record(1),record(2)])));
    assert.equal(g.stats().backlog,0);
    assert.equal(db.stmt("SELECT last_seq FROM streams WHERE sink='audit'").get().last_seq,0);
    const p=g.ingestInbox(decode());assert.equal(p.added,1);
    assert.equal(db.stmt('SELECT taken FROM pc_inbox_sources').get().taken,1);
    assert.equal(db.stmt('SELECT local_seq FROM pc_inbox_map').get().local_seq,1);
    assert.throws(()=>g.ingestInbox(decode([{...record(1),id:record(2).id}])));
    assert.equal(g.inboxPublished(p),false);
  } finally {
    // Windows cannot unlink the spool while this separate connection is open.
    db.close();
  }
});

check('repository projection scrubs secrets and retains gap reason counts across pages',async t=>{
  const fake=openFakeGithub({token:'fixture-token-only',repos:{42:'owner/private'}});
  t.after(()=>fake.close());
  const f=fixture(t,{destination:{kind:'github',repo_id:42,full_name:'owner/private',branch:'ops/logs'},
    fetchImpl:toFake(fake,null),secrets:()=>['private-canary'],env:{...env,MCP_AUDIT_UPLOAD_AUTH:'token',AUDIT_LOG_TOKEN:'fixture-token-only'}});
  const g=f.gate=f.start(),a=record(1);
  a.body.path='private-canary';a.body.arguments='not-a-summary';
  const b={...record(2),body:{decision:'gap',code:'archive_failed',count:3,at_least:true,
    reasons:{archive_failed:{count:3,first_at:at,last_at:at}}}};
  const pages=[decode([a],0,true),decode([b],1,false)],order=[];
  await collectInbox(async(type,data)=>{
    order.push(type);
    if(type==='inbox_fetch')return pages.shift();
    assert.equal(fake.commits(),data.through_seq);
    return ack(data.through_seq);
  },g,live);
  assert.deepEqual(order,['inbox_fetch','inbox_release','inbox_fetch','inbox_release']);
  const text=fake.read(day);
  assert.doesNotMatch(text,/private-canary|not-a-summary/);
  const events=text.trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(events[0].path,'[redacted]');
  assert.equal(events[1].reasons.archive_failed.count,3);
  assert.equal(events[1].id,b.id);
});

check('no release when flush has not published, fetch fails or session becomes stale',async t=>{
  const f=fixture(t,{env:{MCP_UPLOAD_BATCH_MIN_AGE_S:'3600'}}),g=f.gate=f.start();
  let calls=0;
  await assert.rejects(collectInbox(async()=>{throw Error('lost');},g,live));
  await collectInbox(async()=>{calls++;return decode();},g,live);
  assert.equal(calls,1);assert.equal(g.stats().backlog,1);
  let current=true;
  await collectInbox(async()=>{calls++;current=false;return decode();},g,()=>current);
  assert.equal(calls,2);
});

const mockGate={ingestInbox:()=>({source:stream,last:1,hash:'a'.repeat(64)}),
  flush:async()=>{},inboxPublished:()=>true,inboxReleased:()=>{}};
test('legacy refusal is remembered per Worker version across reconnects',async t=>{
  const offers=[];
  let version='old',health=0;
  const transport=pcTransport(env,async(url,init)=>{
    if(url.endsWith('/health')) {
      health++;assert.equal(init.headers,undefined);
      return Response.json({version});
    }
    const m=JSON.parse(init.body);
    if(m.type==='register') {
      offers.push(!!m.capabilities);
      if(offers.length===1)return Response.json({code:'PC_BAD_REQUEST'},{status:400});
      return Response.json({...m,type:'registered'});
    }
    if(m.type==='poll' && offers.length<4) {
      if(offers.length===3)version='new';
      return Response.json({code:'PC_OFFLINE',reregister:true},{status:503});
    }
    if(m.type==='poll')return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(Error()),{once:true}));
    return Response.json({...m,type:'ack'});
  });
  const c=connectPC({transport,inbox:mockGate,baseMs:1,execute:()=>assert.fail()});
  t.after(()=>c.stop());
  for(let i=0;i<100 && offers.length<4;i++)await new Promise(r=>setTimeout(r,5));
  assert.deepEqual(offers,[true,false,false,true]);assert.ok(health>=3);
});
test('waiting for the publisher never substitutes for the frontier or session checks',async()=>{
  for(const outcome of ['verified','still pending','disconnected']) {
    let active=true,verified=false,confirmed=false;
    const calls=[];
    await collectInbox(async type=>{
      calls.push(type);
      if(type==='inbox_fetch')return decode();
      assert.ok(verified && active);return ack(1);
    },{...mockGate,inboxPublished:()=>verified,inboxReleased:()=>{confirmed=true;}},()=>active,async()=>{
      active=outcome!=='disconnected';verified=outcome!=='still pending';
    });
    assert.equal(confirmed,outcome==='verified');
    assert.equal(calls.length,confirmed?2:1);
  }
});
async function until(fn) {
  for(let i=0;i<100;i++){if(fn())return;await turn();}
  assert.fail('exchange timed out');
}
for(const mode of ['off','legacy','no echo','enabled','bad request'])test('inbox HTTP connector: '+mode,async t=>{
  const frames=[];
  const transport=pcTransport(env,async(_,{body,signal})=>{
    const m=JSON.parse(body),{v,boot_id,connection_id,generation}=m;
    frames.push(m);
    const reply=obj=>Response.json({v,boot_id,connection_id,generation,...obj});
    if(m.type==='poll')return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    if(m.type==='register') {
      if(mode==='legacy'&&m.capabilities)return Response.json({code:'PC_BAD_REQUEST'},{status:400});
      return reply({type:'registered',capabilities:mode==='no echo'?undefined:m.capabilities});
    }
    if(m.type==='inbox_fetch')return mode==='bad request'?Response.json({code:'PC_BAD_REQUEST'},{status:400}):reply(page());
    if(m.type==='inbox_release')return reply(ack(1));
    return reply({type:'ack'});
  });
  const c=connectPC({transport,inbox:mode==='off'?null:mockGate,execute:()=>assert.fail()});
  t.after(()=>c.stop());
  await until(()=>frames.some(m=>m.type===(mode==='enabled'?'inbox_release':'poll')));
  await turn();
  assert.equal(frames.filter(m=>m.type==='inbox_fetch').length,['enabled','bad request'].includes(mode)?1:0);
  assert.equal(frames.filter(m=>m.type==='inbox_release').length,mode==='enabled'?1:0);
  const regs=frames.filter(m=>m.type==='register');
  assert.equal(regs.length,mode==='legacy'?2:1);
  if(mode==='legacy'||mode==='off')assert.equal('capabilities' in regs.at(-1),false);
  assert.ok(frames.filter(m=>m.type==='poll').every(m=>!('after' in m)));
});

for(const mode of ['enabled','legacy','mismatched ack','unsupported'])test('inbox WebSocket connector: '+mode,async t=>{
  const frames=[];let calls=0,confirmed=0;
  class Socket {
    readyState=1;bufferedAmount=0;
    constructor(){queueMicrotask(()=>this.onopen());}
    close(){this.readyState=3;}
    send(text) {
      const m=JSON.parse(text),{v,boot_id,connection_id,generation}=m;
      frames.push(m);
      const receive=obj=>this.onmessage({data:JSON.stringify({v,boot_id,connection_id,generation,...obj})});
      if(m.type==='register') {
        if(mode==='legacy'&&m.capabilities)return this.onclose({code:4400});
        receive({type:'registered',capabilities:m.capabilities});
      } else if(m.type==='inbox_fetch') {
        if(mode==='unsupported')return receive({type:'error',code:'PC_BAD_REQUEST'});
        receive({type:'call',call_id:'abc',request:{jsonrpc:'2.0',id:1,method:'ping'}});
        receive(page());
      } else if(m.type==='inbox_release') {
        receive({type:'ack'});
        receive(ack(mode==='mismatched ack'?2:1));
      }
    }
  }
  const c=connectPC({transport:pcTransport(env,undefined,Socket),
    inbox:{...mockGate,inboxReleased(){confirmed++;}},execute:r=>{calls++;return {...r,result:{}};}});
  c.done.catch(()=>{});t.after(()=>c.stop().catch(()=>{}));
  if(mode==='mismatched ack')await assert.rejects(c.done,{code:'PC_PROTOCOL'});
  await turn();await turn();
  assert.equal(confirmed,mode==='enabled'?1:0);
  assert.equal(calls,['enabled','mismatched ack'].includes(mode)?1:0);
  if(mode==='legacy')assert.deepEqual(frames.map(f=>f.capabilities),[['v1.1'],undefined]);
  if(mode==='unsupported')assert.equal(frames.length,2);
});

check('connector logs a fixed validation reason and does not release an invalid record',async t=>{
  const f=fixture(t),gate=f.gate=f.start(),logs=[],frames=[];
  const transport=pcTransport(env,async(_,{body,signal})=>{
    const {type,v,connection_id,boot_id,generation}=JSON.parse(body);
    frames.push(type);
    const reply=msg=>Response.json({v,connection_id,boot_id,generation,...msg});
    if(type==='poll')return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    if(type==='register')return reply({type:'registered',capabilities:['v1.1']});
    if(type==='inbox_fetch') {
      const r=record(1);r.body.n='not-a-count-sensitive-value';
      return reply(page([r]));
    }
    return reply({type:'ack'});
  });
  const c=connectPC({transport,inbox:gate,execute:()=>assert.fail(),log:x=>logs.push(x)});
  t.after(()=>c.stop());
  try {
    await until(()=>logs.length);
    assert.equal(logs[0],'PC_INBOX_PENDING PC_INBOX_INVALID:record_counter');
    assert.equal(frames.includes('inbox_release'),false);
    assert.equal(gate.stats().backlog,0);
  } finally {await c.stop();}
});

test('refused release keeps mapping and refetches on the next pass in the same registration',async t=>{
  const frames=[],logs=[],timers=[];
  const realTimeout=globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if(ms===15*60*1000) {
      timers.push(fn);
      // No real handle: manually executing the saved callback models timer expiry.
      return undefined;
    }
    return realTimeout(fn,ms,...args);
  });
  let attempts=0,retired=0;
  const transport=pcTransport(env,async(_,{body,signal})=>{
    const msg=JSON.parse(body),{type,v,connection_id,boot_id,generation}=msg;
    frames.push(msg);
    const reply=data=>Response.json({v,connection_id,boot_id,generation,...data});
    if(type==='poll')return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    if(type==='register')return reply({type:'registered',capabilities:['v1.1']});
    if(type==='inbox_fetch')return reply(page());
    if(type==='inbox_release' && ++attempts===1)return Response.json({code:'PC_BAD_REQUEST'},{status:400});
    return reply(type==='inbox_release'?ack(1):{type:'ack'});
  });
  const c=connectPC({transport,execute:()=>assert.fail(),log:x=>logs.push(x),
    inbox:{...mockGate,inboxReleased(){retired++;}}});
  t.after(()=>c.stop());
  try {
    await until(()=>timers.length===1);
    assert.deepEqual(logs,['PC_INBOX_PENDING PC_INBOX_REFETCH']);
    assert.equal(retired,0);
    timers.shift()();
    await until(()=>retired===1);
    assert.equal(frames.filter(f=>f.type==='register').length,1);
    assert.deepEqual(frames.filter(f=>f.type==='inbox_fetch').map(f=>[f.generation,f.after]),[[1,0],[1,0]]);
    assert.equal(attempts,2);
  } finally {await c.stop();}
});
