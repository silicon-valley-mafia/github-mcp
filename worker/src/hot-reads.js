// No credentials, grant records, admin state or authorization decisions here.
import {readFlights} from './read-flight.js';
import {recoveringGuards} from './auth-guard.js';
const profileReads = readFlights(), toolReads = readFlights();
export const POLICY_MS = 5000;
const CATALOG_MS = 30000;
let policies = new WeakMap(), catalogs = new WeakMap();
// Keep only the revision floor across unconfirmed reads, never their policy.
let revisions = new WeakMap(), lastWarning = -Infinity;
export class ProfilePending extends Error {}
function observe(raw, revision) {
  if (revision && revision > (revisions.get(raw) || '')) revisions.set(raw, revision);
}
const binding = env => env.__rawState || env.STATE;
export function resetHotReads() { profileReads.reset(); toolReads.reset(); revisions = new WeakMap(); lastWarning = -Infinity; policies = new WeakMap(); catalogs = new WeakMap(); }
const fresh = (slot, ttl) => slot && Date.now() >= slot.at && Date.now() - slot.at < ttl;
function project(data) {
  if (!data?.seeded || !data.connections) return null;
  const {seeded, connections, code_guard, updated_at, version} = data;
  return {seeded, connections, code_guard, updated_at, version, paused:!!data.paused};
}
export function policyChanged(raw, data, proof) {
  profileReads.invalidate(raw);
  observe(raw, data?.updated_at);
  policies.delete(raw);
  const value = project(data);
  if (value) policies.set(raw, {at: Date.now(), value:structuredClone(value), saved:true,proof});
}
// Reuse the existing 120 s guard copy. One doc_get on a policy miss;
// no new receipt. An unavailable guard cannot extend the lifetime of a hit.
const firstTimeout=new WeakSet();
async function recentProfile(env, proof) {
  // Bound even a stub or response body that ignores cancellation.
  const signal = AbortSignal.timeout(1500);
  const recovering=recoveringGuards.has(env.AUTH_GUARD);
  const doc=await Promise.race([fetchProfile(env, signal, proof,recovering), new Promise(resolve =>
    signal.addEventListener('abort', () => resolve(null), {once:true}))]);
  const guard=env.AUTH_GUARD;
  // One slow lookup still uses fresh KV, but must not retire every
  // isolate's proof. Explicit failures and missed writes remain immediate.
  if(!doc && signal.aborted){
    if(firstTimeout.has(guard))recoveringGuards.add(guard);
    firstTimeout.add(guard);
  } else {
    firstTimeout.delete(guard);
    if(!doc)recoveringGuards.add(guard);
    else if(recovering && typeof doc.has==='boolean')recoveringGuards.delete(guard);
  }
  return doc;
}
async function fetchProfile(env, signal, proof,recover) {
  try {
    const ns = env.AUTH_GUARD;
    const stub = ns.get(ns.idFromName('auth'));
    const r = await stub.fetch('https://auth-guard/', {method:'POST',
      signal,body:JSON.stringify({op:'doc_get',name:'profiles',hot:true,ifProfile:recover?undefined:proof,recover})});
    if (!r.ok) return null;
    const tag=r.headers.get('x-profile-proof');
    const until=Number(r.headers.get('x-profile-until')) || undefined;
    if(r.status===204)return !recover && proof && tag===proof ? {matched:true,until} : {};
    if (r.headers.get('x-profile-text') === '1') return {has:true,text:await r.text(),proof:tag,until};
    // Neither legacy JSON nor a required-revision marker is a proof.
    const d=await r.json();
    return {has:d?.has,text:d?.text,required:d?.required,gone:d?.gone};
  } catch { return null; }
}
export async function callPolicy(env, id, load) {
  const raw = binding(env);
  const old = policies.get(raw);
  // Never infer the default tier from absence in a cached document.
  const usable = slot => fresh(slot, POLICY_MS) && (!slot.until || Date.now()<slot.until) && (id == null || Object.hasOwn(slot.value.connections,id))
    && (!revisions.has(raw) || slot.value.updated_at >= revisions.get(raw));
  if (usable(old)) return old.value;
  const known=id!=null && old && Object.hasOwn(old.value.connections,id);
  const proof=known && old.value.updated_at && old.value.updated_at===revisions.get(raw) &&
    Date.now()>=old.at ? old.proof : undefined;
  try {
    const answer=await profileReads.read(env, POLICY_MS, async seal => {
      if (proof) {
        const doc=await recentProfile(env,proof);
        if(doc?.matched)return {doc};
        // Close admission before starting an outage read: no waiter may
        // receive a fallback KV snapshot started before it arrived.
        if(!doc)seal();
        return {snapshot:await checkedSnapshot(raw,doc,load),doc};
      }
      // Observe rejection immediately even if the guard hangs. A solo read
      // started after its caller arrived; a joined outage needs a new get
      // after closing admission so every waiter has a fresh snapshot.
      const first = load().then(snapshot => ({snapshot}), error => ({error}));
      const doc = await recentProfile(env);
      if (!doc && seal()) return {snapshot:await load(), doc};
      const result = await first;
      if ('error' in result) {
        rememberRequired(raw,doc);
        throw result.error;
      }
      return {snapshot:result.snapshot, doc};
    }, ({snapshot,doc},at) => resolvePolicy(raw,old,snapshot,doc,at),
    () => callPolicy(env,id,load), revisions.get(raw),
    ({snapshot,doc},at) => resolvePolicy(raw,old,snapshot,doc,at,false));
    // A missing-ID follower may have joined a known-ID validation. Force
    // its original fresh path rather than applying a default to absence.
    if(!known && answer===old?.value)return callPolicy(env,id,load);
    return answer;
  } catch (error) {
    if (error instanceof ProfilePending) throw error;
    throw new ProfilePending();
  }
  // A newer guard reply is still a revision floor if KV fails. The next
  // refresh must not accept an older KV document during a guard outage.
  function rememberRequired(raw,doc) {
    if(doc?.required)observe(raw,doc.required);
    if(doc?.has && typeof doc.text==='string'){
      try { observe(raw,JSON.parse(doc.text)?.updated_at); } catch { /* fail below */ }
    }
  }
  async function checkedSnapshot(raw,doc,load) {
    try { return await load(); }
    catch(error) { rememberRequired(raw,doc); throw error; }
  }
}
function resolvePolicy(raw, old, snapshot, doc, at, cache = true) {
  if(doc?.matched){
    if(!old?.proof || policies.get(raw)!==old || old.value.updated_at!==revisions.get(raw) ||
       Date.now()<at || Date.now()-at>=POLICY_MS)throw new ProfilePending();
    if(doc.until && Date.now()>=doc.until)throw new ProfilePending();
    if(cache)policies.set(raw,{...old,at,until:doc.until});
    return old.value;
  }
  let value = project(snapshot.data), saved;
  if (!doc) {
    const now = Date.now();
    if (now - lastWarning >= 60000) {
      lastWarning = now;
      console.warn('AuthGuard unavailable on profile refresh; checking fresh KV without caching.');
    }
    // A miss for a new ID can happen while other IDs are still warm.
    if (cache && policies.get(raw) === old) policies.delete(raw);
  } else {
    if (typeof doc.has !== 'boolean' || doc.gone || Date.now()-at >= POLICY_MS) throw new ProfilePending();
    observe(raw, doc.required);
    if (doc.has && doc.text !== snapshot.text) {
      if (typeof doc.text !== 'string') throw new ProfilePending();
      try { saved = old?.guardText === doc.text ? old.guardValue : project(JSON.parse(doc.text)); }
      catch { throw new ProfilePending(); }
      if (!saved) throw new ProfilePending();
      if (!value || !value.updated_at || saved.updated_at >= value.updated_at) value = saved;
    }
  }
  const floor = revisions.get(raw);
  if (floor && (!value?.updated_at || value.updated_at < floor)) throw new ProfilePending('Profile synchronization pending');
  observe(raw, value?.updated_at);
  if (cache && doc && value) {
    const slot=saved ? {value,at,guardText:doc.text,guardValue:saved} : {value,at};
    if(doc.has && doc.proof && typeof value.updated_at==='string' &&
       (value===saved || doc.text===snapshot.text))slot.proof=doc.proof;
    if(doc.until)slot.until=doc.until;
    policies.set(raw,slot);
  }
  return value || snapshot.data;
}

export function catalogChanged(env, value) {
  const raw = binding(env);
  toolReads.invalidate(raw);
  catalogs.delete(raw);
  if (value?.hash && Array.isArray(value.tools)) catalogs.set(raw, {at: Date.now(), value});
}
export async function callCatalog(env) {
  const raw = binding(env);
  const old = catalogs.get(raw);
  if (env.AUTH_GUARD && fresh(old,CATALOG_MS)) return old.value;
  // Only metadata, never a caller-filtered list. KV edge caching is not a
  // substitute for skipping get(): it still incurs a read on every invocation.
  return toolReads.read(env, CATALOG_MS,
    async () => {
      const result = await env.STATE.get('tools',env.AUTH_GUARD ? {type:'json',cacheTtl:30} : 'json');
      return typeof result === 'string' ? JSON.parse(result) : result;
    },
    (value,at) => {
      if (env.AUTH_GUARD && value?.hash && Array.isArray(value.tools)) catalogs.set(raw, {value, at});
      return value;
    }, () => callCatalog(env), !!env.AUTH_GUARD);
}
