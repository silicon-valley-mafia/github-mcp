// Use a separate instance so maintenance never queues behind sign-in rotations.
// Local installs without a binding keep the original KV implementation.
async function rpc(env,op,key,value) {
  const ns=env.AUTH_GUARD;
  const target=ns.get(ns.idFromName('cron-state-v1'));
  const r=await target.fetch('https://auth-guard/',{method:'POST',body:JSON.stringify({op,key,value}),
    ...(key==='runtime_settings'?{signal:AbortSignal.timeout(1500)}:{})});
  if(!r.ok) throw Error('cron state unavailable');
  return r.json();
}
export async function cronOperation(state,b) {
  if(!['cron_read','cron_write','cron_dirty','cron_ack'].includes(b.op)) return null;
  const store=state.storage;
  if(b.op==='cron_dirty'||b.op==='cron_ack') {
    await state.blockConcurrencyWhile(async()=>{
      const key='cron:deferred';
      if(b.op==='cron_dirty') return store.put(key,{generation:crypto.randomUUID(),dirty:true});
      const previous=await store.get(key);
      if((previous?.generation||null)===b.value.generation) await store.put(key,{...b.value,checked:Date.now()});
    });
    return Response.json({ok:true});
  }
  if(typeof b.key!=='string'||b.key.length>512||! /^(?:runtime_settings$|quota_status$|deferred$|rerun_dropped$|schedule_watch:)/.test(b.key)) return Response.json({}, {status:400});
  const key='cron:'+b.key;
  if(b.op==='cron_read') return Response.json({value:await store.get(key)??null});
  await store.put(key,b.value);
  return Response.json({ok:true});
}
// Non-secret runtime switches only, never bindings. Same propagation window
// as the existing guard document. No KV fallback writes or new schedule.
export async function recentSettings(env,doc) {
  if (!env.AUTH_GUARD) return null;
  if (doc) return rpc(env,'cron_write','runtime_settings',{updated_at:doc.updated_at,values:doc.values});
  const {value}=await rpc(env,'cron_read','runtime_settings');
  const age=Date.now()-Date.parse(value?.updated_at);
  return age>=0 && age<120000 && value?.values ? value : null;
}
// Only runner hints may use the persisted switches beyond the 120 s
// propagation window. Never feed this projection into authorization.
export async function runnerQuotaSettings(env) {
  if (!env.AUTH_GUARD) return null;
  const {value} = await rpc(env,'cron_read','runtime_settings');
  if (!value?.values) return null;
  const {cf_quota_saver, cf_quota_saver_percent} = value.values;
  return {cf_quota_saver, cf_quota_saver_percent};
}
// This key has no legacy KV data and must never be mirrored to KV.
export async function quotaRecord(env,value) {
  if(!env.AUTH_GUARD)return null;
  if(value)return rpc(env,'cron_write','quota_status',value);
  return (await rpc(env,'cron_read','quota_status')).value;
}
export async function readCron(env,key) {
  if(env.AUTH_GUARD) {
    const {value}=await rpc(env,'cron_read',key);
    if(value!=null)return value;
  }
  return env.STATE.get(key,'json'); // migrate an old marker on its next update
}
export async function writeCron(env,key,value,previous) {
  if(env.AUTH_GUARD) {
    const mirror=key==='rerun_dropped'||key==='schedule_watch:list';
    const stable=doc=>{const {checked_at,at,...rest}=doc||{};return JSON.stringify(rest);};
    if(mirror && stable(value)!==stable(previous)) {
      const {checked_at,at,...payload}=value;
      await env.STATE.put(key,JSON.stringify(payload));
    }
    await rpc(env,'cron_write',key,value);
  } else await env.STATE.put(key,JSON.stringify(value));
}
export async function markDeferred(env) {
  if(env.AUTH_GUARD) await rpc(env,'cron_dirty').catch(()=>{});
}
export async function deferredScan(env) {
  if(!env.AUTH_GUARD) return {ack:async()=>{}};
  const {value}=await rpc(env,'cron_read','deferred');
  // Daily safety scan covers old deployments, interrupted notification and KV lag.
  if(value&&!value.dirty&&Date.now()-value.checked<86400000) return null;
  return {ack:async pending=>{
    // One extra pass after a signal covers temporarily invisible KV keys.
    await rpc(env,'cron_ack',null,{generation:value?.generation||null,dirty:pending||!!(value?.dirty&&!value?.checked)});
  }};
}
