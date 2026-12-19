// PC protocol v1. PC_PROVIDER=on selects a PC-only Worker. No Actions
// client, runner registration, queue service, client headers or fallback here.
import {inboxOn,peerInbox} from './pc-inbox-client.js';
const limit=8*1024*1024, encoder=new TextEncoder();
const size=s=>encoder.encode(s).byteLength;
const object=x=>x!==null && typeof x==='object' && !Array.isArray(x);
const validId=id=>typeof id==='string' || Number.isSafeInteger(id);
const connection=s=>typeof s==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);
const uuid=s=>typeof s==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
const json=(value,status=200)=>Response.json(value,{status,headers:{'cache-control':'no-store'}});
const bad=()=>json({code:'PC_BAD_REQUEST'},400);
const stale=()=>json({code:'PC_STALE'},409);
const expired=()=>json({code:'PC_OFFLINE',reregister:true},503);
const messages={PC_OFFLINE:'PC offline',PC_DRAINING:'PC draining',PC_BUSY:'PC busy',
  PC_BAD_REQUEST:'Invalid PC request',OUTCOME_UNKNOWN:'Outcome unknown; verify before retrying'};
// Only hub-generated errors, never a tool result that happens to contain a similar code.
const refusalCodes = new WeakMap();
export function pcError(id,code='PC_OFFLINE') {
  const response=json({jsonrpc:'2.0',id:validId(id)?id:null,
    error:{code:-32000,message:messages[code],data:{code}}});
  refusalCodes.set(response,code);
  return response;
}
const tuple=({connection_id,boot_id,generation})=>({v:1,connection_id,boot_id,generation});
const same=(a,b)=>a && a.connection_id===b.connection_id && a.boot_id===b.boot_id && a.generation===b.generation;
const validRequest=m=>object(m) && m.jsonrpc==='2.0' && validId(m.id) &&
  ['tools/list','tools/call'].includes(m.method) && !('result' in m || 'error' in m) &&
  (m.method==='tools/list' || (object(m.params) && typeof m.params.name==='string' && m.params.name.length>0));
function validMessage(m) {
  if(!connection(m.connection_id)||!uuid(m.boot_id)||!Number.isSafeInteger(m.generation)||m.generation<1)return false;
  const keys=['v','type','boot_id','connection_id','generation'];
  if(m.type==='register' && 'capabilities' in m) {
    if(!Array.isArray(m.capabilities)||m.capabilities.length!==1||m.capabilities[0]!=='v1.1')return false;
    keys.push('capabilities');
  } else if(m.type==='inbox_fetch') {
    if('after' in m && (!Number.isSafeInteger(m.after)||m.after<0))return false;
    if('limit' in m && (!Number.isSafeInteger(m.limit)||m.limit<1||m.limit>128))return false;
    keys.push('after','limit');
  } else if(m.type==='inbox_release') {
    if(!Number.isSafeInteger(m.through_seq)||m.through_seq<1||
       typeof m.receipt_hash!=='string'||!/^[a-f0-9]{64}$/.test(m.receipt_hash))return false;
    keys.push('through_seq','receipt_hash');
  } else if(m.type==='heartbeat') {
    if(typeof m.draining!=='boolean')return false;
    keys.push('draining');
  } else if(m.type==='reply') {
    if(typeof m.call_id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(m.call_id)||
       ('response' in m)===('code' in m))return false;
    keys.push('call_id');
    if('code' in m) {
      if(!['PC_BUSY','PC_DRAINING','PC_BAD_REQUEST','OUTCOME_UNKNOWN'].includes(m.code))return false;
      keys.push('code');
    } else {
      const r=m.response;
      if(!object(r)||r.jsonrpc!=='2.0'||!validId(r.id)||'method' in r||
        ('result' in r)===('error' in r))return false;
      if('error' in r && (!object(r.error)||!Number.isInteger(r.error.code)||typeof r.error.message!=='string'))return false;
      keys.push('response');
    }
  } else if(!['register','poll','unregister'].includes(m.type))return false;
  return Object.keys(m).every(k=>keys.includes(k));
}

// Secret JSON: {connection_id:{principal:Worker connection ID,sha256:hex}}.
// Neither an unknown client nor an invalid mapping falls through to Actions.
function bindings(env) {
  try {
    const data=JSON.parse(env.PC_CONNECTIONS);
    if(!object(data))return [];
    const rows=Object.entries(data),seen=new Set(),digests=new Set();
    for(const [id,b] of rows) {
      if(!connection(id)||!object(b)||typeof b.principal!=='string'||!/^[a-f0-9]{16}$/.test(b.principal)||
        typeof b.sha256!=='string'||!/^[a-f0-9]{64}$/.test(b.sha256)||seen.has(b.principal)||digests.has(b.sha256))return [];
      seen.add(b.principal);digests.add(b.sha256);
    }
    return rows;
  } catch {return [];}
}
export const pcConnectionId = (env,principal) => bindings(env).find(([,b])=>b.principal===principal)?.[0];
const stub=(env,id)=>env.PC_HUB.get(env.PC_HUB.idFromName(id));
async function capped(request) {
  if(!request.body || Number(request.headers.get('content-length'))>limit)throw Error();
  const reader=request.body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true});
  let total=0,text='';
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done)break;
      if((total+=value.byteLength)>limit){await reader.cancel();throw Error();}
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  } finally {reader.releaseLock();}
}
export async function pcConnect(request,env) {
  const deadline=Date.now()+10000;
  const transient=()=>json({code:'PC_UNAVAILABLE'},503);
  let timer;
  const within=(p,ms)=>Promise.race([p,new Promise(resolve=>{timer=setTimeout(()=>resolve(transient()),ms);})]);
  try {
    const message=await within(parseExchange(request,env),10000);
    clearTimeout(timer);
    if(message instanceof Response)return message;
    if(message.type!=='poll' && Date.now()>=deadline)return transient();
    if(message.type==='upgrade') {
      // The public bearer never crosses the object boundary.
      return await within(stub(env,message.connection_id).fetch('https://pc.internal/socket',{
        method:'GET',headers:{Upgrade:'websocket','X-PC-Connection-ID':message.connection_id}
      }),Math.max(1,deadline-Date.now()));
    }
    const sent=stub(env,message.connection_id).fetch('https://pc.internal/connect',{method:'POST',body:JSON.stringify(message)});
    // The object's own 20 s poll timer returns idle, not a competing 503.
    return message.type==='poll' ? await sent : await within(sent,Math.max(1,deadline-Date.now()));
  } catch {return transient();} finally {clearTimeout(timer);}
}
async function parseExchange(request,env) {
  const url=new URL(request.url);
  const ws=request.method==='GET' && request.headers.get('upgrade')?.toLowerCase()==='websocket';
  if((!ws && request.method!=='POST')||url.search||url.pathname!=='/pc/connect'||
    !(url.protocol==='https:' || (url.protocol==='http:' && ['127.0.0.1','[::1]'].includes(url.hostname)))||
    (ws ? request.headers.has('sec-websocket-protocol') :
      !/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')||'')))return bad();
  const token=/^Bearer ([!-~]{32,512})$/i.exec(request.headers.get('authorization')||'')?.[1];
  if(!token)return json({code:'PC_AUTH'},401);
  let m;
  if(ws) {
    const connection_id=request.headers.get('x-pc-connection-id');
    if(!connection(connection_id))return bad();
    m={type:'upgrade',connection_id,v:1};
  } else try {m=await capped(request);} catch {return bad();}
  if(!object(m))return bad();
  if(m.v!==1)return json({code:'PC_BAD_VERSION',message:'Expected PC protocol v1.'},400);
  if(!ws && !validMessage(m))return bad();
  const entry=bindings(env).find(([id])=>id===m.connection_id);
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(token)));
  let diff=0;
  const expected=entry?.[1].sha256??'0'.repeat(64);
  for(let i=0;i<32;i++)diff|=digest[i]^parseInt(expected.slice(i*2,i*2+2),16);
  if(!entry||diff)return json({code:'PC_AUTH'},403);
  return m;
}

export async function pcForward(env,principal,m,filter,observe) {
  const fail=async code=>{
    if(observe) await observe(code);
    return pcError(m?.id,code);
  };
  if(!validRequest(m))return fail('PC_BAD_REQUEST');
  const connection_id=pcConnectionId(env,principal);
  if(!connection_id||!env.PC_HUB)return fail('PC_OFFLINE');
  try {
    const response=await stub(env,connection_id).fetch('https://pc.internal/call',{
      method:'POST',body:JSON.stringify({connection_id,request:m}),
      ...(observe ? {headers:{'x-pc-observe':'1'}} : {})});
    if(!response.ok)throw Error();
    if(observe) {
      const code=response.headers.get('x-pc-refusal');
      if(Object.hasOwn(messages,code))return fail(code);
    }
    if(m.method!=='tools/list' || !filter)return response;
    const reply=await response.json();
    if(reply.result) {
      if(!Array.isArray(reply.result.tools))return fail('PC_BAD_REQUEST');
      reply.result.tools=filter(reply.result.tools);
    }
    return json(reply);
  } catch {
    // A lost object response is never proof a call was not delivered.
    return fail('OUTCOME_UNKNOWN');
  }
}

// Ordinary call transitions after parsing are synchronous. Inbox RPC and hashing
// await external work; inbox() rechecks current ownership after awaits. SQLite writes
// use the DO output gate. In-flight HTTP responses keep their event active.
// Persist WS assignments (never tool arguments) before send. A fresh object
// can fence, count and retire orphaned assignments, never replay them.
const ping='{"t":"ping"}', pong='{"t":"pong"}';
export class PcHub {
  constructor(ctx,env) {
    this.ctx=ctx;
    this.env=env;
    this.storage=ctx.storage;
    this.sql=ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS pc_owner (k INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS retired (boot TEXT PRIMARY KEY, until_ms INTEGER NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS retirement ON retired(until_ms)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS pc_sent (key TEXT PRIMARY KEY, socket TEXT, rpc TEXT, deadline INTEGER)');
    const row=this.sql.exec('SELECT body FROM pc_owner WHERE k=1').toArray()[0];
    this.owner=row?JSON.parse(row.body):null;
    this.calls=new Map();
    this.poll=null;
    this.queuedBytes=0;
    const seconds=Number(env.PC_CALL_TIMEOUT_S);
    this.timeout=1000*(Number.isInteger(seconds)&&seconds>=5&&seconds<=300?seconds:60);
    this.now=()=>Date.now();
    this.handshakes=new Map();
    if(ctx.getWebSockets) {
      this.autoResponse();
      if(this.owner?.socket) {
        for(const row of this.sql.exec('SELECT * FROM pc_sent WHERE socket=?',this.owner.socket).toArray()) {
          const c={...tuple(this.owner),key:row.key,id:JSON.parse(row.rpc),
            until:row.deadline,sent:true,socket:row.socket,bytes:0};
          this.calls.set(row.key,c);
          this.arm(c);
        }
      }
    }
  }
  save(owner,retire) {
    this.storage.transactionSync(()=>{
      if(retire)this.sql.exec('INSERT OR REPLACE INTO retired VALUES (?,?)',retire,this.now()+30*86400000);
      this.sql.exec('INSERT OR REPLACE INTO pc_owner VALUES (1,?)',JSON.stringify(owner));
    });
    this.owner=owner;
  }
  sockets() {return this.ctx.getWebSockets?.().filter(ws=>ws.readyState===1 && !ws.deserializeAttachment()?.closed)??[];}
  current(ws) {
    const a=ws?.deserializeAttachment();
    return !!(a?.boot_id && same(this.owner,a) && this.owner.socket===a.socket);
  }
  socket() {return this.owner?.socket && this.sockets().find(ws=>this.current(ws));}
  live(now) {
    if(!this.owner?.socket)return this.owner && this.owner.until>now;
    const ws=this.socket();
    if(!ws)return false;
    const last=this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime()??0;
    return now-Math.max(last,ws.deserializeAttachment().last)<90000;
  }
  // Auto-response is object-wide. During a registration window inspect the
  // first frame ourselves, even if it is the literal ping. Restore the pair
  // immediately when there are no unaffiliated sockets.
  autoResponse() {
    if(this.sockets().some(ws=>!ws.deserializeAttachment()?.boot_id))
      this.ctx.setWebSocketAutoResponse();
    else this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(ping,pong));
  }
  accept(ws,connection_id) {
    const first=!this.sockets().length;
    this.ctx.acceptWebSocket(ws);
    const a={connection_id,socket:crypto.randomUUID(),since:this.now()};
    ws.serializeAttachment(a);
    this.autoResponse();
    if(first)this.storage.setAlarm(this.now()+60000);
    // Keep only the pre-registration event alive, never an idle connection.
    const registration=new Promise(resolve=>{
      const timer=setTimeout(()=>{
        if(ws.readyState===1 && !ws.deserializeAttachment()?.boot_id)this.drop(ws,4400);
        resolve();
      },10000);
      this.handshakes.set(a.socket,()=>{clearTimeout(timer);resolve();});
    });
    this.ctx.waitUntil(registration);
  }
  clearHandshake(a) {
    this.handshakes.get(a.socket)?.();
    this.handshakes.delete(a.socket);
  }
  drop(ws,code,reason='') {
    const a=ws.deserializeAttachment();
    if(!a || a.closed)return;
    this.clearHandshake(a);
    if(this.current(ws))this.release();
    if(ws.readyState===1) {
      ws.serializeAttachment({...a,closed:true});
      ws.close(code,reason);
    }
    this.autoResponse();
    if(!this.sockets().length)this.storage.deleteAlarm();
  }
  release() {
    this.save({...tuple(this.owner),until:0,draining:false});
    this.reset(expired());
  }
  webSocketClose(ws) {this.drop(ws,1000);}
  webSocketError(ws) {this.drop(ws,4503);}
  async alarm() {
    this.sweep();
    for(const ws of this.sockets()) {
      const a=ws.deserializeAttachment();
      if(!a.boot_id) {
        if(this.now()-a.since>=10000)this.drop(ws,4400);
      } else if(!this.current(ws))this.drop(ws,4409);
    }
    if(this.sockets().length || this.calls.size)await this.storage.setAlarm(this.now()+60000);
  }
  webSocketMessage(ws,text) {
    const a=ws.deserializeAttachment();
    if(!a || a.closed || ws.readyState!==1)return;
    if(a.boot_id && !this.current(ws))return this.drop(ws,4409);
    this.sweep();
    if(ws.readyState!==1)return;
    const now=this.now();
    if(!a.boot_id && now-a.since>=10000)return this.drop(ws,4400);
    if(a.boot_id && text===ping) {
      ws.serializeAttachment({...a,last:now});ws.send(pong);return;
    }
    if(typeof text!=='string'||size(text)>limit)return this.drop(ws,4400);
    let m;
    try {m=JSON.parse(text);} catch {return this.drop(ws,4400);}
    if(!object(m)||m.v!==1)return this.drop(ws,4400,object(m)&&'v' in m?'PC_BAD_VERSION':'PC_PROTOCOL');
    if(a.boot_id && same(a,m) && (m.type==='inbox_fetch'||m.type==='inbox_release') && !validMessage(m)) {
      ws.send(JSON.stringify({...tuple(m),type:'error',code:'PC_BAD_REQUEST'}));return;
    }
    if(!validMessage(m)||m.connection_id!==a.connection_id)return this.drop(ws,4400);
    const ack=type=>ws.send(JSON.stringify({...tuple(m),type}));
    if(!a.boot_id) {
      if(m.type!=='register')return this.drop(ws,4400);
      if(!this.register(m,a.socket))return this.drop(ws,4409);
      this.clearHandshake(a);
      ws.serializeAttachment({...a,...tuple(m),last:now});
      this.autoResponse();
      try {ws.send(JSON.stringify(this.registered(m)));} catch {this.drop(ws,4503);}
      return;
    }
    if(!same(a,m))return this.drop(ws,4409);
    if(m.type==='inbox_fetch'||m.type==='inbox_release') {
      return this.inbox(m,a.socket).then(async response=>{
        const reply=await response.json();
        if(ws.readyState===1 && this.current(ws) && this.live(this.now()))
          ws.send(JSON.stringify(response.ok?reply:{...tuple(m),type:'error',code:reply.code}));
      });
    }
    if(m.type==='heartbeat' && m.draining) {
      if(!this.owner.draining)this.save({...this.owner,draining:true});
      ack('ack');return;
    }
    if(m.type==='unregister') {
      this.release();ack('ack');this.drop(ws,1000);return;
    }
    if(m.type!=='reply')return this.drop(ws,4400);
    const c=this.calls.get(m.call_id);
    if(!c?.sent || c.socket!==a.socket || !same(c,m)) {
      ws.send('{"ack":true,"discarded":true}');return;
    }
    if(m.response && m.response.id!==c.id)return this.drop(ws,4400);
    this.finish(c,m.response?json(m.response):pcError(c.id,m.code));
    ack('ack');
  }
  registered(m) {
    return {...tuple(m),type:'registered',...(m.capabilities && this.owner.inbox && inboxOn(this.env)
      ? {capabilities:['v1.1']} : {})};
  }
  async inbox(m,socket) {
    const current=()=>same(this.owner,m) && this.owner.socket===socket && this.live(this.now());
    if(!current())return stale();
    if(!this.owner.inbox || !inboxOn(this.env))return bad();
    if(this.inboxBusy)return json({code:'PC_BUSY'},503);
    this.inboxBusy=true;
    try {
      const box=peerInbox(this.env,m.connection_id);
      const proofs=this.owner.proofs || [];
      if(m.type==='inbox_fetch') {
        const page=await box.peek({after:m.after??0,limit:m.limit??128});
        if(!current())return stale();
        if(!Array.isArray(page?.records))return json({code:'PC_UNAVAILABLE'},503);
        const records=page.records;
        if(records.length) {
          const bytes=encoder.encode(records.map(r=>JSON.stringify(r)+'\n').join(''));
          const digest=await crypto.subtle.digest('SHA-256',bytes);
          if(!current())return stale();
          const sha256=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
          const proof={stream:page.stream,first:records[0].seq,last:records.at(-1).seq,sha256};
          // Persist only the receipt, never the page. A lost proof requires refetch.
          this.save({...this.owner,proofs:[...proofs.filter(p=>p.sha256!==sha256),proof].slice(-16)});
        }
        return json({...tuple(m),type:'inbox',...page});
      }
      const proof=proofs.find(p=>p.last===m.through_seq && p.sha256===m.receipt_hash);
      if(!proof)return bad();
      const {stream,first,last,sha256}=proof;
      const state=await box.status();
      if(!current())return stale();
      if(state?.code==='unavailable')return json({code:'PC_UNAVAILABLE'},503);
      if(state.stream!==stream)return bad();
      if(state.released_through>=last)return json({...tuple(m),type:'ack',released:0,through_seq:last});
      if(state.released_through+1!==first)return bad();
      const result=await box.release({stream,through:last,receipt:{first,last,sha256}});
      if(!current())return stale();
      if(result?.code==='archive_pending')return json({code:'PC_BUSY'},503);
      if(result?.code==='unavailable')return json({code:'PC_UNAVAILABLE'},503);
      return result?.ok ? json({...tuple(m),type:'ack',released:result.released,through_seq:last}) : bad();
    } catch {return json({code:'PC_UNAVAILABLE'},503);}
    finally {this.inboxBusy=false;}
  }
  register(m,socket) {
    const now=this.now(),old=this.owner;
    if(old && old.connection_id!==m.connection_id)return false;
    this.sql.exec('DELETE FROM retired WHERE until_ms<=?',now);
    if(this.sql.exec('SELECT 1 FROM retired WHERE boot=?',m.boot_id).toArray().length)return false;
    const changed=old && old.boot_id!==m.boot_id;
    if(changed && this.live(now))return false;
    if(old && !changed && m.generation<=old.generation)
      return same(old,m) && this.live(now) && old.socket===socket;
    const prior=this.socket();
    const capability=m.capabilities && inboxOn(this.env) ? {inbox:true} : {};
    this.save({...tuple(m),socket,until:socket?0:now+60000,draining:false,...capability},changed?old.boot_id:null);
    this.reset(stale());
    if(prior)this.drop(prior,4409);
    return true;
  }
  endPoll(response) {
    const p=this.poll;
    if(!p)return;
    this.poll=null;
    clearTimeout(p.timer);
    p.resolve(response);
  }
  finish(c,response) {
    if(!this.calls.delete(c.key))return;
    clearTimeout(c.timer);
    this.queuedBytes-=c.bytes;
    if(c.socket)this.sql.exec('DELETE FROM pc_sent WHERE key=?',c.key);
    c.resolve?.(response??pcError(c.id,c.sent?'OUTCOME_UNKNOWN':'PC_OFFLINE'));
  }
  reset(response) {
    this.endPoll(response);
    for(const c of this.calls.values())this.finish(c);
  }
  sweep() {
    const now=this.now();
    if(!this.live(now)){
      const ws=this.socket();
      if(ws)this.drop(ws,4503);
      else if(this.owner?.socket)this.release();
      else this.reset(expired());
      return;
    }
    if(this.poll && this.poll.until<=now)this.endPoll(json({...tuple(this.owner),type:'idle'}));
    for(const c of this.calls.values())if(c.until<=now)this.finish(c);
  }
  arm(item,poll=false) {
    clearTimeout(item.timer);
    item.timer=setTimeout(()=>{
      if(poll?this.poll!==item:this.calls.get(item.key)!==item)return;
      this.sweep();
      if(poll?this.poll===item:this.calls.get(item.key)===item)this.arm(item,poll);
    },Math.max(1,(item.socket?item.until:Math.min(item.until,this.owner.until))-this.now()));
  }
  deliver() {
    this.sweep();
    if(!this.poll || !same(this.owner,this.poll) || this.owner.draining)return;
    for(const c of this.calls.values()) {
      if(c.sent || !same(this.owner,c))continue;
      c.sent=true; // record assignment before releasing the poll; never reused
      this.queuedBytes-=c.bytes;c.bytes=0;
      const body=c.body;c.body=null;
      this.endPoll(new Response(body,{headers:{'content-type':'application/json','cache-control':'no-store'}}));
      break;
    }
  }
  admit({connection_id,request}) {
    if(!validRequest(request))return pcError(request?.id,'PC_BAD_REQUEST');
    const {id}=request;
    if(!this.live(this.now())||connection_id!==this.owner.connection_id)return pcError(id);
    if(this.owner.draining)return pcError(id,'PC_DRAINING');
    if(this.calls.size>=16)return pcError(id,'PC_BUSY');
    const key=crypto.randomUUID(), identity=tuple(this.owner);
    const body=JSON.stringify({...identity,type:'call',call_id:key,request});
    const bytes=size(body);
    if(bytes>limit)return pcError(id,'PC_BAD_REQUEST');
    if(this.owner.socket) {
      const ws=this.socket();
      if(!ws || !this.live(this.now()))return pcError(id);
      const until=this.now()+this.timeout,socket=this.owner.socket;
      this.sql.exec('INSERT INTO pc_sent VALUES (?,?,?,?)',key,socket,JSON.stringify(id),until);
      return new Promise(resolve=>{
        const c={...identity,id,key,socket,until,resolve,sent:true,bytes:0};
        this.calls.set(key,c);
        this.arm(c);
        try {ws.send(body);} catch {this.drop(ws,4503);}
      });
    }
    if(this.queuedBytes+bytes>2*limit)return pcError(id,'PC_BUSY');
    return new Promise(resolve=>{
      const c={...identity,id,key,body,bytes,resolve,sent:false,until:this.now()+this.timeout};
      this.calls.set(key,c);this.queuedBytes+=bytes;
      this.arm(c);this.deliver();
    });
  }
  async fetch(request) {
    if(new URL(request.url).pathname==='/socket') {
      const id=request.headers.get('x-pc-connection-id');
      if(request.method!=='GET'||request.headers.get('upgrade')!=='websocket'||!connection(id))return bad();
      const [client,server]=Object.values(new WebSocketPair());
      this.accept(server,id);
      return new Response(null,{status:101,webSocket:client});
    }
    const m=await request.json();
    this.sweep();
    if(new URL(request.url).pathname==='/call') {
      if(request.headers.get('x-pc-observe')!=='1')return this.admit(m);
      const response=await this.admit(m);
      const code=refusalCodes.get(response);
      if(code)response.headers.set('x-pc-refusal',code);
      return response;
    }
    if(!object(m)||m.v!==1||!validMessage(m))return bad();
    const now=this.now(),old=this.owner,who=tuple(m);
    const answer=type=>json({...who,type});
    if(old && old.connection_id!==m.connection_id)return stale();
    if(m.type==='register')return this.register(m)?json(this.registered(m)):stale();
    if(!old)return expired();
    if(!same(old,m)||old.socket)return stale();
    if(!this.live(now))return expired();
    if(m.type==='inbox_fetch'||m.type==='inbox_release')return this.inbox(m);
    if(m.type==='unregister') {
      this.save({...old,until:0});
      this.reset(expired());
      return answer('ack');
    }
    if(m.type==='heartbeat') {
      this.save({...old,draining:old.draining||m.draining,until:now+60000});
      if(this.owner.draining) {
        this.endPoll(answer('idle'));
        for(const c of this.calls.values())if(!c.sent)this.finish(c,pcError(c.id,'PC_DRAINING'));
      }
      return answer('ack');
    }
    if(m.type==='poll') {
      if(old.draining)return answer('idle');
      this.endPoll(new Response(null,{status:204}));
      return new Promise(resolve=>{
        this.poll={...who,resolve,until:now+20000};
        this.arm(this.poll,true);this.deliver();
      });
    }
    const c=this.calls.get(m.call_id);
    if(!c?.sent || !same(c,m))return json({ack:true,discarded:true});
    if(m.response && m.response.id!==c.id)return bad();
    this.finish(c,m.response?json(m.response):pcError(c.id,m.code));
    return answer('ack');
  }
}
