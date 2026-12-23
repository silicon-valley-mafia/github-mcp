// #172 (b): keep the runner's own GitHub Actions job logs beyond GitHub's log retention.
// Every LOG_KEEP_EVERY_MIN minutes (first sweep LOG_KEEP_FIRST_MIN after start) the runner lists the newest finished runs
// of its own workflow and copies each finished job's log, byte-exact, to
//   LOG_KEEP_REPO : runner-logs/<yyyy-mm>/run-<run_id>-job-<job_id>.txt
// when that file is not there yet. Off unless LOG_KEEP_REPO (owner/repo) is set. The GitHub calls run as internal area
// "logs" (INTERNAL_TOKEN; default the reserve App), so they never use the caller's limits. A run that is still going
// (this runner's own) is skipped until a later sweep - usually the next runner's, after the hand-over.
// 2026-12-11 (#172 rest): the same commit adds a row to runner-logs/<yyyy-mm>/INDEX.md (run, job, times, result, commit,
// size, the stop summary's call/error counts). The row is built from the branch head of each commit attempt, so two
// runners copying at once (hand-over overlap) never drop each other's rows. Logs already in the folder without a row
// (copied before the index existed) get a short row at the next copy.
import { statsError, statsFailure } from './redact.mjs';
import { registry } from '../worker/src/storage-roles.js';
const REPO_RE = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;

export function logKeepConfig(env = process.env) {
  const m = REPO_RE.exec(String(env.LOG_KEEP_REPO || "").trim());
  const src = REPO_RE.exec(String(env.GITHUB_REPOSITORY || "").trim());
  // GITHUB_WORKFLOW_REF = owner/repo/.github/workflows/<file>@<ref>
  const wf = String(env.LOG_KEEP_WORKFLOW || (/\/\.github\/workflows\/([^@/]+)@/.exec(String(env.GITHUB_WORKFLOW_REF || "")) || [])[1] || "").trim();
  const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) && v !== "" && v !== undefined ? Math.min(hi, Math.max(lo, Math.floor(n))) : d; };
  const cfg = {
    enabled: false,
    old:registry(env).logs.old,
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

export const INDEX_NAME = "INDEX.md";
const NAME_RE = /^run-(\d+)-job-(\d+)\.txt$/;
const cellOf = (v) => String(v === undefined || v === null || v === "" ? "-" : v).replace(/[|\r\n]+/g, " ").slice(0, 120);
const when = (t) => (t ? String(t).replace("T", " ").replace(/\.\d+Z$|Z$/, "") : "");

// What the runner's stop summary (run.sh) says, read from the log text: requests served, tool calls, errors.
export function summaryOf(text) {
  const s = String(text || "");
  const req = /served (\d+) requests/.exec(s);
  const calls = /tool calls: (\d+) \((\d+) errors, (\d+) refused/.exec(s);
  const parts = [];
  if (req) parts.push(`${req[1]} requests`);
  if (calls) parts.push(`${calls[1]} calls, ${calls[2]} errors, ${calls[3]} refused`);
  return parts.join("; ");
}

export function indexRow(source, run, job, bytes, summary) {
  const name = `run-${run.id}-job-${job.id}.txt`;
  const runUrl = source ? `https://github.com/${source.owner}/${source.repo}/actions/runs/${run.id}` : "";
  return `| ${runUrl ? `[${run.id}](${runUrl})` : run.id} | ${job.id} | ${cellOf(when(job.started_at || run.run_started_at))} | ${cellOf(when(job.completed_at))} | ` +
    `${cellOf(job.conclusion)} | ${cellOf(run.head_sha ? String(run.head_sha).slice(0, 8) : "")} | ${cellOf(bytes)} | ${cellOf(summary)} | [log](${name}) |`;
}

const HEADER = (month) => [
  `# Runner job logs ${month}`,
  "",
  "Copied by the github-mcp runner's log keeper (runner/log-keeper.mjs). One row per copied job log; times in UTC.",
  "",
  "| run | job | started | ended | result | commit | bytes | stop summary | file |",
  "|---|---|---|---|---|---|---|---|---|",
];

// The INDEX.md text after adding `row` for `name`, plus short rows for `others` (log names already in the folder) that
// have none. Unchanged text when every row is already there.
export function updateIndex(old, month, name, row, others = []) {
  const lines = old && String(old).trim() ? String(old).replace(/\s+$/, "").split("\n") : HEADER(month);
  const has = (n) => lines.some((l) => l.includes(`](${n})`));
  const add = [];
  for (const o of [...others].sort()) {
    const m = NAME_RE.exec(o);
    if (!m || o === name || has(o)) continue;
    add.push(`| ${m[1]} | ${m[2]} | - | - | - | - | - | (copied before this index) | [log](${o}) |`);
  }
  if (!has(name)) add.push(row);
  return add.length ? [...lines, ...add].join("\n") + "\n" : String(old);
}

// Shared by the log writer and its isolated rollover proof. Return the actual
// repository so a caller can distinguish a history hit from a current copy.
export async function storedLog(gh,role,p,listing) {
  const dir=p.slice(0,p.lastIndexOf('/')),name=p.slice(p.lastIndexOf('/')+1);
  for(const spec of [role.repo,...role.old]) {
    const [owner,repo]=spec.split('/');
    const names=await listing({owner,repo},dir);
    if(names.has(name))return spec;
    if(names.size>=1000) {
      const file=await gh('GET',`/repos/${spec}/contents/${p}`,undefined,{allow:[404]});
      if(file.status!==404)return spec;
    }

  }
  return null;
}

export function logCommit(gh,commitChanges) {
  return ({owner,repo,branch,message,files,build})=>
    commitChanges(gh,{owner,repo,branch,message,build:build|| (async()=>files),skipUnchanged:true});
}

// gh(method, path, body, opts) - opts.raw returns the bytes. commit({ owner, repo, branch, message, files:[{path, bytes}] }).
export function makeLogKeeper({ gh, commit, config, live, writer, log = () => {} }) {
  const stats = { enabled: !!config.enabled, why: config.why || null, sweeps: 0, copied: 0, errors: 0, last_sweep: null, last_error: null, last_copied: null };
  let running = null;
  const branches = new Map();

  async function listing(dest, dir, cache) {
    const key=`${dest.owner}/${dest.repo}/${dir}`;
    if (cache.has(key)) return cache.get(key);
    let names = new Set();
    try {
      const r = await gh("GET", `/repos/${dest.owner}/${dest.repo}/contents/${dir}`);
      if (Array.isArray(r.data)) names = new Set(r.data.map((e) => e.name));
    } catch (e) { if (!/404|Not Found/i.test(String(e && e.message))) throw e; }
    cache.set(key, names);
    return names;
  }

  async function sweepOnce() {
    const { source: s, workflow, recent, max_per_sweep, folder } = config;
    const out = { checked_runs: 0, copied: [], present: 0, skipped_running: 0, errors: [] };
    const runs = (await gh("GET", `/repos/${s.owner}/${s.repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?status=completed&per_page=${recent}`)).data.workflow_runs || [];
    const cache = new Map(), staged=[];
    for (const run of runs) {
      if (out.copied.length >= max_per_sweep) break;
      out.checked_runs++;
      let jobs = [];
      try { jobs = (await gh("GET", `/repos/${s.owner}/${s.repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`)).data.jobs || []; }
      catch (e) { out.errors.push(`run ${run.id}: ${statsFailure(e,120)}`); continue; }
      for (const job of jobs) {
        if (out.copied.length >= max_per_sweep) break;
        if (job.status !== "completed") { out.skipped_running++; continue; }
        if (job.conclusion === "skipped") continue;
        const p = logPath(folder, run, job);
        const dir = p.slice(0, p.lastIndexOf("/"));
        const name = p.slice(p.lastIndexOf("/") + 1);
        const role=live ? await live.resolve('logs') : {repo:`${config.dest.owner}/${config.dest.repo}`,old:config.old||[]};
        const [owner,repo]=role.repo.split('/'),d={owner,repo};
        if (live || !branches.has(role.repo)) {
          const info=live ? await live.privateRepo(gh,role.repo) : (await gh('GET',`/repos/${role.repo}`)).data;
          branches.set(role.repo,info.default_branch||'main');
        }
        const branch=branches.get(role.repo);
        const copied=await storedLog(gh,role,p,(dest,folder)=>listing(dest,folder,cache));
        if(copied) {out.present++;continue;}
        try {
          const bytes = await gh("GET", `/repos/${s.owner}/${s.repo}/actions/jobs/${job.id}/logs`, undefined, { raw: true });
          const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || "");
          if (!buf.length) { out.errors.push(`job ${job.id}: empty log (expired?)`); continue; }
          const files = [{ path: p, bytes: buf }];
          const month = dir.slice(dir.lastIndexOf("/") + 1);
          const row = indexRow(s, run, job, buf.length, summaryOf(buf.toString("utf8")));
          const others = [...(await listing(d, dir, cache))];
          // build(head): the log + INDEX.md as it is at that head plus this row (re-run on every commit attempt)
          const build = async (head) => {
            let old = "";
            try {
              const r = await gh("GET", `/repos/${d.owner}/${d.repo}/contents/${dir}/${INDEX_NAME}${head ? `?ref=${encodeURIComponent(head)}` : ""}`);
              old = r && r.data && r.data.content ? Buffer.from(r.data.content, "base64").toString("utf8") : "";
            } catch (e) { if (!/404|Not Found/i.test(String(e && e.message))) throw e; }
            const next = updateIndex(old, month, name, row, others.filter((n) => n !== INDEX_NAME));
            return next === old ? files : [...files, { path: `${dir}/${INDEX_NAME}`, bytes: Buffer.from(next, "utf8") }];
          };
          if(writer){
            const id=writer.stage({...d,branch,files,index:{dir,month,name,row,others:others.filter(n=>n!==INDEX_NAME)}});
            staged.push({id,path:p});
          }else await commit({ owner: d.owner, repo: d.repo, branch, message: `runner log: run ${run.id} job ${job.id} (${buf.length} B)`, files, build });
          cache.get(`${role.repo}/${dir}`).add(name);
          out.copied.push({ path: p, bytes: buf.length });
        } catch (e) { await live?.failed(role.repo,e); out.errors.push(`job ${job.id}: ${statsFailure(e,160)}`); }
      }
    }
    await Promise.all(staged.map(async ({id,path})=>{
      try {await writer.confirm(id)}
      catch {out.copied=out.copied.filter(x=>x.path!==path);out.errors.push('Log delivery failed; journal retained')}
    }));
    return out;
  }

  // One sweep at a time; a second call while one runs gets the same promise.
  function sweep() {
    if (!config.enabled) return Promise.resolve({ disabled: config.why });
    if (running) return running;
    running = sweepOnce().then((r) => {
      stats.sweeps++; stats.copied += r.copied.length; stats.errors += r.errors.length; stats.last_sweep = new Date().toISOString();
      if (r.copied.length) stats.last_copied = r.copied[r.copied.length - 1].path;
      if (r.errors.length) stats.last_error = statsError(r.errors[0],200);
      if (r.copied.length || r.errors.length) log(`log keeper: copied ${r.copied.length} job log(s), ${r.errors.length} error(s)${r.errors.length ? ": " + r.errors[0] : ""}`);
      return r;
    }, (e) => {
      stats.sweeps++; stats.errors++; stats.last_sweep = new Date().toISOString(); stats.last_error = statsFailure(e,200);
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

  return { sweep, start, pending:()=>running, stats: () => ({ ...stats, dest: config.dest ? `${config.dest.owner}/${config.dest.repo}` : null, every_min: config.every_min }) };
}
