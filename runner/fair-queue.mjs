// The arrival array orders writes. The Map rotates waiting connections only.
export function makeTurns(waiting) {
  const counts = new Map();
  return {
    count: id => counts.get(id) || 0,
    add(id) {
      counts.set(id, (counts.get(id) || 0) + 1);
    },
    remove(id, served) {
      const left = counts.get(id) - 1;
      if (served || !left) counts.delete(id);
      if (left) counts.set(id, left);
    },
    next(runnable) {
      const candidates = new Map(), seen = new Set();
      for (let i = 0; i < waiting.length; i++) {
        const { key, id } = waiting[i];
        if (!runnable(key) || seen.has(key)) continue;
        // Even when its owner already has a candidate, this write must
        // exclude every later writer to the same branch from this turn.
        if (key !== null) seen.add(key);
        if (!candidates.has(id)) candidates.set(id, i);
        if (candidates.size === counts.size) break;
      }
      for (const id of counts.keys()) if (candidates.has(id)) return candidates.get(id);
      return -1;
    },
  };
}
