// No policy writer here. Only read the literal KV text; never seed client keys.
// Use the existing document-cache operation without touching AuthGuard's
// pinned source or writing the live document a second time.
async function refreshPolicyCache(env,text) {
  const ns=env.AUTH_GUARD;
  if (!ns) return true;
  const r=await ns.get(ns.idFromName('auth')).fetch('https://auth-guard/',{
    method:'POST',body:JSON.stringify({op:'doc_put',name:'profiles',text})
  });
  return r.ok && (await r.json()).ok===true;
}
import { routeScope } from './policy-writer.js';
import { followScope } from './policy-follow.js';
import { keyId } from './profiles.js';
import { policyDigests } from './policy-digest.js';

export const policyOn = env => env.POLICY_COPY === 'on' && !!env.POLICY_BOOK && !!env.STATE;
export const followOn = env => env.POLICY_FOLLOW === 'on' && policyOn(env);
export const policyScope = env => followOn(env) ? routeScope(followScope(env,true,book),book) : env;
export const policyPath = '/admin/api/policy/';
function book(env) {
  const namespace = env.POLICY_BOOK;
  return namespace.get(namespace.idFromName('profiles'));
}
async function snapshot(env) {
  const text = await env.STATE.get('profiles');
  if (typeof text !== 'string') throw new Error('No profiles snapshot');
  return text;
}
export async function seedPolicy(env, cron = false) {
  if (!policyOn(env)) return;
  const text = await snapshot(env);
  return cron && followOn(env) ? book(env).seed(text, true) : book(env).seed(text);
}

// Neither an exception nor a raw RPC result is an admin response.
function metadata(value) {
  const {revision, digest, last_seed_at} = value;
  if (!Number.isSafeInteger(revision) || revision < 0 ||
      !(revision === 0 ? digest === null : validHash(digest)) ||
      !(last_seed_at === null || new Date(last_seed_at).toISOString() === last_seed_at)) throw new Error();
  const mode=value.mode;
  if (!['kv','follow','book'].includes(mode)) throw new Error();
  const {outstanding_markers=0,marker_generation=0}=value;
  if (![outstanding_markers,marker_generation].every(n=>Number.isSafeInteger(n)&&n>=0)) throw new Error();
  return {mode,revision,digest,last_seed_at,publish_pending:value.publish_pending===true,
    behind:value.behind===true,fenced:value.fenced===true,outstanding_markers,marker_generation};
}
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function rows(map,ids) {
  return Object.fromEntries(ids.map(id => {
    if (!/^[a-f0-9]{16}$/.test(id)) throw new Error();
    const row = map[id];
    if (row === undefined || (row.stored === false && row.sha256 === null)) return [id,{stored:false,sha256:null}];
    if (row.stored !== true || !validHash(row.sha256)) throw new Error();
    return [id,{stored:true,sha256:row.sha256}];
  }));
}
// Repeat-until-stable rather than holding the state lease over an RPC.
// This is a point-in-time comparison, not a future flip authorization.
export async function compareUnderLock(env, known, detail = true) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await snapshot(env);
    const copy = detail ? await book(env).digests(known) : await book(env).status();
    if (before === await snapshot(env)) return {kv:await policyDigests(before,known),copy};
  }
  throw new Error('Unstable profiles snapshot');
}
function counters(value) {
  const out = {};
  for (const k of ['followed','gap','would_conflict']) {
    const n = value?.[k] ?? 0;
    if (!Number.isSafeInteger(n) || n < 0) throw new Error();
    out[k] = n;
  }
  out.seed_equal = typeof value?.seed_equal === 'boolean' ? value.seed_equal : null;
  return out;
}
export async function policyResponse(env, action, clientKeys) {
  if (!policyOn(env)) throw new Error();
  if (action === 'seed') {
    const result = await seedPolicy(env);
    return {...metadata(result),changed:result.changed === true};
  }
  const known = await Promise.all(clientKeys(env).map(key => keyId(key)));
  const detail = action === 'digests';
  const {kv,copy} = await compareUnderLock(env,known,detail);
  const result = {...metadata(copy), kv_digest:kv.sha256, identical:kv.sha256 === copy.digest};
  const ids = [...new Set([...Object.keys(kv.connections),...(detail ? Object.keys(copy.connections) : [])])].sort();
  result.count = ids.length;
  result.follow = followOn(env);
  if (result.follow) {
    if(copy.mode==='book' && typeof copy.stop_intent==='string' && Number.isFinite(Date.parse(copy.stop_intent)))
      result.stop_intent=copy.stop_intent;
    const age=copy.oldest_marker_age_ms;
    result.oldest_marker_age_ms=result.outstanding_markers && Number.isSafeInteger(age) && age>=0 ? age : null;
  }
  result.counters = counters(copy.counters);
  if (result.fenced && result.publish_pending) {
    result.blocked=true;
    result.warning='BLOCKED: live permissions differ from the pending write. Review both versions before publishing.';
  } else if (result.publish_pending) result.warning='saved, not yet in force (publishing)';
  else if (result.behind) result.warning='live copy behind the store';
  else if (result.fenced) result.warning='live copy differs';
  if (detail) {
    result.kv = rows(kv.connections,ids);
    result.book = rows(copy.connections,ids);
    result.different = ids.filter(id => result.kv[id].sha256 !== result.book[id].sha256);
    result.identical = result.identical && !result.different.length;
  }
  return result;
}

function reviewKey({revision,live_digest,pending_digest}) {
  if (!Number.isSafeInteger(revision) || revision<1 || !validHash(live_digest) || !validHash(pending_digest)) throw new Error();
  return {revision,live_digest,pending_digest};
}
export async function policyArchive(env,action,body) {
  if (!followOn(env)) throw new Error();
  const headers={'cache-control':'no-store','x-content-type-options':'nosniff'};
  if (action==='reviews') {
    const {offset}=body;
    if (!Number.isSafeInteger(offset) || offset<0) throw new Error();
    const rows=await book(env).reviews(offset);
    return Response.json({reviews:rows.slice(0,25).map(reviewKey),more:rows.length>25},{headers});
  }
  const {side}=body;
  if (action!=='download' || !['live','pending'].includes(side)) throw new Error();
  const key=reviewKey(body), digest=key[side+'_digest'];
  const bytes=await book(env).reviewBytes(key,side);
  if (bytes===null) return new Response(null,{status:404,headers});
  if (!(bytes instanceof ArrayBuffer)) throw new Error();
  const hash=await crypto.subtle.digest('SHA-256',bytes);
  if (Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')!==digest) throw new Error();
  return new Response(bytes,{headers:{...headers,'content-type':'application/octet-stream',
    'content-disposition':`attachment; filename="policy-${key.revision}-${side}-${digest}.json"`}});
}

// Only admin.js calls this, after a fresh session check and the JSON/CSRF checks.
export async function policyRevision(env) {
  try {
    const {revision} = await book(env).status();
    if (Number.isSafeInteger(revision)) return revision;
  } catch {}
  return 'unavailable';
}
export async function policyControl(env,action,body,clientKeys) {
  const refused={ok:false,error:'Compare copies again before continuing.'};
  if (!followOn(env) || body?.confirm!==action) return refused;
  const stub=book(env);
  if (action==='retry') {
    const r=await stub.retry();
    if(r.fenced && r.publish_pending)return {ok:false,blocked:true,error:'BLOCKED: compare and review both versions.'};
    return {ok:true,publish_pending:r.publish_pending===true,...(r.guardWarning?{warning:r.guardWarning}:{})};
  }
  const proof=await policyResponse(env,'digests',clientKeys);
  if(action==='reconcile') {
    if(!proof.blocked || proof.mode!=='book' || proof.outstanding_markers || body.from!=='book' ||
       body.reviewed!==true || proof.revision!==body.revision || proof.kv_digest!==body.digest ||
       proof.digest!==body.prior || !validHash(body.prior) || !validHash(body.digest))return refused;
    const result=await stub.reconcile(body.digest,body.prior,body.revision);
    if(result?.ok!==true || result.revision!==proof.revision || result.publish_pending!==false)
      return {ok:false,error:'BLOCKED: publication not confirmed. Compare copies again.'};
    return {ok:true,revision:proof.revision,publish_pending:false,...(result.guardWarning?{warning:result.guardWarning}:{})};
  }
  if(action==='clear-stop'){
    if(proof.mode!=='book'||body.from!=='book'||!proof.stop_intent||body.intent!==proof.stop_intent||
       !validHash(body.digest)||!validHash(body.prior)||body.digest!==proof.kv_digest||body.prior!==proof.digest)return refused;
    const result=await stub.clearStopIntent(body.digest,body.prior,body.intent);
    return result?.ok===true?{ok:true}:refused;
  }
  if(proof.blocked)return {ok:false,blocked:true,error:proof.warning};
  if (proof.publish_pending) return {ok:false,error:'saved, not yet in force (publishing)'};
  if (proof.kv_digest!==body.digest || proof.digest!==body.prior || proof.mode!==body.from) return refused;
  if (action==='clear') {
    if (!proof.identical || proof.mode==='book' || proof.behind || proof.fenced || !proof.outstanding_markers ||
        proof.marker_generation!==body.generation || proof.outstanding_markers!==body.count) return refused;
    const r=await stub.clearMarkers(proof.digest,proof.marker_generation);
    return r.ok && r.cleared===proof.outstanding_markers ? {ok:true,cleared:r.cleared} : refused;
  }
  if (action==='reseed') {
    if (proof.behind || (proof.mode==='book' && !proof.fenced)) return refused;
    const r=await stub.reseed(body.digest,body.prior);
    return r.ok ? {ok:true,changed:r.changed===true} : refused;
  }
  if (action!=='mode' || proof.outstanding_markers || !proof.identical || proof.behind || !validHash(body.digest) ||
      body.mode!==(proof.mode==='book'?'kv':'book')) return refused;
  if (body.mode==='kv') {
    const live=await snapshot(env);
    if ((await policyDigests(live)).sha256!==body.digest || !await refreshPolicyCache(env,live)) return refused;
  }
  const r=await stub.setMode(body.mode,body.digest,proof.mode);
  return r.ok ? {ok:true,mode:body.mode} : refused;
}

export const writerControls = `<p><button id="policyFlip" type="button" disabled>Flip to new store</button>
<button id="policyBack" type="button" disabled>Flip back to KV</button>
<button id="policyRetry" type="button" disabled>Retry publication</button>
<button id="policyReconcile" type="button" hidden disabled>Review and publish pending version</button>
<button id="policyClear" type="button" disabled>Clear stuck markers</button>
<button id="policyClearStop" type="button" hidden disabled>Clear Stop intent</button></p>
<p><button id="policyReviews" type="button">List archived versions</button>
<select id="policyVersion" aria-label="Archived policy version" disabled></select>
<button id="policyDownload" type="button" disabled>Download selected JSON</button></p>
<p id="policyArchiveResult" role="status">Private permissions. Keep downloaded files secure. Downloading does not restore a version.</p>`;
export const policyPanel = `<h3>Policy store</h3>
<p class="muted">Calls use the live KV copy. Compare before switching writers or re-seeding. Only the owner should change the writer.</p>
<p><button type="button" id="policyCheck">Compare copies</button> <button type="button" id="policySeed">Re-seed copy</button></p>
<p role="status" aria-live="polite" id="policyResult">Choose Compare copies to check the stored rules.</p>`;

// Inserted into the existing nonced script. Never put policy data in HTML.
export const policyScript = `
if ($('policyCheck')) {
  const check = $('policyCheck'), seed = $('policySeed'), out = $('policyResult');
  const list=$('policyReviews'), versions=$('policyVersion'), download=$('policyDownload'), message=$('policyArchiveResult');
  if (list) {
    let offset=0;
    list.addEventListener('click',async()=>{
      list.disabled=download.disabled=versions.disabled=true;
      if (!offset) versions.replaceChildren();
      try {
        const {s,d}=await api('/admin/api/policy/reviews',{offset});
        if (s!==200) throw new Error();
        for (const key of d.reviews) for (const side of ['live','pending']) {
          const option=document.createElement('option');
          option.textContent='Revision '+key.revision+' · '+side+' · '+key[side+'_digest'];
          option.value=JSON.stringify({...key,side});
          versions.append(option);
        }
        offset=d.more?offset+d.reviews.length:0;
        list.textContent=offset?'Load more archived versions':'List archived versions';
        message.textContent=versions.length?'Private permissions. Keep downloaded files secure.':'No archived versions.';
      } catch { message.textContent='Archive unavailable.'; }
      finally { list.disabled=false;download.disabled=versions.disabled=!versions.length; }
    });
    download.addEventListener('click',async()=>{
      list.disabled=download.disabled=versions.disabled=true;
      try {
        const key=JSON.parse(versions.value);
        const r=await fetch('/admin/api/policy/download',{method:'POST',credentials:'same-origin',cache:'no-store',
          headers:{'content-type':'application/json','x-admin':'1'},body:versions.value});
        if(r.status===401)clearEditorSession();
        if (!r.ok || r.headers.get('content-type')!=='application/octet-stream') throw new Error();
        const a=document.createElement('a');
        a.download='policy-'+key.revision+'-'+key.side+'-'+key[key.side+'_digest']+'.json';
        a.href=URL.createObjectURL(await r.blob());
        try { a.click(); } finally { setTimeout(()=>URL.revokeObjectURL(a.href),1000); }
        message.textContent='Verified download started. Keep the file secure.';
      } catch { message.textContent='Download unavailable or could not be verified.'; }
      finally { list.disabled=download.disabled=versions.disabled=false; }
    });
  }
  const compare = async reseed => {
    const flip=$('policyFlip'), back=$('policyBack'), retry=$('policyRetry');
    const clear=$('policyClear');
    const reconcile=$('policyReconcile');
    const clearStop=$('policyClearStop');
    const controls=[flip,back,retry,clear,reconcile,clearStop].filter(Boolean);
    const last=check.proof;
    check.proof=null;
    for (const button of controls) button.disabled=true;
    check.disabled=seed.disabled=true;
    const fetchProof=async()=>{
      const {s,d}=await api('/admin/api/policy/digests');
      if(s!==200 || typeof d.identical!=='boolean') throw new Error();
      return d;
    };
    const render=(d,prefix='')=>{
      const c=d.counters;
      out.textContent=prefix+'All connections identical: '+(d.identical?'yes':'no')+' ('+d.count+'). Mode: '+d.mode+
        '. Revision: '+d.revision+'. Last seed: '+(d.last_seed_at||'not seeded')+'.'+
        (d.different.length?' Different IDs: '+d.different.join(', '):'')+
        ' Follow: '+(d.follow?'on':'off')+'. followed: '+c.followed+', gap: '+c.gap+', would_conflict: '+c.would_conflict+
        ', seed_equal: '+(c.seed_equal===null?'not checked':c.seed_equal?'yes':'no')+'.'+(d.warning?' '+d.warning:'');
      if (d.follow) out.textContent+=' Outstanding write markers: '+d.outstanding_markers+'.';
      if (d.follow && d.outstanding_markers) out.textContent+=' Oldest marker age: '+
        (d.oldest_marker_age_ms===null?'unknown':Math.floor(d.oldest_marker_age_ms/1000)+' s')+'.';
    };
    try {
      let prefix='';
      if (reseed) {
        const d=reseed===true ? await fetchProof() : last;
        if (!d) throw new Error();
        render(d);
        const action=reseed===true ? (d.follow?'reseed':'seed') : ['retry','clear','clear-stop','reconcile'].includes(reseed)?reseed:'mode';
        const question=action==='mode' ? (reseed==='book'?'Flip to new store? Future saves will go through the new store.':'Flip back to KV for future saves?') :
          action==='reconcile'?'RISKY CHANGE: replace live permissions with pending revision '+d.revision+'? Access may expand. Both versions will be archived. Confirm only after reviewing the changes. Different IDs: '+(d.different.join(', ')||'document metadata')+'. Live digest: '+d.kv_digest+'. Pending digest: '+d.digest+'.':
          action==='clear-stop'?'Clear Stop intent from '+d.stop_intent+'? Only after verifying no Stop is running. This does not resume agents.':
          action==='clear'?'Clear '+d.outstanding_markers+' stuck write markers? Confirm only after checking no save or sign-in is still running. This removes the protection against switching during a write.':
          action==='retry'?'Retry publishing the latest saved permissions to KV?':'Re-seed from live KV? This replaces the stored copy. Investigate unexpected differences first.';
        if (!confirm('All connections identical: '+(d.identical?'yes':'no')+' ('+d.count+'). '+question)) { if(d.blocked)check.proof=d;return; }
        const reply=await api('/admin/api/policy/'+action,{confirm:action,...(action==='clear-stop'?{intent:d.stop_intent}:{}),...(action==='reconcile'?{reviewed:true,revision:d.revision}:{}),mode:reseed,from:d.mode,digest:d.kv_digest,prior:d.digest,generation:d.marker_generation,count:d.outstanding_markers});
        if (reply.s!==200) {out.textContent=reply.d.error||'Compare copies again.';return;}
        if(action==='reconcile'){
          if(reply.d?.ok!==true||reply.d.revision!==d.revision||reply.d.publish_pending!==false)throw new Error();
          prefix='Reviewed pending version published. Both versions archived. ';
        }
        if(action==='clear') prefix='Cleared '+reply.d.cleared+' stuck markers. ';
        if(reseed===true) prefix=reply.d.changed?'Copy refreshed. ':'Copy already current. ';
      }
      const d=await fetchProof();render(d,prefix);check.proof=d;
      if (flip && d.follow) {
        const ready=d.identical && !d.publish_pending && !d.behind;
        if(clearStop)clearStop.hidden=clearStop.disabled=!d.stop_intent;
        if(d.stop_intent)out.textContent+=' Unconfirmed Stop intent: '+d.stop_intent+'.';
        clear.disabled=!ready || d.mode==='book' || d.fenced || !d.outstanding_markers;
        flip.disabled=!ready || !!d.outstanding_markers || d.mode==='book';back.disabled=!ready || d.mode!=='book';
        retry.disabled=!!d.blocked||d.mode!=='book'||!(d.publish_pending||d.behind);
        if(reconcile){
          reconcile.hidden=!d.blocked;
          reconcile.disabled=!d.blocked||d.mode!=='book'||!!d.outstanding_markers;
        }
      }
    } catch { out.textContent='Policy comparison unavailable. Compare copies again.'; }
    finally {
      check.disabled=false;
      const d=check.proof;
      seed.disabled=!!d && (d.publish_pending||d.behind||(d.mode==='book'&&!d.fenced));
    }
  };
  if ($('policyFlip')) {
    $('policyFlip').addEventListener('click',()=>compare('book'));
    $('policyBack').addEventListener('click',()=>compare('kv'));
    $('policyRetry').addEventListener('click',()=>compare('retry'));
    $('policyReconcile')?.addEventListener('click',()=>compare('reconcile'));
    $('policyClearStop')?.addEventListener('click',()=>compare('clear-stop'));
    $('policyClear').addEventListener('click',()=>compare('clear'));
  }
  check.addEventListener('click', () => compare(false));
  seed.addEventListener('click', () => compare(true));
}
`;
