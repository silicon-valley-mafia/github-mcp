// Use a separate instance so maintenance never queues behind sign-in rotations.
// Local installs without a binding keep the original KV implementation.
async function rpc(env,op,key,value) {
  const ns=env.AUTH_GUARD;
  const target=ns.get(ns.idFromName('cron-state-v1'));
  const r=await target.fetch('https://auth-guard/',{method:'POST',body:JSON.stringify({op,key,value}),
    ...((key==='runtime_settings'||/^cron_(token|connect)_/.test(op))?{signal:AbortSignal.timeout(1500)}:{})});
  if(!r.ok) throw Error('cron state unavailable');
  return r.json();
}
// Only a content digest and write time cross isolates. Reserve before KV I/O;
// confirm afterwards so a failed put never suppresses retries indefinitely.
const localStatus = { token: new WeakMap(), connect: new WeakMap() };
function statusDecision(prev, digest, at) {
  if (prev?.confirmed && prev.digest === digest) return 'same';
  return prev && at - prev.at < 60000 ? 'defer' : 'write';
}
export async function tokenStatusGate(env, content, at, kind = 'token') {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  const digest = btoa(String.fromCharCode(...new Uint8Array(hash)));
  if (env.AUTH_GUARD) {
    // Status throttling is best effort. A guard outage must not lose a report.
    try {
      const {decision, stamp} = await rpc(env, `cron_${kind}_claim`, digest);
      if (decision === 'same' || decision === 'defer') return {decision};
      if (decision === 'write') return {decision, confirm: async () => {
        // KV already succeeded; never retry the put on a confirmation error.
        try { await rpc(env, `cron_${kind}_confirm`, digest, stamp); } catch {}
      }};
    } catch {}
    return {decision: 'write', confirm() {}};
  }
  // Single-isolate installs: scope to the binding, not a per-request proxy.
  const kv = env.__rawState || env.STATE;
  const decision = statusDecision(localStatus[kind].get(kv), digest, at);
  const entry = {digest, at};
  if (decision === 'write') localStatus[kind].set(kv, entry);
  return {decision, confirm: () => { entry.confirmed = true; }};
}

export async function cronOperation(state,b) {
  if(b.op==='cron_log_rescue' && /^log-rescue:[\w./-]+:$/.test(b.prefix)){
    const store=state.storage;
    if(b.action==='list')return Response.json({keys:[...(await store.list({prefix:b.prefix,limit:32})).keys()]});
    if(!b.key?.startsWith(b.prefix))return Response.json({}, {status:400});
    return state.blockConcurrencyWhile(async()=>{
      const old=await store.get(b.key),now=Date.now();
      if(b.action==='add'){if(!old)await store.put(b.key,{at:now})}
      else if(b.action==='missing'){
        if(old && now-(old.at??old)>120000)await store.delete(b.key);
      }else if(!old || !b.claim || (old.claim!==b.claim && (b.action!=='claim'||old.until>now)))return Response.json({ok:false});
      else if(b.action==='claim')await store.put(b.key,{at:old.at,claim:b.claim,until:now+240000});
      else if(b.action==='remove')await store.delete(b.key);
      return Response.json({ok:true});
    });
  }
  const statusOp = /^cron_(token|connect)_(claim|confirm)$/.exec(b.op);
  if (statusOp) {
    const key = `cron:${statusOp[1]}_status`;
    const digest = b.key;
    if (typeof digest !== 'string' || digest.length !== 44) return Response.json({}, {status:400});
    return state.blockConcurrencyWhile(async () => {
      const prev = await state.storage.get(key);
      if (statusOp[2] === 'confirm') {
        if (prev?.digest === digest && prev.at === b.value)
          await state.storage.put(key, {...prev, confirmed:true});
        return Response.json({ok:true});
      }
      const stamp = Date.now();
      const decision = statusDecision(prev, digest, stamp);
      if (decision === 'write') await state.storage.put(key, {digest, at:stamp});
      return Response.json({decision, stamp});
    });
  }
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
  if (doc) return rpc(env,'cron_write','runtime_settings',{updated_at:doc.updated_at,values:doc.values,
    ...(doc.adminUiSince ? {adminUiSince:doc.adminUiSince} : {})});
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
