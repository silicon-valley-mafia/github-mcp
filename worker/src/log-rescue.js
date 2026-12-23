import {queueEvents,eventsIdle,newEventId} from './admin-events-routes.js';
// One immutable KV value per failed shutdown. DO markers make empty boot
// checks free of KV traffic and keep overlapping handovers independent.
const local=new WeakMap();
export async function rescue(env,b,event){
  if(!['a','b'].includes(b?.role))return Response.json({}, {status:400});
  const prefix='log-rescue:'+(env.GH_REPO||'deployment')+':',kv=env.STATE;
  const guard=env.AUTH_GUARD;
  async function mark(action,key){
    if(!guard){
      if(action==='list')return (await kv.list({prefix,limit:32})).keys.map(x=>x.name);
      if(!local.has(kv))local.set(kv,new Map());
      const map=local.get(kv),old=map.get(key);
      if(action==='claim'){
        if(old?.until>Date.now() && old.claim!==b.claim)return false;
        map.set(key,{claim:b.claim,until:Date.now()+240000});
      }
      if(action==='check')return !!old && old.claim===b.claim;
      if(action==='remove')map.delete(key);
      return true;
    }
    const stub=guard.get(guard.idFromName('log-rescue-v1'));
    const r=await stub.fetch('https://auth-guard/',{method:'POST',signal:AbortSignal.timeout(500),body:JSON.stringify({op:'cron_log_rescue',action,key,prefix,claim:b.claim})});
    if(!r.ok)throw Error('Journal index unavailable');
    const result=await r.json();
    return result.keys??result.ok;
  }
  if(b.op==='alert'){
    await event('Log writes alert: failed destination replaced after two failures');
    return Response.json({ok:true});
  }
  if(b.op==='save' && Array.isArray(b.rows) || b.op==='register'){
    const key=b.op==='register'?b.key:prefix+crypto.randomUUID();
    if(typeof key!=='string'||!key.startsWith(prefix)||!/^[a-f0-9-]{36}$/.test(key.slice(prefix.length)))return Response.json({}, {status:400});
    if(b.op==='save'){
      const data=JSON.stringify(b.rows);
      if(new TextEncoder().encode(data).length>1000000)return Response.json({}, {status:413});
      await kv.put(key,data,{expirationTtl:604800});
    }
    // A lost response must not replace a live claim or create another KV value.
    if(guard){
      for(let attempt=0;attempt<2;attempt++){
        try{if(await mark('add',key))break}catch{}
        if(attempt===1)return Response.json({retry_marker:key},{status:503});
      }
    }
    if(Number.isSafeInteger(b.count) && b.count>0){
      const ids=[];
      for(const id of Array.isArray(b.oldest)?b.oldest:[]){
        if(typeof id==='string' && /^\d{16}-[a-f0-9-]{36}(:\d{1,6})?$/.test(id))ids.push(id);
        if(ids.length===240)break;
      }
      const what=`Log writes overflow: ${b.count} oldest dropped; log_ids: ${ids.join(', ')}`;
      if(guard)queueEvents(env,{log:[{id:newEventId(),at:new Date().toISOString(),what}]});
      else await event(what);
      if(guard)await eventsIdle();
    }
    return Response.json({ok:true});
  }
  if(['rejected','quarantine'].includes(b.op) && Number.isSafeInteger(b.count)){
    const ids=Array.isArray(b.ids)?b.ids.filter(x=>typeof x==='string' && /^\d{16}-[a-f0-9-]{36}(:\d{1,6})?$/.test(x)).slice(0,24):[];
    const what=b.op==='quarantine'?`Log journal quarantined ${b.count} unreadable or undeliverable records`:`Log rescue skipped ${b.count} invalid or disabled rows`;
    await event(`${what}; log_ids: ${ids.join(', ')||'unavailable'}`);
    return Response.json({ok:true});
  }
  if(!/^[a-f0-9-]{36}$/.test(b.claim))return Response.json({}, {status:400});
  if(b.op==='read'){
    for(const key of await mark('list')){
      const rows=await kv.get(key,'json');
      if(!rows){await mark('missing',key);continue}
      if(await mark('claim',key))return Response.json({key,rows:Array.isArray(rows)?rows:[null]},{headers:{'cache-control':'no-store'}});
    }
    return Response.json({});
  }
  if(b.op==='ack' && typeof b.key==='string' && b.key.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(b.key.slice(prefix.length))){
    if(!await mark('check',b.key))return Response.json({}, {status:409});
    await kv.delete(b.key);
    await mark('remove',b.key);
    return Response.json({ok:true});
  }
  return Response.json({}, {status:400});
}
