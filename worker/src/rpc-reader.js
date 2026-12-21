// Shared by the Worker and both official transports. Do not wait for SSE EOF.
export function envelope(text,id) {
  try {
    const m=JSON.parse(text);
    if (!m || typeof m!=='object' || m.id!==id || (m.jsonrpc!==undefined && m.jsonrpc!=='2.0')) return null;
    if (Object.hasOwn(m,'result')===Object.hasOwn(m,'error')) return null;
    if ('error' in m && (!Number.isInteger(m.error?.code) || typeof m.error.message!=='string')) return null;
    return m;
  } catch { return null; }
}
function event(block,id) {
  const data=block.split(/\r?\n/).filter(s=>s.startsWith('data:')).map(s=>s.slice(5).replace(/^ /,'')).join('\n');
  return envelope(data,id);
}
export function pickMessage(text,type,id) {
  if (!/text\/event-stream/i.test(type||'')) return envelope(text,id);
  for(const block of text.split(/\r?\n\r?\n/)) { const m=event(block,id); if(m)return m; }
  return null;
}
export async function readRpc(res,id,who='Runner') {
  const type=res.headers.get('content-type');
  let msg;
  if (/text\/event-stream/i.test(type||'') && res.body?.getReader) {
    const reader=res.body.getReader(), decoder=new TextDecoder();
    let pending='';
    try {
      while(!msg) {
        const {done,value}=await reader.read();
        pending+=decoder.decode(value,{stream:!done});
        const blocks=pending.split(/\r?\n\r?\n/);
        pending=done?'':blocks.pop();
        for(const block of blocks) { msg=event(block,id); if(msg)break; }
        if(done)break;
      }
    } finally { reader.cancel().catch(()=>{});reader.releaseLock(); }
  } else msg=pickMessage(await res.text(),type,id);
  if (!msg || (res.ok===false && !msg.error && !msg.result?.isError)) throw Error(`${who}: HTTP ${res.status} without a valid matching JSON-RPC reply`);
  return msg;
}
