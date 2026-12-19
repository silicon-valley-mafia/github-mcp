// PC protocol v1. PC_PROVIDER=on selects a PC-only Worker. No Actions
// client, runner registration, queue service, client headers or fallback here.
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
export const pcError=(id,code='PC_OFFLINE')=>json({jsonrpc:'2.0',id:validId(id)?id:null,
  error:{code:-32000,message:messages[code],data:{code}}});
const tuple=({connection_id,boot_id,generation})=>({v:1,connection_id,boot_id,generation});
const same=(a,b)=>a && a.connection_id===b.connection_id && a.boot_id===b.boot_id && a.generation===b.generation;
const validRequest=m=>object(m) && m.jsonrpc==='2.0' && validId(m.id) &&
  ['tools/list','tools/call'].includes(m.method) && !('result' in m || 'error' in m) &&
  (m.method==='tools/list' || (object(m.params) && typeof m.params.name==='string' && m.params.name.length>0));
function validMessage(m) {
  if(!connection(m.connection_id)||!uuid(m.boot_id)||!Number.isSafeInteger(m.generation)||m.generation<1)return false;
  const keys=['v','type','boot_id','connection_id','generation'];
  if(m.type==='heartbeat') {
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
    const sent=stub(env,message.connection_id).fetch('https://pc.internal/connect',{method:'POST',body:JSON.stringify(message)});
    // The object's own 20 s poll timer returns idle, not a competing 503.
    return message.type==='poll' ? await sent : await within(sent,Math.max(1,deadline-Date.now()));
  } catch {return transient();} finally {clearTimeout(timer);}
}
async function parseExchange(request,env) {
  const url=new URL(request.url);
  if(request.method!=='POST'||url.search||url.pathname!=='/pc/connect'||
    !(url.protocol==='https:' || (url.protocol==='http:' && ['127.0.0.1','[::1]'].includes(url.hostname)))||
    !/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')||''))return bad();
  const token=/^Bearer ([!-~]{32,512})$/i.exec(request.headers.get('authorization')||'')?.[1];
  if(!token)return json({code:'PC_AUTH'},401);
  let m;
  try {m=await capped(request);} catch {return bad();}
  if(!object(m))return bad();
  if(m.v!==1)return json({code:'PC_BAD_VERSION',message:'Expected PC protocol v1.'},400);
  if(!validMessage(m))return bad();
  const entry=bindings(env).find(([id])=>id===m.connection_id);
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(token)));
  let diff=0;
  const expected=entry?.[1].sha256??'0'.repeat(64);
  for(let i=0;i<32;i++)diff|=digest[i]^parseInt(expected.slice(i*2,i*2+2),16);
  if(!entry||diff)return json({code:'PC_AUTH'},403);
  return m;
}

export async function pcForward(env,principal,m,filter) {
  if(!validRequest(m))return pcError(m?.id,'PC_BAD_REQUEST');
  const entry=bindings(env).find(([,b])=>b.principal===principal);
  if(!entry||!env.PC_HUB)return pcError(m.id);
  const [connection_id]=entry;
  try {
    const response=await stub(env,connection_id).fetch('https://pc.internal/call',{
      method:'POST',body:JSON.stringify({connection_id,request:m})});
    if(!response.ok)throw Error();
    if(m.method!=='tools/list' || !filter)return response;
    const reply=await response.json();
    if(reply.result) {
      if(!Array.isArray(reply.result.tools))return pcError(m.id,'PC_BAD_REQUEST');
      reply.result.tools=filter(reply.result.tools);
    }
    return json(reply);
  } catch {
    // A lost object response is never proof a call was not delivered.
    return pcError(m.id,'OUTCOME_UNKNOWN');
  }
}

// All state transitions after body parsing are synchronous. SQLite writes
// use the DO output gate. Each held fetch owns a single in-memory promise;
// loss of the object loses the exchange, never replays it on a later poll.
export class PcHub {
  constructor(ctx,env) {
    this.storage=ctx.storage;
    this.sql=ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS pc_owner (k INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS retired (boot TEXT PRIMARY KEY, until_ms INTEGER NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS retirement ON retired(until_ms)');
    const row=this.sql.exec('SELECT body FROM pc_owner WHERE k=1').toArray()[0];
    this.owner=row?JSON.parse(row.body):null;
    this.calls=new Map();
    this.poll=null;
    this.queuedBytes=0;
    const seconds=Number(env.PC_CALL_TIMEOUT_S);
    this.timeout=1000*(Number.isInteger(seconds)&&seconds>=5&&seconds<=300?seconds:60);
    this.now=()=>Date.now();
  }
  save(owner,retire) {
    this.storage.transactionSync(()=>{
      if(retire)this.sql.exec('INSERT OR REPLACE INTO retired VALUES (?,?)',retire,this.now()+30*86400000);
      this.sql.exec('INSERT OR REPLACE INTO pc_owner VALUES (1,?)',JSON.stringify(owner));
    });
    this.owner=owner;
  }
  live(now) {return this.owner && this.owner.until>now;}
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
    c.resolve(response??pcError(c.id,c.sent?'OUTCOME_UNKNOWN':'PC_OFFLINE'));
  }
  reset(response) {
    this.endPoll(response);
    for(const c of this.calls.values())this.finish(c);
  }
  sweep() {
    const now=this.now();
    if(!this.live(now)){this.reset(expired());return;}
    if(this.poll && this.poll.until<=now)this.endPoll(json({...tuple(this.owner),type:'idle'}));
    for(const c of this.calls.values())if(c.until<=now)this.finish(c);
  }
  arm(item,poll=false) {
    clearTimeout(item.timer);
    item.timer=setTimeout(()=>{
      if(poll?this.poll!==item:this.calls.get(item.key)!==item)return;
      this.sweep();
      if(poll?this.poll===item:this.calls.get(item.key)===item)this.arm(item,poll);
    },Math.max(1,Math.min(item.until,this.owner.until)-this.now()));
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
    if(this.queuedBytes+bytes>2*limit)return pcError(id,'PC_BUSY');
    return new Promise(resolve=>{
      const c={...identity,id,key,body,bytes,resolve,sent:false,until:this.now()+this.timeout};
      this.calls.set(key,c);this.queuedBytes+=bytes;
      this.arm(c);this.deliver();
    });
  }
  async fetch(request) {
    const m=await request.json();
    this.sweep();
    if(new URL(request.url).pathname==='/call')return this.admit(m);
    if(!object(m)||m.v!==1||!validMessage(m))return bad();
    const now=this.now(),old=this.owner,who=tuple(m);
    const answer=type=>json({...who,type});
    if(old && old.connection_id!==m.connection_id)return stale();
    if(m.type==='register') {
      this.sql.exec('DELETE FROM retired WHERE until_ms<=?',now);
      if(this.sql.exec('SELECT 1 FROM retired WHERE boot=?',m.boot_id).toArray().length)return stale();
      const changed=old && old.boot_id!==m.boot_id;
      if(changed && this.live(now))return stale();
      if(old && !changed && m.generation<=old.generation)
        return same(old,m)&&this.live(now)?answer('registered'):stale();
      this.save({...who,until:now+60000,draining:false},changed?old.boot_id:null);
      this.reset(stale());
      return answer('registered');
    }
    if(!old)return expired();
    if(!same(old,m))return stale();
    if(!this.live(now))return expired();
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
