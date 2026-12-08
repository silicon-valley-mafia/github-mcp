// #172 (b): keep the runner's own GitHub Actions job logs beyond GitHub's log retention.
// Every LOG_KEEP_EVERY_MIN minutes (first sweep LOG_KEEP_FIRST_MIN after start) the runner lists the newest finished runs
// of its own workflow and copies each finished job's log, byte-exact, to
//   LOG_KEEP_REPO : runner-logs/<yyyy-mm>/run-<run_id>-job-<job_id>.txt
// when that file is not there yet. Off unless LOG_KEEP_REPO (owner/repo) is set. The GitHub calls run as internal area
// "logs" (INTERNAL_TOKEN; default the reserve App), so they never use the caller's limits. A run that is still going
// (this runner's own) is skipped until a later sweep - usually the next runner's, after the hand-over.
const REPO_RE = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;

export function logKeepConfig(env = process.env) {
  const m = REPO_RE.exec(String(env.LOG_KEEP_REPO || "").trim());
  const src = REPO_RE.exec(String(env.GITHUB_REPOSITORY || "").trim());
  // GITHUB_WORKFLOW_REF = owner/repo/.github/workflows/<file>@<ref>
  const wf = String(env.LOG_KEEP_WORKFLOW || (/\/\.github\/workflows\/([^@/]+)@/.exec(String(env.GITHUB_WORKFLOW_REF || "")) || [])[1] || "").trim();
  const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) && v !== "" && v !== undefined ? Math.min(hi, Math.max(lo, Math.floor(n))) : d; };
  const cfg = {
    enabled: false,
    dest: m ? { owner: m[1], repo: m[2] } : null,
    source: src ? { owner: src[1], repo: src[2] } : null,
    workflow: wf || null,
    recent: num(env.LOG_KEEP_RECENT, 5, 1, 30),
    max_per_sweep: num(env.LOG_KEEP_MAX_PER_SWEEP, 6, 1, 50),
    every_min: num(env.LOG_KEEP_EVERY_MIN, 30, 5, 720),
    first_min: num(env.LOG_KEEP_FIRST_MIN, 3, 0, 120),
    folder: "runner-logs",
  };
  if (!String(env.LOG_KEEP_REPO || "").trim() || String(env.LOG_KEEP_REPO).trim().toLowerCase() === "off") cfg.why = "LOG_KEEP_REPO not set";
  else if (!m) cfg.why = "LOG_KEEP_REPO is not owner/repo";
  else if (!src) cfg.why = "GITHUB_REPOSITORY not set (not running in GitHub Actions)";
  else if (!wf) cfg.why = "workflow file unknown (GITHUB_WORKFLOW_REF / LOG_KEEP_WORKFLOW)";
  else cfg.enabled = true;
  return cfg;
}

export const logPath = (folder, run, job) => `${folder}/${String(run.run_started_at || run.created_at || "").slice(0, 7) || "unknown"}/run-${run.id}-job-${job.id}.txt`;

// gh(method, path, body, opts) - opts.raw returns the bytes. commit({ owner, repo, branch, message, files:[{path, bytes}] }).
export function makeLogKeeper({ gh, commit, config, log = () => {} }) {
  const stats = { enabled: !!config.enabled, why: config.why || null, sweeps: 0, copied: 0, errors: 0, last_sweep: null, last_error: null, last_copied: null };
  let running = null;
  let branch = null;

  async function listing(dest, dir, cache) {
    if (cache.has(dir)) return cache.get(dir);
    let names = new Set();
    try {
      const r = await gh("GET", `/repos/${dest.owner}/${dest.repo}/contents/${dir}`);
      if (Array.isArray(r.data)) names = new Set(r.data.map((e) => e.name));
    } catch (e) { if (!/404|Not Found/i.test(String(e && e.message))) throw e; }
    cache.set(dir, names);
    return names;
  }

  async function sweepOnce() {
    const { source: s, dest: d, workflow, recent, max_per_sweep, folder } = config;
    const out = { checked_runs: 0, copied: [], present: 0, skipped_running: 0, errors: [] };
    if (!branch) branch = (await gh("GET", `/repos/${d.owner}/${d.repo}`)).data.default_branch || "main";
    const runs = (await gh("GET", `/repos/${s.owner}/${s.repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?status=completed&per_page=${recent}`)).data.workflow_runs || [];
    const cache = new Map();
    for (const run of runs) {
      if (out.copied.length >= max_per_sweep) break;
      out.checked_runs++;
      let jobs = [];
      try { jobs = (await gh("GET", `/repos/${s.owner}/${s.repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`)).data.jobs || []; }
      catch (e) { out.errors.push(`run ${run.id}: ${String(e && e.message).slice(0, 120)}`); continue; }
      for (const job of jobs) {
        if (out.copied.length >= max_per_sweep) break;
        if (job.status !== "completed") { out.skipped_running++; continue; }
        if (job.conclusion === "skipped") continue;
        const p = logPath(folder, run, job);
        const dir = p.slice(0, p.lastIndexOf("/"));
        const name = p.slice(p.lastIndexOf("/") + 1);
        if ((await listing(d, dir, cache)).has(name)) { out.present++; continue; }
        try {
          const bytes = await gh("GET", `/repos/${s.owner}/${s.repo}/actions/jobs/${job.id}/logs`, undefined, { raw: true });
          const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || "");
          if (!buf.length) { out.errors.push(`job ${job.id}: empty log (expired?)`); continue; }
          await commit({ owner: d.owner, repo: d.repo, branch, message: `runner log: run ${run.id} job ${job.id} (${buf.length} B)`, files: [{ path: p, bytes: buf }] });
          cache.get(dir).add(name);
          out.copied.push({ path: p, bytes: buf.length });
        } catch (e) { out.errors.push(`job ${job.id}: ${String(e && e.message).slice(0, 160)}`); }
      }
    }
    return out;
  }

  // One sweep at a time; a second call while one runs gets the same promise.
  function sweep() {
    if (!config.enabled) return Promise.resolve({ disabled: config.why });
    if (running) return running;
    running = sweepOnce().then((r) => {
      stats.sweeps++; stats.copied += r.copied.length; stats.errors += r.errors.length; stats.last_sweep = new Date().toISOString();
      if (r.copied.length) stats.last_copied = r.copied[r.copied.length - 1].path;
      if (r.errors.length) stats.last_error = r.errors[0];
      if (r.copied.length || r.errors.length) log(`log keeper: copied ${r.copied.length} job log(s), ${r.errors.length} error(s)${r.errors.length ? ": " + r.errors[0] : ""}`);
      return r;
    }, (e) => {
      stats.sweeps++; stats.errors++; stats.last_sweep = new Date().toISOString(); stats.last_error = String(e && e.message).slice(0, 200);
      log(`log keeper: sweep failed: ${stats.last_error}`);
      return { error: stats.last_error };
    }).finally(() => { running = null; });
    return running;
  }

  function start() {
    if (!config.enabled) { log(`log keeper: off (${config.why})`); return () => {}; }
    log(`log keeper: on, every ${config.every_min} min -> ${config.dest.owner}/${config.dest.repo}/${config.folder}/`);
    const t1 = setTimeout(sweep, config.first_min * 60000); t1.unref?.();
    const t2 = setInterval(sweep, config.every_min * 60000); t2.unref?.();
    return () => { clearTimeout(t1); clearInterval(t2); };
  }

  return { sweep, start, stats: () => ({ ...stats, dest: config.dest ? `${config.dest.owner}/${config.dest.repo}` : null, every_min: config.every_min }) };
}
