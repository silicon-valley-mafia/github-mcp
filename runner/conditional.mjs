import {createHash} from 'node:crypto';
import {graphqlIsWrite} from '../worker/src/profiles.js';

// Only retain bodies the REST adapter already consumed completely. In
// particular, never tee a streamed download or buffer an unread response.
const consumers=new WeakMap();
export async function responseText(response) {
  if (!consumers.has(response)) return response.text();
  // Keep the original bytes even when another caller later requests raw
  // output with the same Accept (UTF-8 decoding may strip BOM or replace bytes).
  const bytes=new Uint8Array(await response.arrayBuffer());
  rememberBody(response,bytes);
  return new TextDecoder().decode(bytes);
}
export function rememberBody(response,body) {
  const save=consumers.get(response);
  if (!save) return;
  consumers.delete(response);
  save(body);
}

const hash=s=>createHash('sha256').update(s).digest('hex');
const MAX_BODY=512*1024, MAX_BYTES=8*1024*1024, MAX_ENTRIES=128;
// Preserve representation metadata, never request-specific quota or auth state.
const ENTITY=['link','etag','last-modified','content-type','content-disposition',
  'content-language','content-location','x-github-media-type'];
function metadata(headers) {
  const fields=ENTITY.filter(k=>headers.has(k)).map(k=>[k,headers.get(k)]);
  // Skip oversized metadata rather than truncating a pagination URL.
  return fields.reduce((n,[,v])=>n+v.length,0)<=16384 ? fields : null;
}

export function conditionalRest(send) {
  const entries=new Map();
  let bytes=0, generation=0;
  // Cross-repo transfers, forks, renames, alternate identities and opaque
  // CLI/official writes make a pool-wide fence safer than guessing aliases.
  function invalidate() {
    generation++;
    entries.clear();
    bytes=0;
  }
  function drop(k) {
    const old=entries.get(k);
    if (old) { bytes-=old.size; entries.delete(k); }
  }

  async function request(url,init) {
    const method=(init.method||'GET').toUpperCase();
    const headers=new Headers(init.headers);
    const auth=headers.get('authorization');
    const api=typeof url==='string' && url.startsWith('https://api.github.com/');
    if (method!=='GET' && method!=='HEAD') {
      if (url==='https://api.github.com/graphql' && method==='POST') {
        let query;
        try { query=JSON.parse(init.body).query; } catch {}
        if (typeof query==='string' && !graphqlIsWrite(query)) return send(url,init);
      }
      invalidate();
      try { return await send(url,init); } finally { invalidate(); }
    }
    if (!api || !auth || method!=='GET' || init.body!=null ||
        !/^https:\/\/api\.github\.com\/(?:repos|users?|orgs|search|gists)(?:[/?]|$)/i.test(url) ||
        [...headers.keys()].some(k=>k.startsWith('if-') || ['range','cache-control','cookie'].includes(k)))
      return send(url,init);

    // Hash only after the pool has selected the actual credential, including
    // reserve retries. Include all representation headers and exact query.
    const k=hash(JSON.stringify([url,[...headers],init.redirect||'follow']));
    const old=entries.get(k), epoch=generation;
    if (old) headers.set('if-none-match',old.tag);
    let r=await send(url,old ? {...init,headers} : init);
    if (old && r.status===304) {
      const tag=r.headers.get('etag');
      if (generation===epoch && !r.redirected && (!tag || tag===old.tag)) {
        const fresh=new Headers(r.headers);
        fresh.delete('content-encoding');
        fresh.set('content-length',String(old.size));
        for (const [name,value] of old.fields) if (!fresh.has(name)) fresh.set(name,value);
        if (entries.get(k)===old) {
          entries.delete(k);
          const fields=metadata(fresh);
          if (fields && cacheable(r)) entries.set(k,{...old,fields});
          else bytes-=old.size;
        }
        return new Response(old.body,{status:200,headers:fresh});
      }
      // Mutation overlapped validation, or validator changed unexpectedly.
      // Never replay the old bytes; issue a fresh unconditional GET.
      drop(k);
      r=await send(url,init);
    }
    if (generation!==epoch) return r;
    drop(k);
    const tag=r.headers?.get?.('etag');
    if (r.status===200 && !r.redirected && tag && tag.length<=512 &&
        /^(?:W\/)?"[^"]*"$/.test(tag) && cacheable(r)) {
      const fields=metadata(r.headers);
      if (!fields) return r;
      consumers.set(r,body=>{
        const size=Buffer.byteLength(body);
        if (epoch!==generation || size>MAX_BODY) return;
        drop(k);
        while(entries.size>=MAX_ENTRIES || bytes+size>MAX_BYTES) drop(entries.keys().next().value);
        entries.set(k,{tag,fields,size,body:Buffer.from(body)});
        bytes+=size;
      });
    }
    return r;
  }
  return {request,invalidate};
}

function cacheable(r) {
  return !/\bno-store\b/i.test(r.headers.get('cache-control')||'') &&
    !r.headers.has('set-cookie') && r.headers.get('vary')!=='*';
}
