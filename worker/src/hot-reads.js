// No credentials, grant records, admin state or authorization decisions here.
// A new entry object is a generation fence: a get racing a save cannot
// repopulate the slot after invalidation. Never share pending I/O across requests.
const TTL = 30000;
let policies = new WeakMap(), catalogs = new WeakMap();
const binding = env => env.__rawState || env.STATE;
export function resetHotReads() { policies = new WeakMap(); catalogs = new WeakMap(); }
const fresh = slot => slot && Date.now() >= slot.at && Date.now() - slot.at < TTL;
function project(data) {
  if (!data?.seeded || !data.connections) return null;
  const {seeded, connections, code_guard, updated_at, version} = data;
  return {seeded, connections, code_guard, updated_at, version};
}
export function policyChanged(raw, text) {
  policies.delete(raw);
  if (typeof text !== 'string') return;
  try {
    const value = project(JSON.parse(text));
    if (value) policies.set(raw, {at: Date.now(), value});
  } catch { /* do not cache malformed or incomplete writes */ }
}
// Reuse the existing 120 s guard copy. One doc_get on a policy miss;
// no new receipt. An unavailable guard cannot extend the lifetime of a hit.
async function recentProfile(env) {
  try {
    const ns = env.AUTH_GUARD;
    const stub = ns.get(ns.idFromName('auth'));
    const r = await stub.fetch('https://auth-guard/', {method:'POST',
      signal:AbortSignal.timeout(1500),body:JSON.stringify({op:'doc_get',name:'profiles'})});
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
export async function callPolicy(env, load) {
  const raw = binding(env);
  const old = policies.get(raw);
  if (fresh(old)) return old.value;
  // Concurrent cold loads share a generation, not a request-owned stream.
  const entry = old?.loading ? old : {loading:true};
  policies.set(raw, entry);
  const at = Date.now();
  // Reconcile recent classic saves through the same guard copy used by
  // locked writers. Never override a newer KV revision with an older copy.
  const [data, doc] = await Promise.all([load(), recentProfile(env)]);
  if (policies.get(raw) !== entry) {
    const current = policies.get(raw);
    return fresh(current) ? current.value : load();
  }
  if (!doc || typeof doc.has !== 'boolean') return data;
  let value = project(data);
  if (doc.has) {
    if (doc.gone) throw Error('Profile document removed; retry after synchronization.');
    const saved = project(JSON.parse(doc.text));
    if (!saved) return data;
    if (!value || (saved.updated_at && (!value.updated_at || saved.updated_at > value.updated_at))) value = saved;
  }
  if (!value) return data;
  if (entry.loading && at + TTL > Date.now()) policies.set(raw, {value, at});
  return value;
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
  if (fresh(old)) return old.value;
  const entry = {};
  catalogs.set(raw, entry);
  const at = Date.now();
  // Only metadata, never a caller-filtered list. KV edge caching is not a
  // substitute for skipping get(): it still incurs a read on every invocation.
  const result = await env.STATE.get('tools',{type:'json',cacheTtl:30});
  const value = typeof result === 'string' ? JSON.parse(result) : result;
  if (catalogs.get(raw) !== entry) {
    const current = catalogs.get(raw);
    return fresh(current) ? current.value : value;
  }
  if (value?.hash && Array.isArray(value.tools)) Object.assign(entry, {value, at});
  return value;
}
