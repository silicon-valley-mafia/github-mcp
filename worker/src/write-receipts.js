// One private WakeLock object per principal, distinct from wake and storage
// coordinators. No request, key, credential or result bytes reach storage.
const CLAIM = 3 * 60_000;
const TTL = 15 * 60_000;
const hex = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
async function hash(value) {
  const bytes=await crypto.subtle.digest('SHA-256',encoder.encode(value));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
function canonical(_,value) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]]));
}

export async function receipt(storage,request) {
  const {key,fingerprint,owner,op,result,route}=await request.json();
  if (!hex.test(key) ||
      !hex.test(fingerprint) || !hex.test(owner) || !hex.test(route) || !['claim','finish','release'].includes(op) ||
      (op==='finish' && !hex.test(result))) return Response.json({error:'invalid'}, {status:400});
  const answer=await storage.transaction(async tx=>{
    const now=Date.now();
    const name='w:'+key;
    const row=await tx.get(name);
    if (op==='claim') {
      if (row && row.until>now) {
        if (row.fingerprint!==fingerprint) return {kind:'conflict'};
        return {kind:'duplicate',owner:row.owner,result:row.result,local:row.route===route};
      }
      await tx.put(name,{owner,fingerprint,route,until:now+CLAIM});
      if (await storage.getAlarm()===null) await storage.setAlarm(now+CLAIM);
      return {kind:'run',owner};
    }
    // Neither a late acknowledgement nor a release can replace a new claim.
    if (row?.owner===owner && !row.result && row.until>now) {
      if (op==='release') await tx.delete(name);
      else await tx.put(name,{...row,result,until:now+TTL});
    }
    return {kind:'ok'};
  });
  return Response.json(answer);
}

// Logical expiry is exact. Bound physical cleanup to one page per alarm,
// never scanning the receipt set in the hot path.
export function sweepReceipts(storage) {
  return storage.transaction(async tx=>{
    const cursor=await tx.get('cursor');
    const rows=await tx.list({prefix:'w:',limit:128,...(cursor?{startAfter:cursor}:{})});
    const expired=[];
    for (const [key,row] of rows) if (row.until<=Date.now()) expired.push(key);
    if (expired.length) await tx.delete(expired);
    if (rows.size===128) {
      await tx.put('cursor',[...rows.keys()].at(-1));
      await storage.setAlarm(Date.now()+1000);
    } else {
      if (cursor) await tx.delete('cursor');
      if (cursor || rows.size>expired.length) await storage.setAlarm(Date.now()+TTL);
    }
  });
}

export async function claimWrite(env,principal,{name,arguments:args},generation) {
  const {idempotency_key:key,...rest}=args || {};
  if (key===undefined) return;
  const fingerprint=await hash(JSON.stringify([name,rest],canonical));
  const identity=await hash(JSON.stringify(['key',principal,String(key)]));
  const owner=await hash(crypto.randomUUID()),route=await hash(generation || 'unregistered');
  const ns=env.WRITE_RECEIPTS;
  const object=ns.idFromName('write:'+principal);
  const send=async(op,result)=>{
    const r=await ns.get(object).fetch('https://receipts/write',{
      method:'POST',body:JSON.stringify({key:identity,fingerprint,owner,op,result,route}),
      signal:AbortSignal.timeout(5000)
    });
    if (!r.ok) throw Error('Receipt unavailable');
    return r.json();
  };
  const claim=await send('claim');
  if (claim.kind==='conflict') return claim;
  if (!hex.test(claim.owner) || (claim.result!==undefined && !hex.test(claim.result)) ||
      !(claim.kind==='duplicate' || (claim.kind==='run' && claim.owner===owner)))
    throw Error('Invalid receipt');
  return {...claim, async settle(result,error=null) {
    if (claim.kind!=='run') return;
    try {
      // Unknown is not a refusal. Leave the original three-minute deadline intact.
      const message=error?.message ?? result?.content?.[0]?.text;
      if ((error || result?.isError) && /^(?:IDEMPOTENCY_)?OUTCOME_UNKNOWN\b/.test(message)) return;
      if (error || result?.isError) await send('release');
      else if (result && !result.isError) await send('finish',await hash(JSON.stringify(result)));
    } catch { /* The original durable claim remains authoritative. */ }
  }};
}
