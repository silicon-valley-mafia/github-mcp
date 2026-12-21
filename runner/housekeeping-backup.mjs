// Backup before Actions housekeeping deletes runs (Deepesh 2026-12-11: "back it up to github-mcp-artifacts and delete").
// Lists the target's runs through the github_api tool, picks the ones the clean-up may delete (completed and older
// than the newest keep_latest - the same rule actions_cleanup uses) and commits their records as JSON lines to
// BACKUP_REPO under actions-runs/<owner>/<repo>/<yyyy-mm-dd>T<hhmm>Z-pN.jsonl. Records only (no logs): workflow,
// branch, commit, event, result, times, link. The runner's own job logs are already kept by the log keeper.
// callTool(name, args) -> { data } | { error } is injected (housekeeping.mjs passes its MCP client).

export const RUN_FIELDS = ["id", "name", "path", "run_number", "run_attempt", "event", "status", "conclusion",
  "head_branch", "head_sha", "display_title", "actor", "created_at", "updated_at", "run_started_at", "html_url"];
const RETRYABLE = /RUNNER_STARTING|OUTCOME_UNKNOWN|retryable|QUEUE_TIMEOUT|^queue full\n/i;

// Plain records from GitHub run objects (actor may be a login string (verbosity minimal) or an object).
export function runRecord(r) {
  const out = {};
  for (const k of RUN_FIELDS) {
    let v = r ? r[k] : undefined;
    if (k === "actor" && v && typeof v === "object") v = v.login || null;
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// Runs actions_cleanup may delete: everything after the newest `keep` (newest first), completed only.
export function pickDeletable(runsNewestFirst, keep) {
  const seen = new Set();
  const uniq = [];
  for (const r of runsNewestFirst) { if (r && !seen.has(r.id)) { seen.add(r.id); uniq.push(r); } }
  uniq.sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0) || b.id - a.id);
  return uniq.slice(Math.max(0, keep)).filter((r) => r.status === "completed");
}

// JSON lines split into parts of at most maxBytes each (a single huge line still gets its own part).
export function toJsonlParts(records, maxBytes = 150000) {
  const parts = [];
  let cur = "";
  for (const rec of records) {
    const line = JSON.stringify(rec) + "\n";
    if (cur && Buffer.byteLength(cur) + Buffer.byteLength(line) > maxBytes) { parts.push(cur); cur = ""; }
    cur += line;
  }
  if (cur) parts.push(cur);
  return parts;
}

async function call(callTool, name, args, { tries = 6, sleep, waitMs }) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    const r = await callTool(name, args);
    if (!r.error) return r;
    last = r;
    if (!RETRYABLE.test(r.error)) return r;
    await sleep(waitMs);
  }
  return last;
}

// Returns { records, files, paths } or { error }. Nothing is deleted here; the caller deletes only after success.
export async function backupRuns({ callTool, owner, repo, keep, workflow = "", backupRepo, now = new Date(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), waitMs = 20000, maxPages = 60, maxBytes = 150000 }) {
  const bm = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(String(backupRepo || "").trim());
  if (!bm) return { error: "BACKUP_REPO must be owner/repo" };
  const base = workflow
    ? `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs`
    : `/repos/${owner}/${repo}/actions/runs`;
  const all = [], seen = new Set();
  for (let page = 1; page <= maxPages; page++) {
    const r = await call(callTool, "github_api", { method: "GET", path: `${base}?per_page=100&page=${page}`,
      verbosity: "minimal", fields: RUN_FIELDS }, { sleep, waitMs });
    if (r.error) return { error: `listing runs (page ${page}): ${r.error}` };
    const d = r.data && r.data.data !== undefined ? r.data.data : r.data;
    const runs = d && Array.isArray(d.workflow_runs) ? d.workflow_runs : null;
    if (!runs) return { error: `listing runs (page ${page}): unexpected reply` };
    all.push(...runs);
    for (const run of runs) seen.add(run.id);
    // Deletions can leave holes even on the first page.
    if (!runs.length || (Number.isSafeInteger(d.total_count) && seen.size >= d.total_count)) break;
    if (page === maxPages) return { error: `more than ${maxPages * 100} runs; raise maxPages` };
  }
  const recs = pickDeletable(all, keep).map(runRecord);
  if (!recs.length) return { records: 0, files: 0, paths: [] };
  const stamp = now.toISOString().slice(0, 16).replace(/:/g, "") + "Z"; // 2026-12-11T0740Z
  const dir = `actions-runs/${owner}/${repo}`;
  const parts = toJsonlParts(recs, maxBytes);
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    const path = `${dir}/${stamp}-p${i + 1}.jsonl`;
    const w = await call(callTool, "commit_files", { owner: bm[1], repo: bm[2], branch: "main",
      message: `housekeeping backup: ${owner}/${repo} run records part ${i + 1}/${parts.length}`,
      files: [{ path, text: parts[i] }], idempotency_key: `hk-${owner}-${repo}-${stamp}-p${i + 1}` }, { sleep, waitMs });
    if (w.error) return { error: `writing backup part ${i + 1}: ${w.error}` };
    if (w.data?.written !== true) return { error: 'Backup commit not confirmed' };
    paths.push(path);
  }
  return { records: recs.length, files: paths.length, paths,
    attempts: recs.filter(r=>Number.isSafeInteger(r.run_attempt) && r.run_attempt>0).map(r=>`${r.id}:${r.run_attempt}`) };
}
