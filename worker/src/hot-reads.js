// No credentials, grant records, admin state or authorization decisions here.
import {readFlights} from './read-flight.js';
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
export function policyChanged(raw, data) {
  profileReads.invalidate(raw);
  observe(raw, data?.updated_at);
  policies.delete(raw);
  const value = project(data);
  if (value) policies.set(raw, {at: Date.now(), value:structuredClone(value), saved:true});
}
// Reuse the existing 120 s guard copy. One doc_get on a policy miss;
// no new receipt. An unavailable guard cannot extend the lifetime of a hit.
async function recentProfile(env) {
  // Bound even a stub or response body that ignores cancellation.
  const signal = AbortSignal.timeout(1500);
  return Promise.race([fetchProfile(env, signal), new Promise(resolve =>
    signal.addEventListener('abort', () => resolve(null), {once:true}))]);
}
async function fetchProfile(env, signal) {
  try {
    const ns = env.AUTH_GUARD;
    const stub = ns.get(ns.idFromName('auth'));
    const r = await stub.fetch('https://auth-guard/', {method:'POST',
      signal,body:JSON.stringify({op:'doc_get',name:'profiles',hot:true})});
    if (!r.ok) return null;
    if (r.headers.get('x-profile-text') === '1') return {has:true,text:await r.text()};
    return await r.json();
  } catch { return null; }
}
export async function callPolicy(env, id, load) {
  const raw = binding(env);
  const old = policies.get(raw);
  // Never infer the default tier from absence in a cached document.
  const usable = slot => fresh(slot, POLICY_MS) && (id == null || Object.hasOwn(slot.value.connections,id))
    && (!revisions.has(raw) || slot.value.updated_at >= revisions.get(raw));
  if (usable(old)) return old.value;
  try {
    return await profileReads.read(env, POLICY_MS, async seal => {
      // Observe rejection immediately even if the guard hangs. A solo read
      // started after its caller arrived; a joined outage needs a new get
      // after closing admission so every waiter has a fresh snapshot.
      const first = load().then(snapshot => ({snapshot}), error => ({error}));
      const doc = await recentProfile(env);
      if (!doc && seal()) return {snapshot:await load(), doc};
      const result = await first;
      if ('error' in result) throw result.error;
      return {snapshot:result.snapshot, doc};
    }, ({snapshot,doc},at) => resolvePolicy(raw,old,snapshot,doc,at),
    () => callPolicy(env,id,load), revisions.get(raw),
    ({snapshot,doc},at) => resolvePolicy(raw,old,snapshot,doc,at,false));
  } catch (error) {
    if (error instanceof ProfilePending) throw error;
    throw new ProfilePending();
  }
}
function resolvePolicy(raw, old, snapshot, doc, at, cache = true) {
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
    policies.set(raw, saved ? {value,at,guardText:doc.text,guardValue:saved} : {value,at});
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
