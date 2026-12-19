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

export function pcTransport(env,fetchImpl=globalThis.fetch) {
  const connection_id=env.MCP_PC_CONNECTION_ID,token=env.MCP_PC_TOKEN;
  let origin;
  try {origin=new URL(env.MCP_PC_URL);} catch {throw refusal('PC_CONFIG');}
  const loopback=['127.0.0.1','[::1]'].includes(origin.hostname);
  if((origin.protocol!=='https:' && !(loopback && origin.protocol==='http:')) || origin.username || origin.password ||
    origin.href!==origin.origin+'/' || !connection_id || !PC.connection.test(connection_id) ||
    !/^[\x21-\x7e]{32,512}$/.test(token??'') || env.MCP_HTTP_PORT?.trim())throw refusal('PC_CONFIG');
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
    if(res.status!==200) {
      await res.body?.cancel().catch(()=>{});
      throw refusal([401,403].includes(res.status)?'PC_AUTH':res.status===409?'PC_STALE':
        res.status===429||res.status>=500?'PC_OFFLINE':'PC_PROTOCOL');
    }
    const msg=await readJson(res);
    if(!sameOwner(identity,msg))throw refusal('PC_STALE');
    if(!responses[type].includes(msg.type) || (msg.type==='call' &&
      (typeof msg.call_id!=='string'||!PC.call.test(msg.call_id))))throw refusal('PC_PROTOCOL');
    return msg;
  }
  return {connection_id,send};
}
