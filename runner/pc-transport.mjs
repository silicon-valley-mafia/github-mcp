// PC v1. The Worker authenticates and authorizes before assignment. It owns
// the atomic lease/high-water mark and never requeues an assigned call.
import {decodePage,releaseAck} from './pc-inbox.mjs';
export const PC = Object.freeze({version:1,path:'/pc/connect',heartbeatMs:15000,leaseMs:60000,
  pollMs:20000,maxBytes:8*1024*1024,connection:/^[A-Za-z0-9_-]{1,64}$/,call:/^[A-Za-z0-9_-]{1,128}$/});
export const responses={register:['registered'],heartbeat:['ack'],poll:['call','idle'],reply:['ack'],unregister:['ack'],
  inbox_fetch:['inbox'],inbox_release:['ack']};
export const refusal=code=>Object.assign(Error(code),{code});
export const sameOwner=(a,b)=>a?.v===PC.version && b?.v===PC.version && a.connection_id===b.connection_id &&
  a.boot_id===b.boot_id && a.generation===b.generation;
export const validRequest=r=>r?.jsonrpc==='2.0' && typeof r.method==='string' && r.method.length>0 &&
  !r.method.startsWith('notifications/') && (typeof r.id==='string'||Number.isSafeInteger(r.id)) &&
  !Object.hasOwn(r,'result') && !Object.hasOwn(r,'error');

async function readJson(response,page=false) {
  const chunks=[];let total=0;
  if(!response.body)throw refusal('PC_PROTOCOL');
  for await(const part of response.body) {
    total+=part.length;
    if(total>PC.maxBytes)throw refusal('PC_PROTOCOL');
    chunks.push(part);
  }
  try {
    const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
    return page?decodePage(text):JSON.parse(text);
  }
  catch(e) {
    if(page && e?.code==='PC_INBOX_INVALID')throw e;
    throw refusal('PC_PROTOCOL');
  }
}

export function pcTransport(env,fetchImpl,Socket=globalThis.WebSocket) {
  const connection_id=env.MCP_PC_CONNECTION_ID,token=env.MCP_PC_TOKEN;
  let origin;
  try {origin=new URL(env.MCP_PC_URL);} catch {throw refusal('PC_CONFIG');}
  const loopback=['127.0.0.1','[::1]'].includes(origin.hostname);
  if((origin.protocol!=='https:' && !(loopback && origin.protocol==='http:')) || origin.username || origin.password ||
    origin.href!==origin.origin+'/' || !connection_id || !PC.connection.test(connection_id) ||
    !/^[\x21-\x7e]{32,512}$/.test(token??'') || env.MCP_HTTP_PORT?.trim())throw refusal('PC_CONFIG');
  const mode=env.MCP_PC_TRANSPORT?.trim()||'auto';
  if(!['auto','http','ws'].includes(mode))throw refusal('PC_CONFIG');
  // An explicitly injected HTTP adapter and plain HTTP test origins keep
  // the existing fixture transport. Explicit ws also supports loopback.
  const useSocket=mode==='ws'||(mode==='auto' && !fetchImpl && origin.protocol==='https:' && typeof Socket==='function');
  // Only queried after an explicit capability refusal. Never send the connector
  // bearer to the public health endpoint, or follow a redirect.
  const workerVersion=async()=>{
    const response=await (fetchImpl||globalThis.fetch)(origin.origin+'/health',{
      redirect:'error',cache:'no-store',signal:AbortSignal.timeout(3000)});
    if(!response.ok)return null;
    const {version}=await readJson(response);
    return typeof version==='string' && /^[\w.+-]{1,80}$/.test(version)?version:null;
  };
  if(useSocket) {
    if(typeof Socket!=='function')throw refusal('PC_CONFIG');
    const url=origin.origin.replace(/^http/,'ws')+PC.path;
    return {connection_id,mode:'ws',...(Socket===globalThis.WebSocket||fetchImpl?{workerVersion}:{}),open:(identity,callbacks)=>socketSession(
      new Socket(url,{headers:{Authorization:`Bearer ${token}`,'X-PC-Connection-ID':connection_id}}),identity,callbacks)};
  }
  fetchImpl??=globalThis.fetch;
  async function send(identity,type,data={},signal) {
    const body=JSON.stringify({...data,...identity,type});
    if(Buffer.byteLength(body)>PC.maxBytes) {
      if(type==='reply' && data.response)return send(identity,type,{call_id:data.call_id,code:'OUTCOME_UNKNOWN'},signal);
      throw refusal('PC_PROTOCOL');
    }
    const timeout=AbortSignal.timeout(type==='poll'?PC.pollMs+5000:10000);
    const res=await fetchImpl(origin.origin+PC.path,{method:'POST',redirect:'error',cache:'no-store',
      headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body,
      signal:signal?AbortSignal.any([signal,timeout]):timeout});
    // A competing poll displaced this one. No response body or call to trust.
    if(type==='poll' && res.status===204)return {...identity,type:'idle'};
    if(res.status===400 || res.status===503) {
      const error=await readJson(res).catch(()=>null);
      if(res.status===400 && error?.code==='PC_BAD_REQUEST' &&
        (type.startsWith('inbox_') || (type==='register' && data.capabilities)))throw refusal('PC_BAD_REQUEST');
      if(res.status===400)throw refusal(error?.code==='PC_BAD_VERSION'?'PC_BAD_VERSION':'PC_PROTOCOL');
      const offline=refusal('PC_OFFLINE');
      offline.reregister=error?.code==='PC_OFFLINE' && error.reregister===true &&
        ['heartbeat','poll','reply'].includes(type);
      throw offline;
    }
    if(res.status!==200) {
      await res.body?.cancel().catch(()=>{});
      throw refusal([401,403].includes(res.status)?'PC_AUTH':res.status===409?'PC_STALE':
        res.status===429||res.status>=500?'PC_OFFLINE':'PC_PROTOCOL');
    }
    const msg=await readJson(res,type==='inbox_fetch');
    // Only the exact compact discard acknowledgement is identity-free. It
    // completes this HTTP exchange, never authorizes or delivers a new call.
    if(type==='reply' && msg?.ack===true && msg.discarded===true && Object.keys(msg).length===2)
      return {...identity,type:'ack',discarded:true};
    if(msg && Object.hasOwn(msg,'v') && msg.v!==PC.version)throw refusal('PC_BAD_VERSION');
    if(!sameOwner(identity,msg))throw refusal('PC_STALE');
    if(type==='inbox_release' && !releaseAck(msg,data.through_seq))throw refusal('PC_PROTOCOL');
    if(type!=='inbox_release' && msg.type==='ack' && ('through_seq' in msg || 'released' in msg))throw refusal('PC_PROTOCOL');
    if(!responses[type].includes(msg.type) || (msg.type==='call' &&
      (typeof msg.call_id!=='string'||!PC.call.test(msg.call_id))))throw refusal('PC_PROTOCOL');
    return msg;
  }
  return {connection_id,mode:'http',send,workerVersion};
}

export const WS=Object.freeze({ping:'{"t":"ping"}',pong:'{"t":"pong"}',pingMs:30000,expiryMs:90000});
function socketSession(socket,identity,{onCall,onPong,onInboxReady,now=Date.now,timers=globalThis}) {
  let phase='opening',lastPong,pulse,resolve;
  let pending;
  function finishInbox(error,value) {
    const p=pending;
    if(!p)return;
    pending=null;timers.clearTimeout(p.timer);
    if(error)p.reject(error);else p.resolve(value);
  }
  function exchange(type,data) {
    if(phase!=='live'||pending||expired())return Promise.reject(refusal('PC_OFFLINE'));
    return new Promise((resolve,reject)=>{
      // No request ID in v1.1: on timeout retire this socket before another fetch.
      pending={type,through:data.through_seq,resolve,reject,timer:timers.setTimeout(()=>end(4503),10000)};
      if(!send(type,data))finishInbox(refusal('PC_OFFLINE'));
    });
  }
  const done=new Promise(r=>resolve=r);
  const timeout=timers.setTimeout(()=>end(4503),10000);
  function end(code,reason,remote=false) {
    if(phase==='closed')return;
    const legacy=remote && code===4400 && reason!=='PC_BAD_VERSION' && onInboxReady && phase==='registering';
    phase='closed';timers.clearTimeout(timeout);timers.clearInterval(pulse);
    finishInbox(refusal('PC_OFFLINE'));
    if(!remote)try {socket.close(code===1011?undefined:code);} catch { /* already disconnected */ }
    if(legacy)resolve(refusal('PC_BAD_REQUEST'));
    else if(code===4400)resolve(refusal(reason==='PC_BAD_VERSION'?'PC_BAD_VERSION':'PC_PROTOCOL'));
    else if(code===4409)resolve(refusal('PC_STALE'));
    else resolve(Object.assign(refusal('PC_OFFLINE'),{reregister:code===4503}));
  }
  function write(text) {
    if(phase==='closed'||socket.readyState!==1||socket.bufferedAmount+Buffer.byteLength(text)>2*PC.maxBytes) {
      end(1011);return false;
    }
    try {socket.send(text);return true;} catch {end(4503);return false;}
  }
  function send(type,data={}) {
    let text=JSON.stringify({...data,...identity,type});
    if(Buffer.byteLength(text)>PC.maxBytes) {
      if(type!=='reply')return false;
      text=JSON.stringify({...identity,type,call_id:data.call_id,code:'OUTCOME_UNKNOWN'});
    }
    return write(text);
  }
  function expired() {
    if(now()-lastPong<WS.expiryMs)return false;
    end(4503);return true;
  }
  socket.onopen=()=>{
    if(phase!=='opening')return;
    phase='registering';send('register',onInboxReady?{capabilities:['v1.1']}:{});
  };
  socket.onclose=e=>end(e.code,e.reason,true);
  socket.onerror=()=>end(1011);
  socket.onmessage=({data})=>{
    if(phase==='closed')return;
    if(typeof data!=='string'||Buffer.byteLength(data)>PC.maxBytes)return end(4400);
    if(phase==='live') {
      if(expired())return;
      if(data===WS.pong){lastPong=now();onPong();return;}
    }
    let m;
    try {m=JSON.parse(data);} catch {return end(4400);}
    if(phase==='live' && m?.ack===true && m.discarded===true && Object.keys(m).length===2)return;
    if(!m || typeof m!=='object' || !Object.hasOwn(m,'v'))return end(4400);
    if(m.v!==PC.version)return end(4400,'PC_BAD_VERSION');
    if(!sameOwner(identity,m))return end(4409);
    if(phase==='registering' && m.type==='registered') {
      phase='live';timers.clearTimeout(timeout);lastPong=now();
      pulse=timers.setInterval(()=>{if(!expired())write(WS.ping);},WS.pingMs);
      if(Array.isArray(m.capabilities) && m.capabilities.length===1 && m.capabilities[0]==='v1.1')
        onInboxReady?.(exchange);
      return;
    }
    if(phase!=='live')return end(4400);
    if(m.type==='error' && pending) {
      finishInbox(refusal(m.code==='PC_BAD_REQUEST'?'PC_BAD_REQUEST':'PC_UNAVAILABLE'));return;
    }
    if(m.type==='inbox') {
      if(pending?.type!=='inbox_fetch')return end(4400);
      try {finishInbox(null,decodePage(data));}
      catch(e) { if(e?.code==='PC_INBOX_INVALID')finishInbox(e);else end(4400); }
      return;
    }
    if(m.type==='ack' && ('through_seq' in m || 'released' in m)) {
      if(pending?.type!=='inbox_release' || !releaseAck(m,pending.through))return end(4400);
      finishInbox(null,m);return;
    }
    if(m.type==='ack')return;
    if(m.type!=='call'||typeof m.call_id!=='string'||!PC.call.test(m.call_id))return end(4400);
    try {onCall(m);} catch {end(4400);}
  };
  return {done,reply:data=>phase==='live' && !expired() && send('reply',data),
    drain(){if(phase==='live')send('heartbeat',{draining:true});else end(1000);},
    finish(){if(phase==='live')send('unregister');end(1000);},
    fail(){end(4400);}};
}
