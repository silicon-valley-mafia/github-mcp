// A fresh scope is inherited by the settings, lock and mirror env wrappers.
// Never put a queue on a shared Worker env or instrumentation on a KV row.
const pending = Symbol('policy observations');
export function followScope(env, enabled, resolveBook) {
  if (!enabled) return env;
  const scope = Object.create(env);
  Object.defineProperty(scope, pending, {value:{bases:new WeakMap(), writes:[], resolveBook}});
  return scope;
}
export function tracking(env) { return !!env[pending]; }
export function rememberBase(env, data, text) {
  env[pending].bases.set(data, text);
}
export function notePolicyPut(env, data, text, kind) {
  const queue = env[pending];
  if (!queue) return;
  queue.writes.push({base:queue.bases.get(data) ?? null, text, kind});
  // Initial key seeding and the requested save can reuse the same object.
  queue.bases.set(data, text);
}
async function digest(text) {
  if (text === null) return null;
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
export function flushPolicy(env, ctx) {
  const queue = env[pending];
  if (!queue?.writes.length) return;
  const batch = queue.writes.splice(0);
  // A later turn, not an inline digest or RPC. Preserve commit order within
  // the request. Failure of one handoff must not suppress a later write.
  const job = new Promise(resolve=>setTimeout(resolve,0)).then(async()=>{
    for (const {base,text,kind} of batch) {
      try {
        const hash = await digest(base);
        await queue.resolveBook(env).observe(hash,text,kind);
      } catch { /* diagnostic only; the periodic comparison can repair gaps */ }
    }
  }).catch(()=>{});
  try { ctx.waitUntil(job); } catch { /* never replace a classic response */ }
}
