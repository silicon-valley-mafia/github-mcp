import {effectOf} from './profiles.js';
import {readRpc} from './rpc-reader.js';

// Only the March 2025 transport allows arrays. Check every member before
// forwarding any of them; no wrappers, tasks, writes or mixed notifications.
function allowed(m,ids) {
  if (m?.jsonrpc!=='2.0' || (!Number.isSafeInteger(m.id) && typeof m.id!=='string') ||
      ids.has(m.id) || 'result' in m || 'error' in m) return false;
  ids.add(m.id);
  if (m.method==='ping') return true;
  const p=m.params;
  return m.method==='tools/call' && typeof p?.name==='string' &&
    /^(get_|list_|search_|read_)[a-z0-9_]+$/.test(p.name) &&
    Object.keys(p).every(k=>k==='name'||k==='arguments') &&
    (p.arguments===undefined || (p.arguments && typeof p.arguments==='object' && !Array.isArray(p.arguments))) &&
    effectOf(p.name,p.arguments||{})==='read';
}

export async function marchBatch(messages,dispatch) {
  const ids=new Set();
  if (!messages.length || messages.length>4 || !messages.every(m=>allowed(m,ids))) return null;
  const replies=[];
  // Share transport authentication only. Each serial member gets the normal
  // connection, policy, rate, audit and runner checks. Bound even chunked SSE.
  for (const message of messages) {
    try {
      const response=await dispatch(message);
      let bytes=0;
      const body=response.body.pipeThrough(new TransformStream({
        transform(chunk,controller) {
          bytes+=chunk.byteLength;
          if (bytes>256*1024) throw Error('Batch member too large');
          controller.enqueue(chunk);
        }
      }));
      replies.push(await readRpc(new Response(body,response),message.id));
    } catch {
      replies.push({jsonrpc:'2.0',id:message.id,error:{
        code:-32603,message:'Batch read failed or exceeded 256 KiB; retry individually.'
      }});
    }
  }
  return replies;
}
