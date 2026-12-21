import {registry} from '../worker/src/storage-roles.js';
const REPO_RE = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;

export function storageConfig(env = process.env, view = registry(env)) {
  const num = (v, d, lo, hi) => { const n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : d; };
  const full = num(env.STORAGE_FULL_MB, 1000, 50, 5000);
  const warn = Math.min(num(env.STORAGE_WARN_MB, 800, 10, 5000), full);
  const seen = new Set();
  const repos = [];
  const add = (role, v) => {
    const m = REPO_RE.exec(String(v || "").trim());
    if (!m) return;
    const key = `${m[1]}/${m[2]}`.toLowerCase();
    if (seen.has(key)) { repos.find((r) => r.key === key).roles.push(role); return; }
    seen.add(key);
    repos.push({ key, owner: m[1], repo: m[2], roles: [role] });
  };
  for (const [role,{repo,old}] of Object.entries(view)) {
    add(({audit:'audit log',logs:'runner logs'})[role]||role,repo);
    for (const prior of old) add(role+' (old)',prior);
  }
  return { repos, warn_mb: warn, full_mb: full, every_min: num(env.STORAGE_EVERY_MIN, 360, 30, 1440), first_min: num(env.STORAGE_FIRST_MIN, 2, 0, 60),
    off: [env.STORAGE_WATCH,env.STORAGE_ROLLOVER].some(x=>String(x).toLowerCase()==='off') };
}

// level: "ok" | "warn" (>= warn_mb) | "full" (>= full_mb). GitHub reports size in KB.
export function storageLevel(sizeKb, cfg) {
  const mb = sizeKb / 1024;
  return mb >= cfg.full_mb ? "full" : mb >= cfg.warn_mb ? "warn" : "ok";
}

export function makeStorageWatch({ saving = () => false, gh, config, rollover, now = () => Date.now(), log = () => {} }) {
  const state = new Map(); // key -> { repo, roles, size_mb, level, checked_at, error }
  let running = null;
  async function checkOnce() {
    if (rollover) {
      try {
        const view=await rollover.refresh();
        config.repos=storageConfig({},view).repos;
        const pending=rollover.stats().pending;
        if(pending) await rollover.rotate(pending);
      } catch { log('storage coordinator unavailable; monitoring only'); }
    }
    for (const r of config.repos) {
      const prev = state.get(r.key);
      try {
        const d = (await gh("GET", `/repos/${r.owner}/${r.repo}`)).data || {};
        const kb = Number(d.size) || 0;
        const level = storageLevel(kb, config);
        state.set(r.key, { repo: `${r.owner}/${r.repo}`, roles: r.roles, size_mb: Math.round(kb / 102.4) / 10, level, checked_at: new Date(now()).toISOString() });
        if (level !== "ok" && (!prev || prev.level !== level)) log(`storage watch: ${r.owner}/${r.repo} (${r.roles.join(", ")}) is ${Math.round(kb / 1024)} MB - ${level} (warn ${config.warn_mb} MB, full ${config.full_mb} MB)`);
        if (level==='full' && rollover && r.roles.some(x=>!x.endsWith(' (old)'))) {
          await rollover.rotate(`${r.owner}/${r.repo}`);
          if (rollover.stats().error) state.get(r.key).error=rollover.stats().error;
        }
      } catch (e) {
        state.set(r.key, { ...(prev || { repo: `${r.owner}/${r.repo}`, roles: r.roles }), error: String(e && e.message).slice(0, 160), checked_at: new Date(now()).toISOString() });
      }
    }
    return stats();
  }
  function check() {
    if (config.off || !config.repos.length) return Promise.resolve(stats());
    if (!running) running = checkOnce().finally(() => { running = null; });
    return running;
  }
  function stats() {
    return { warn_mb: config.warn_mb, full_mb: config.full_mb, repos: config.repos.map((r) => state.get(r.key) || { repo: `${r.owner}/${r.repo}`, roles: r.roles, level: "unchecked" }),
      ...(rollover ? {rollover:rollover.stats(),roles:rollover.current()} : {}), ...(config.off ? { off: true } : {}) };
  }
  function start() {
    if (config.off || !config.repos.length) return () => {};
    const t1 = setTimeout(check, config.first_min * 60000); t1.unref?.();
    // Keep initial checks, explicit checks, pending recovery and warning/full checks.
    let skip = false;
    const t2 = setInterval(() => {
      const healthy = [...state.values()].every(row => row.level === 'ok' && !row.error);
      if (saving() && state.size && healthy && !rollover?.stats?.().pending && !skip) { skip = true; return; }
      skip = false;
      return check();
    }, config.every_min * 60000); t2.unref?.();
    return () => { clearTimeout(t1); clearInterval(t2); };
  }
  return { check, stats, start };
}
