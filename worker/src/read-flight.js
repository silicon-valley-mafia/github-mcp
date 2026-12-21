// One instance per document kind. Keys are raw bindings, never request
// proxies or connection IDs. Only parsed data crosses the promise boundary.
export const readOwner = Symbol('hot read owner');
const JOIN_MS = 2000; // Do not let a lost invocation consume a whole cache window.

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
    if (!slots.has(raw)) slots.set(raw, {generation:0, sequence:0, published:0});
    return slots.get(raw);
  }
  return {
    reset() { slots = new WeakMap(); },
    invalidate(raw) {
      const s = slot(raw);
      s.generation++;
      delete s.active;
    },
    async read(env, ms, load, publish, changed, version, ownResult = value => value) {
      const raw = env.__rawState || env.STATE;
      const s = slot(raw);
      const ctx = env[readOwner]?.ctx;
      const share = typeof ctx?.waitUntil === 'function';
      let entry = share && s.active;
      const now = Date.now();
      if (s.version !== version) {
        s.version = version;
        if (s.sequence) s.generation++;
        delete s.active;
        entry = null;
      }
      // Age closes admission, not the generation. Existing callers still
      // finish on their original read, even under sustained slow storage.
      if (entry && (now < entry.at || now >= entry.expires || now >= entry.joinUntil)) entry = null;
      const generation = s.generation;
      const valid = () => slots.get(raw) === s && s.generation === generation;
      const joining = !!entry;
      if (!entry) {
        entry = {sequence:++s.sequence, at:now, expires:now+ms, joinUntil:now+Math.min(ms,JOIN_MS)};
        if (share) s.active = entry;
        entry.promise = (async () => {
          try {
            const result = await bounded(load(() => {
              // An unconfirmed fallback is fresh for existing waiters only.
              if (s.active === entry) delete s.active;
              return entry.joined;
            }), ms);
            if (!valid()) return;
            if (share && Date.now() >= entry.expires) throw new Error('Hot read timed out');
            // Validate/convert even a late answer, but never roll back a
            // newer publication. A failed replacement does not win.
            if (entry.sequence < s.published) return ownResult(result, entry.at);
            const value = publish(result, entry.at);
            s.published = entry.sequence;
            return value;
          } finally {
            if (s.active === entry) delete s.active;
          }
        })();
        // A disconnect need not fire an abort event. Retain work at creation,
        // or keep it private if this context can no longer accept work.
        if (share) {
          try { ctx.waitUntil(entry.promise.catch(() => {})); }
          catch { if (s.active === entry) delete s.active; }
        }
      } else {
        entry.joined = true;
      }
      // Check again at consumption: a save can land after publication
      // but before a particular waiter resumes. Never revive that result.
      let value;
      // Keep a follower-local deadline even if the host tears down the
      // leader's invocation (and its timer) without an abort notification.
      try { value = await (joining ? bounded(entry.promise, entry.expires-now) : entry.promise); }
      catch (err) { if (valid()) throw err; }
      return valid() ? value : changed();
    },
  };
}
