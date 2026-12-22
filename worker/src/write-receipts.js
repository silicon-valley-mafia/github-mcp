// One private WakeLock object per principal, distinct from wake and storage
// coordinators. No raw request, key, credential or plaintext result in storage.
import {signingRoot} from './signing-key.js';
import {PATTERNS} from './secret-patterns.js';
const CLAIM = 3 * 60_000;
const TTL = 15 * 60_000;
const hex = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
const MAX_REPLY=16*1024;
const patterns=PATTERNS.map(([,re])=>new RegExp(re.source,re.flags.replace('g','')));
const sensitive=/authorization|bearer\s|(?:access|refresh|installation|session|api|private|signing)[_ -]?(?:token|key)|password|secret|credential|(?:^|[^a-z])token(?:s)?\b|set-cookie|-----BEGIN |[?&](?:sig|signature|code)=/i;
const b64=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64=text=>Uint8Array.from(atob(text),c=>c.charCodeAt(0));

// Opaque tool replies may include user text. Reject credential-shaped
// replies before sealing and never send a plaintext body to the DO.
function eligible(env,name,args,text,depth=0) {
  if(depth>4 || typeof name!=='string' || args?.show_tokens ||
     /token|secret|credential|password|private_key/i.test(name) ||
     ['full_app','github_api','gh_run','git_run'].includes(name.trim().toLowerCase()))return false;
  // Normally normalized upstream. Fail closed on opaque dispatch forms
  // (api/gh, discovery, malformed envelopes) at the receipt boundary too.
  if(/^(?:github(?:_call|_tools)?|tools\/call)$/i.test(name.trim())){
    const inner=args?.tool ?? args?.name;
    if(!inner || args.api || args.gh || !eligible(env,inner,args.arguments ?? args.args,text,depth+1))return false;
  }
  if(sensitive.test(text) || patterns.some(re=>re.test(text)))return false;
  const secrets=[env.RUNNER_KEY,env.MCP_SIGNING_KEY,env.MCP_GH_PAT,env.ADMIN_MASTER_PASSWORD,
    env.E2E_TUNNEL_KEY,env.RESERVE_PAT,args?.idempotency_key,...String(env.MCP_KEY||'').split(/[\s,]+/)];
  return !secrets.some(s=>typeof s==='string' && s.length>=8 && text.includes(s));
}
async function replyKey(env) {
  const root=signingRoot(env);
  if(typeof root!=='string' || root.length<16)throw Error('Missing receipt key');
  const key=await crypto.subtle.importKey('raw',encoder.encode(root),'HKDF',false,['deriveKey']);
  return crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt:encoder.encode('github-mcp/write-receipt/v1'),
    info:encoder.encode('result')},key,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
async function seal(env,bytes,aad) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},await replyKey(env),bytes);
  const packed=new Uint8Array(iv.length+data.byteLength);
  packed.set(iv);packed.set(new Uint8Array(data),iv.length);
  return b64(packed);
}
async function open(env,packed,aad) {
  const blob=unb64(packed);
  const bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:blob.subarray(0,12),additionalData:aad},
    await replyKey(env),blob.subarray(12));
  if(bytes.byteLength>MAX_REPLY)throw Error('Receipt too large');
  return new TextDecoder().decode(bytes);
}
async function hash(value) {
  const bytes=await crypto.subtle.digest('SHA-256',encoder.encode(value));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
function canonical(_,value) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]]));
}

export async function receipt(storage,request) {
  const {key,fingerprint,owner,op,result,route,packed}=await request.json();
  if (!hex.test(key) ||
      !hex.test(fingerprint) || !hex.test(owner) || !hex.test(route) || !['claim','finish','release','hold'].includes(op) ||
      (op==='finish' && !hex.test(result))) return Response.json({error:'invalid'}, {status:400});
  let sealed;
  if(op==='finish' && typeof packed==='string' && packed.length<=4*Math.ceil((MAX_REPLY+28)/3)){
    try {
      const bytes=unb64(packed);
      if(bytes.length>28 && bytes.length<=MAX_REPLY+28)sealed=bytes.buffer;
    } catch { /* malformed attachment: finish with digest only */ }
  }
  const answer=await storage.transaction(async tx=>{
    const now=Date.now();
    const name='w:'+key;
    const row=await tx.get(name);
    if (op==='claim') {
      if (row && row.until>now) {
        if (row.fingerprint!==fingerprint) return {kind:'conflict'};
        const local=row.route===route;
        return {kind:'duplicate',owner:row.owner,result:row.result,local,
          ...(!local && row.sealed ? {packed:b64(row.sealed)} : {})};
      }
      await tx.put(name,{owner,fingerprint,route,until:now+CLAIM});
      if (await storage.getAlarm()===null) await storage.setAlarm(now+CLAIM);
      return {kind:'run',owner};
    }
    // Neither a late acknowledgement nor a release can replace a new claim.
    if (row?.owner===owner && row.fingerprint===fingerprint && !row.result) {
      if (op==='finish') await tx.put(name,{...row,result,until:now+TTL,...(sealed?{sealed}:{})});
      else if (op==='hold') await tx.put(name,{...row,until:now+TTL});
      else if (row.until>now) await tx.delete(name);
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
  const aad=(attempt,digest)=>encoder.encode(JSON.stringify([identity,fingerprint,attempt,digest]));
  const send=async(op,result,packed)=>{
    const r=await ns.get(object).fetch('https://receipts/write',{
      method:'POST',body:JSON.stringify({key:identity,fingerprint,owner,op,result,route,packed}),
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
  let replay;
  if(claim.kind==='duplicate' && !claim.local && claim.result && claim.packed){
    try {
      const text=await open(env,claim.packed,aad(claim.owner,claim.result));
      if(await hash(text)===claim.result && eligible(env,name,args,text))replay=JSON.parse(text);
    } catch { /* rotated key or damaged ciphertext: never execute again */ }
  }
  const acknowledge=async(op,result,packed)=>{
    for(let attempt=0;attempt<2;attempt++){
      try { if((await send(op,result,packed))?.kind==='ok')return true; }
      catch { /* transient receipt failure; never repeat the write */ }
    }
    return false;
  };
  const hold=async()=>{
    if(claim.kind==='run')await acknowledge('hold');
  };
  // Keep a still-running forward from racing the initial alarm. No extra
  // receipt traffic for normal writes or for abandoned, unforwarded claims.
  const watch=(signal,ctx)=>{
    if(claim.kind!=='run')return;
    const timer=setTimeout(hold,CLAIM-30_000);
    const aborted=()=>ctx.waitUntil(hold());
    if(signal?.aborted)aborted();
    else signal?.addEventListener('abort',aborted,{once:true});
    return ()=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',aborted);
    };
  };
  return {...claim,replay,hold,watch, async settle(result,error=null) {
    if (claim.kind!=='run') return;
    try {
      // Unknown is not a refusal. Keep the key reserved without inventing a result.
      const message=error?.message ?? result?.content?.[0]?.text;
      if (error?.data?.code==='OUTCOME_UNKNOWN' ||
          ((error || result?.isError) && /^(?:IDEMPOTENCY_)?OUTCOME_UNKNOWN\b/.test(message))) return hold();
      if (error || result?.isError) await send('release');
      else if (result && !result.isError) {
        const text=JSON.stringify(result), digest=await hash(text);
        let packed;
        try {
          if(generation && text.length<=MAX_REPLY && eligible(env,name,args,text)){
            const bytes=encoder.encode(text);
            if(bytes.length<=MAX_REPLY)packed=await seal(env,bytes,aad(owner,digest));
          }
        } catch { /* sealing is optional; the durable completion is not */ }
        // Retry only the idempotent acknowledgement, never the tool.
        // A lost response after commit cannot replace or extend that result.
        if(!await acknowledge('finish',digest,packed))await hold();
      }
    } catch { /* The original durable claim remains authoritative. */ }
  }};
}
