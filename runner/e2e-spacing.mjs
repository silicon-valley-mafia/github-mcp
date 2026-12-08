// makeSpacer({gapMs, now, sleep}) -> async wait(): resolves at once the first time, later only when at least gapMs
// have passed since the previous wait() resolved. Used by e2e-tools.mjs to space out repository-creating calls
// (GitHub's content-creation secondary limit is per account; TODO 164 part 3). gapMs <= 0 or NaN = no spacing.
export function makeSpacer({ gapMs, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const gap = Number.isFinite(gapMs) && gapMs > 0 ? gapMs : 0;
  let last = null;
  let chain = Promise.resolve();
  return function wait() {
    // Serialise callers so two parallel waits cannot both pass the gap check.
    const p = chain.then(async () => {
      if (gap && last !== null) {
        const left = last + gap - now();
        if (left > 0) await sleep(left);
      }
      last = now();
    });
    chain = p.catch(() => {});
    return p;
  };
}
