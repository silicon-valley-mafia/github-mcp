// Newest first, independently of ID allocation order across different seconds.
const newest = (a,b) => Date.parse(b.created_at)-Date.parse(a.created_at) || b.id-a.id;
const stalled = () => { throw Error('Cleanup listing made no progress; cannot prove the next creation-time window. Nothing deleted'); };

export async function cleanupWindow(getPage, keep, below, created) {
  const paired = created !== undefined;
  if (paired && (!Number.isSafeInteger(below) || below<1 || typeof created!=='string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(created) || !Number.isFinite(Date.parse(created))))
    throw Error('Expected below_created_at UTC timestamp paired with below_run_id');
  const cursor = paired && {created_at:created,id:below};
  async function scan(boundary, prefixOnly=false) {
    // Created searches are limited to 1,000 results. Never request page 21.
    const cap=boundary ? 20 : prefixOnly ? 120 : 60, seen=new Map();
    let total, more=false;
    for(let page=1; page<=cap; page++) {
      const {data}=await getPage(page,boundary);
      if(!Array.isArray(data?.workflow_runs)) throw Error('Invalid run listing; nothing deleted');
      const batch=data.workflow_runs;
      total=Number(data.total_count);
      if(!batch.length) {
        if(!seen.size && total>0) stalled();
        break;
      }
      const before=seen.size;
      for(const row of batch) {
        if(boundary && !(Date.parse(row.created_at)<=Date.parse(boundary))) stalled();
        seen.set(row.id,row);
      }
      // A response can contain more than the requested page size. Count
      // distinct IDs before deciding a repeated page is a stalled listing.
      if(seen.size>=total) {
        more=!!boundary && total>=1000;
        break;
      }
      if(seen.size===before && seen.size<total) stalled();
      // A short page may have holes. Read through the keep boundary's entire second.
      if(prefixOnly && seen.size>keep) {
        const sorted=[...seen.values()].sort(newest);
        if(Date.parse(sorted.at(-1).created_at)<Date.parse(sorted[keep-1].created_at)) break;
      }
      if(page===cap) more=!Number.isFinite(total) || total>seen.size || (boundary && total>=1000);
      // Short pages after deletions can have holes; keep reading until empty.
    }
    let rows=[...seen.values()].sort(newest);
    // The last second may be split in arbitrary order across pages. Re-fetch
    // it in full on the next inclusive query, never advance through half a tie.
    if(more) {
      const end=Date.parse(rows.at(-1)?.created_at);
      rows=rows.filter(r=>Date.parse(r.created_at)>end);
      if(!rows.length) stalled();
    }
    return {rows,unseen:more ? Math.max(1,(total||seen.size)-rows.length) : 0};
  }
  // Recompute keep on the original workflow, NEVER on the narrowed search.
  // Ask through T+1s even if the server treats <= as exclusive. The strict
  // (created_at,id) comparison below still uses T, not this search bound.
  const overlap=paired ? new Date(Date.parse(created)+1000).toISOString().replace('.000Z','Z') : undefined;
  const {rows,unseen}=await scan(overlap);
  const prefix=keep && (paired || (unseen && rows.length<keep)) ? await scan(null,true) : null;
  const kept=(prefix?.rows ?? rows).slice(0,keep);
  if(prefix?.unseen && kept.length<keep) stalled();
  const fence=kept.at(-1);
  const older=paired ? rows.filter(r=>newest(r,cursor)>0 && (!keep ||
    (kept.length===keep && newest(r,fence)>0 && !kept.some(k=>k.id===r.id)))) : rows.slice(keep);
  if(paired && unseen && !rows.some(r=>newest(r,cursor)>0)) stalled();
  return {runs:rows,kept,older,unseen};
}

// A signal alone cannot bound an adapter that ignores cancellation. Race each
// operation and fence future calls from any late continuation of a commit.
export function cleanupIO(transport,until) {
  const signal=AbortSignal.timeout(Math.max(1,Math.ceil(until-Date.now())));
  const expired=()=>signal.aborted || Date.now()>=until;
  const timeout=()=>new DOMException('Cleanup response deadline','TimeoutError');
  async function wait(start) {
    if(expired()) throw timeout();
    let stop;
    const aborted=new Promise((_,reject)=>{stop=()=>reject(timeout());signal.addEventListener('abort',stop,{once:true});});
    try {
      const result=await Promise.race([start(),aborted]);
      if(expired()) throw timeout();
      return result;
    } finally { signal.removeEventListener('abort',stop); }
  }
  const request=(method,path,body,options={})=>wait(()=>transport(method,path,body,{
    ...options,signal:options.signal ? AbortSignal.any([signal,options.signal]) : signal
  }));
  return {signal,until,expired,wait,request};
}
