// PC v1. The Worker authenticates and authorizes before assignment. It owns
// the atomic lease/high-water mark and never requeues an assigned call.
export const PC = Object.freeze({version:1,path:'/pc/connect',heartbeatMs:15000,leaseMs:60000,
  pollMs:20000,maxBytes:8*1024*1024,connection:/^[A-Za-z0-9_-]{1,64}$/,call:/^[A-Za-z0-9_-]{1,128}$/});
export const responses={register:['registered'],heartbeat:['ack'],poll:['call','idle'],reply:['ack'],unregister:['ack']};
export const refusal=code=>Object.assign(Error(code),{code});
export const sameOwner=(a,b)=>a?.v===PC.version && b?.v===PC.version && a.connection_id===b.connection_id &&
  a.boot_id===b.boot_id && a.generation===b.generation;
export const validRequest=r=>r?.jsonrpc==='2.0' && typeof r.method==='string' && r.method.length>0 &&
  !r.method.startsWith('notifications/') && (typeof r.id==='string'||Number.isSafeInteger(r.id)) &&
  !Object.hasOwn(r,'result') && !Object.hasOwn(r,'error');

async function readJson(response) {
  const chunks=[];let total=0;
  if(!response.body)throw refusal('PC_PROTOCOL');
  for await(const part of response.body) {
    total+=part.length;
    if(total>PC.maxBytes)throw refusal('PC_PROTOCOL');
    chunks.push(part);
  }
  try {return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
  catch {throw refusal('PC_PROTOCOL');}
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
  if(useSocket) {
    if(typeof Socket!=='function')throw refusal('PC_CONFIG');
    const url=origin.origin.replace(/^http/,'ws')+PC.path;
    return {connection_id,mode:'ws',open:(identity,callbacks)=>socketSession(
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
    const msg=await readJson(res);
    // Only the exact compact discard acknowledgement is identity-free. It
    // completes this HTTP exchange, never authorizes or delivers a new call.
    if(type==='reply' && msg?.ack===true && msg.discarded===true && Object.keys(msg).length===2)
      return {...identity,type:'ack',discarded:true};
    if(msg && Object.hasOwn(msg,'v') && msg.v!==PC.version)throw refusal('PC_BAD_VERSION');
    if(!sameOwner(identity,msg))throw refusal('PC_STALE');
    if(!responses[type].includes(msg.type) || (msg.type==='call' &&
      (typeof msg.call_id!=='string'||!PC.call.test(msg.call_id))))throw refusal('PC_PROTOCOL');
    return msg;
  }
  return {connection_id,mode:'http',send};
}
