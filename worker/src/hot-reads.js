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
export async function callPolicy(env, load) {
  const raw = binding(env);
  const old = policies.get(raw);
  if (fresh(old)) return old.value;
  const entry = {};
  policies.set(raw, entry);
  const at = Date.now();
  // Reconcile recent classic saves through the same guard copy used by
  // locked writers. Never override a newer KV revision with an older copy.
  const [data, doc] = await Promise.all([load(), env.__recentProfile()]);
  if (policies.get(raw) !== entry) {
    const current = policies.get(raw);
    return fresh(current) ? current.value : load();
  }
  if (!doc || typeof doc.has !== 'boolean') return data;
  let value = project(data);
  if (doc.has) {
    if (doc.gone) return data;
    const saved = project(JSON.parse(doc.text));
    if (!saved) return data;
    if (!value || (saved.updated_at && (!value.updated_at || saved.updated_at >= value.updated_at))) value = saved;
  }
  if (!value) return data;
  Object.assign(entry, {value, at});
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
  const value = await env.STATE.get('tools',{type:'json',cacheTtl:30});
  if (catalogs.get(raw) !== entry) {
    const current = catalogs.get(raw);
    return fresh(current) ? current.value : value;
  }
  if (value?.hash && Array.isArray(value.tools)) Object.assign(entry, {value, at});
  return value;
}
