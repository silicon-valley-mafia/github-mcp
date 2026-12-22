// One private meter per credential record, never keyed by a secret. The
// record survives installation token renewal and disappears on removal.
const meters=new WeakMap();
// Expose only opaque handles to collaborating registries, never their
// credential records. Handles are stable across token renewals.
const handles=new WeakMap();
export function rateHandle(record){
  if(!record)return;
  if(!handles.has(record)){
    const handle=Object.freeze({});
    handles.set(record,handle);
    meters.set(handle,meter(record));
  }
  return handles.get(record);
}
function meter(record){
  if(!meters.has(record))meters.set(record,{seconds:new Map()});
  return meters.get(record);
}
function trim(m,second){
  for(const at of m.seconds.keys()){
    if(at>second-3600)break;
    m.seconds.delete(at);
  }
}
export function countRate(record,now){
  if(!record)return;
  const m=meter(record),second=Math.floor(now/1000);
  trim(m,second);
  m.seconds.set(second,(m.seconds.get(second)||0)+1);
}
function number(v){
  if(typeof v==='string' && /^\d+$/.test(v))v=Number(v);
  return Number.isSafeInteger(v) && v>=0?v:null;
}
export function sampleRate(record,headers,now){
  if(!record||!headers)return;
  const get=k=>headers.get?.('x-ratelimit-'+k)??headers['x-ratelimit-'+k];
  if((get('resource')||'core')!=='core')return;
  const limit=number(get('limit')),remaining=number(get('remaining')),reset=number(get('reset'));
  const used=number(get('used'));
  if(remaining===null && limit===null && used===null)return;
  const m=meter(record);
  if(m.reset && (m.reset*1000<=now || (reset && reset!==m.reset))){
    if(reset && reset<m.reset)return;
    m.remaining=m.used=m.reset=null;
  }
  if(reset && reset<=8640000000000)m.reset=reset;
  if(limit!==null)m.limit=limit;
  if(remaining!==null)m.remaining=remaining;
  if(used!==null || remaining!==null)m.used=used;
  m.seen=now;
}
export async function countedFetch(record,now,send,url,init){
  countRate(record,now());
  const response=await send(url,init);
  sampleRate(record,response?.headers,now());
  return response;
}
export function rateRow(record,meta,now){
  const m=record?meter(record):{seconds:new Map()};
  trim(m,Math.floor(now/1000));
  const reset=m.reset?m.reset*1000:null;
  const limit=m.limit??null,remaining=reset && reset<=now?null:m.remaining??null;
  const used=reset && reset<=now?null:m.used??(remaining!==null&&limit!==null?Math.max(0,limit-remaining):null);
  const permissions=meta.permissions && Object.fromEntries(Object.entries(meta.permissions)
    .filter(([k,v])=>/^[a-z][a-z0-9_]{0,80}$/.test(k)&&['read','write','admin'].includes(v)));
  return {name:meta.name,kind:meta.kind,account:meta.account||null,seen:m.seen!=null,
    ...(meta.app_id?{app_id:String(meta.app_id),installation_id:meta.installation_id?String(meta.installation_id):null,
      app_name:meta.app_name||null,permissions:permissions||null}:{}),
    ...(meta.state?{state:meta.state}:{}),
    limit,remaining,used_this_hour:used,reset_at:reset?new Date(reset).toISOString():null,
    minutes_to_reset:reset?Math.max(0,Math.ceil((reset-now)/60000)):null,
    runner_calls_last_hour:[...m.seconds.values()].reduce((a,b)=>a+b,0),
    observed_at:m.seen!=null?new Date(m.seen).toISOString():null};
}
// Filter before aggregating. Never return private metadata or another
// connection's activity through the restricted diagnostic.
export function publicRate(rows){
  const {totals}=rateSummary(rows);
  const identities=rows.map(({name,kind,account,seen,limit,remaining,used_this_hour,reset_at,minutes_to_reset})=>
    ({name,kind,account,seen,limit,remaining,used_this_hour,reset_at,minutes_to_reset}));
  delete totals.runner_calls_last_hour;
  return {resource:'core',identities,totals};
}
export function rateSummary(identities){
  // Two PATs for the same login (or a user token for it) share a bucket.
  const groups=new Map();
  for(const r of identities){
    const key=r.installation_id?`i:${r.installation_id}`:
      (r.kind==='pat'||r.kind==='app_user')&&r.account?`u:${r.account.toLowerCase()}`:r;
    const old=groups.get(key);
    if(!old || (r.observed_at||'')>(old.observed_at||'') ||
      (r.observed_at===old.observed_at && r.remaining!==null && (old.remaining===null||r.remaining<old.remaining)))groups.set(key,r);
  }
  const rows=[...groups.values()];
  const sum=k=>{
    const values=rows.map(r=>r[k]).filter(Number.isFinite);
    return values.length?values.reduce((a,b)=>a+b,0):null;
  };
  return {resource:'core',identities,totals:{seen:rows.some(r=>r.seen),limit:sum('limit'),remaining:sum('remaining'),
    used_this_hour:sum('used_this_hour'),runner_calls_last_hour:identities.reduce((s,r)=>s+r.runner_calls_last_hour,0),
    buckets:rows.length,known_remaining:rows.filter(r=>r.remaining!==null).length}};
}
