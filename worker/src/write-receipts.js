// One private WakeLock object per principal, distinct from wake and storage
// coordinators. No request, key, credential or result bytes reach storage.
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
  const {keys,fingerprint,owner,op,result,route}=await request.json();
  if (!Array.isArray(keys) || !keys.length || keys.length>2 || !keys.every(k=>hex.test(k)) ||
      !hex.test(fingerprint) || !hex.test(owner) || !hex.test(route) || !['claim','finish','release'].includes(op) ||
      (op==='finish' && !hex.test(result))) return Response.json({error:'invalid'}, {status:400});
  const answer=await storage.transaction(async tx=>{
    const now=Date.now();
    const names=keys.map(k=>'w:'+k);
    const existing=await tx.get(names);
    if (op==='claim') {
      for (const name of names) {
        const row=existing.get(name);
        if (!row || row.until<=now) continue;
        if (row.fingerprint!==fingerprint) return {kind:'conflict'};
        return {kind:'duplicate',owner:row.owner,result:row.result,local:row.route===route};
      }
      const row={owner,fingerprint,route,until:now+TTL};
      await tx.put(Object.fromEntries(names.map(k=>[k,row])));
      if (await storage.getAlarm()===null) await storage.setAlarm(row.until);
      return {kind:'run',owner};
    }
    // A tardy acknowledgement cannot release or finish a replacement.
    for (const [key,row] of existing) {
      if (row.owner!==owner || row.result) continue;
      if (op==='release') await tx.delete(key);
      else await tx.put(key,{...row,result});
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

export async function claimWrite(env,principal,id,{name,arguments:args},generation) {
  const {idempotency_key:key,...rest}=args || {};
  const fingerprint=await hash(JSON.stringify([name,rest],canonical));
  const keys=[await hash(JSON.stringify(['request',principal,id,fingerprint]))];
  if (key!==undefined) keys.unshift(await hash(JSON.stringify(['key',principal,String(key)])));
  const owner=await hash(crypto.randomUUID()),route=await hash(generation || 'unregistered');
  const ns=env.WRITE_RECEIPTS;
  const object=ns.idFromName('write:'+principal);
  const send=async(op,result)=>{
    const r=await ns.get(object).fetch('https://receipts/write',{
      method:'POST',body:JSON.stringify({keys,fingerprint,owner,op,result,route}),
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
  return {...claim, async settle(result,refused=false) {
    if (claim.kind!=='run') return;
    try {
      if (refused) await send('release');
      else if (result && !result.isError) await send('finish',await hash(JSON.stringify(result)));
    } catch { /* The original durable claim remains authoritative. */ }
  }};
}
