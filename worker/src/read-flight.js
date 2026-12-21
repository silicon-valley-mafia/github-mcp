// One instance per document kind. Keys are raw bindings, never request
// proxies or connection IDs. Only parsed data crosses the promise boundary.
export const readOwner = Symbol('hot read owner');

export async function bounded(work, ms) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Hot read timed out')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export function readFlights() {
  let slots = new WeakMap();
  function slot(raw) {
    if (!slots.has(raw)) slots.set(raw, {generation:0});
    return slots.get(raw);
  }
  return {
    reset() { slots = new WeakMap(); },
    invalidate(raw) {
      const s = slot(raw);
      s.generation++;
      delete s.active;
    },
    async read(env, ms, load, publish, changed, version) {
      const raw = env.__rawState || env.STATE;
      const s = slot(raw);
      let entry = s.active;
      const owner = env[readOwner];
      if (entry && (entry.version !== version || Date.now() < entry.at || Date.now()-entry.at >= ms)) {
        s.generation++;
        entry = null;
      }
      const generation = s.generation;
      const valid = () => slots.get(raw) === s && s.generation === generation;
      const joining = !!entry;
      if (!entry) {
        entry = s.active = {version, at:Date.now()};
        // Never pass a request signal into shared I/O. If the initiating
        // request disconnects, retain just this bounded operation for peers.
        const keep = () => owner.ctx?.waitUntil?.(entry.promise.catch(() => {}));
        entry.promise = (async () => {
          try {
            const result = await bounded(load(() => {
              // An unconfirmed fallback is fresh for existing waiters only.
              if (s.active === entry) delete s.active;
            }), ms);
            if (!valid()) return;
            return publish(result, entry.at);
          } finally {
            if (s.active === entry) delete s.active;
            owner?.signal?.removeEventListener('abort', keep);
          }
        })();
        if (owner?.signal?.aborted) keep();
        else owner?.signal?.addEventListener('abort', keep, {once:true});
      }
      // Check again at consumption: a save can land after publication
      // but before a particular waiter resumes. Never revive that result.
      let value;
      // Keep a follower-local deadline even if the host tears down the
      // leader's invocation (and its timer) without an abort notification.
      try { value = await (joining ? bounded(entry.promise, ms) : entry.promise); }
      catch (err) { if (valid()) throw err; }
      return valid() ? value : changed();
    },
  };
}
