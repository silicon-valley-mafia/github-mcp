// No credentials, grant records, admin state or authorization decisions here.
// A new entry object is a generation fence: a get racing a save cannot
// repopulate the slot after invalidation. Never share pending I/O across requests.
const POLICY_MS = 5000;
const CATALOG_MS = 30000;
let policies = new WeakMap(), catalogs = new WeakMap();
const binding = env => env.__rawState || env.STATE;
export function resetHotReads() { policies = new WeakMap(); catalogs = new WeakMap(); }
const fresh = (slot, ttl) => slot && Date.now() >= slot.at && Date.now() - slot.at < ttl;
function project(data) {
  if (!data?.seeded || !data.connections) return null;
  const {seeded, connections, code_guard, updated_at, version} = data;
  return {seeded, connections, code_guard, updated_at, version, paused:!!data.paused};
}
export function policyChanged(raw, data) {
  policies.delete(raw);
  const value = project(data);
  if (value) policies.set(raw, {at: Date.now(), value:structuredClone(value), saved:true});
}
// Reuse the existing 120 s guard copy. One doc_get on a policy miss;
// no new receipt. An unavailable guard cannot extend the lifetime of a hit.
async function recentProfile(env) {
  try {
    const ns = env.AUTH_GUARD;
    const stub = ns.get(ns.idFromName('auth'));
    const r = await stub.fetch('https://auth-guard/', {method:'POST',
      signal:AbortSignal.timeout(1500),body:JSON.stringify({op:'doc_get',name:'profiles',hot:true})});
    if (!r.ok) return null;
    if (r.headers.get('x-profile-text') === '1') return {has:true,text:await r.text()};
    return await r.json();
  } catch { return null; }
}
export async function callPolicy(env, id, load) {
  const raw = binding(env);
  const old = policies.get(raw);
  // Never infer the default tier from absence in a cached document.
  if (fresh(old, POLICY_MS) && (id == null || Object.hasOwn(old.value.connections,id))) return old.value;
  const at = Date.now();
  const [snapshot, doc] = await Promise.all([load(), recentProfile(env)]);
  const current = policies.get(raw);
  if (current !== old && current?.saved && fresh(current,POLICY_MS)) return current.value;
  if (!doc || typeof doc.has !== 'boolean' || doc.gone || Date.now()-at >= POLICY_MS) {
    throw Error('Cannot confirm current connection policy. Retry shortly.');
  }
  let value = project(snapshot.data);
  if (doc.required && (!value?.updated_at || value.updated_at < doc.required)) throw Error('Profile synchronization pending');
  if (doc.has && doc.text !== snapshot.text) {
    if (typeof doc.text !== 'string') throw Error('Invalid guarded profile');
    const saved = old?.guardText === doc.text ? old.guardValue : project(JSON.parse(doc.text));
    if (!saved) throw Error('Invalid guarded profile');
    if (!value || !value.updated_at || saved.updated_at >= value.updated_at) value = saved;
    if (old?.value?.updated_at && (!value.updated_at || old.value.updated_at > value.updated_at)) throw Error('Profile synchronization pending');
    if (current === old) policies.set(raw,{value,at,guardText:doc.text,guardValue:saved});
  } else {
    if (old?.value?.updated_at && (!value?.updated_at || old.value.updated_at > value.updated_at)) throw Error('Profile synchronization pending');
    if (value && current === old) policies.set(raw,{value,at});
  }
  return value || snapshot.data;
}

export function catalogChanged(env, value) {
  const raw = binding(env);
  catalogs.delete(raw);
  if (value?.hash && Array.isArray(value.tools)) catalogs.set(raw, {at: Date.now(), value});
}
export async function callCatalog(env) {
  const raw = binding(env);
  if (!env.AUTH_GUARD) return env.STATE.get('tools','json');
  const old = catalogs.get(raw);
  if (fresh(old,CATALOG_MS)) return old.value;
  const entry = {};
  catalogs.set(raw, entry);
  const at = Date.now();
  // Only metadata, never a caller-filtered list. KV edge caching is not a
  // substitute for skipping get(): it still incurs a read on every invocation.
  const result = await env.STATE.get('tools',{type:'json',cacheTtl:30});
  const value = typeof result === 'string' ? JSON.parse(result) : result;
  if (catalogs.get(raw) !== entry) {
    const current = catalogs.get(raw);
    return fresh(current,CATALOG_MS) ? current.value : value;
  }
  if (value?.hash && Array.isArray(value.tools)) Object.assign(entry, {value, at});
  return value;
}
