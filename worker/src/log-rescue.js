import {queueEvents,eventsIdle,newEventId} from './admin-events-routes.js';
// One immutable KV value per failed shutdown. DO markers make empty boot
// checks free of KV traffic and keep overlapping handovers independent.
export async function rescue(env,b,event){
  if(!['a','b'].includes(b?.role))return Response.json({}, {status:400});
  const prefix='log-rescue:'+b.role+':',kv=env.STATE;
  const guard=env.AUTH_GUARD;
  async function mark(action,key){
    if(!guard)return action==='list'?(await kv.list({prefix,limit:8})).keys.map(x=>x.name):[];
    const stub=guard.get(guard.idFromName('log-rescue-v1'));
    const r=await stub.fetch('https://auth-guard/',{method:'POST',body:JSON.stringify({op:'cron_log_rescue',action,key,prefix})});
    if(!r.ok)throw Error('Journal index unavailable');
    return (await r.json()).keys;
  }
  if(b.op==='alert'){
    await event('Log writes alert: failed destination replaced after two failures');
    return Response.json({ok:true});
  }
  if(b.op==='save' && Array.isArray(b.rows)){
    const key=prefix+crypto.randomUUID();
    const data=JSON.stringify(b.rows);
    if(new TextEncoder().encode(data).length>1000000)return Response.json({}, {status:413});
    await mark('add',key);
    await kv.put(key,data);
    if(Number.isSafeInteger(b.count) && b.count>0){
      const ids=Array.isArray(b.oldest)?b.oldest.filter(x=>/^\d{16}-[a-f0-9-]{36}$/.test(x)).slice(0,12):[];
      const what=`Log writes overflow: ${b.count} oldest dropped; first IDs: ${ids.join(', ')}`;
      if(guard){
        queueEvents(env,{log:[{id:newEventId(),at:new Date().toISOString(),what}]});
        await eventsIdle();
      }else await event(what);
    }
    return Response.json({ok:true});
  }
  if(b.op==='read'){
    for(const key of await mark('list')){
      const rows=await kv.get(key,'json');
      if(rows)return Response.json({key,rows},{headers:{'cache-control':'no-store'}});
    }
    return Response.json({});
  }
  if(b.op==='ack' && typeof b.key==='string' && b.key.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(b.key.slice(prefix.length))){
    await kv.delete(b.key);
    await mark('remove',b.key);
    return Response.json({ok:true});
  }
  return Response.json({}, {status:400});
}
