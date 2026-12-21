// Actions housekeeping through this deployment's Worker (as an MCP client): calls the actions_cleanup tool in
// batches until it is done. Used by .github/workflows/housekeeping.yml; works the same from any MCP client.
// Env: WORKER_URL, MCP_KEY, TARGET (owner/repo), MODE (runs | logs_artifacts), KEEP (default 5),
// DRY_RUN ("true" default), WORKFLOW (optional). Prints counts only (never run ids or repo names: public logs).
import { appendFileSync, readFileSync } from "node:fs";
import { backupRuns } from "./housekeeping-backup.mjs";

const base = String(process.env.WORKER_URL || "").replace(/\/+$/, "");
const key = String(process.env.MCP_KEY || "").split(/[\s,]+/).filter((k) => k.length >= 16)[0];
const target = String(process.env.TARGET || "").trim();
const m = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(target);
if (!base || !key || !m) { console.error("WORKER_URL, MCP_KEY and TARGET (owner/repo) are required"); process.exit(2); }
const args = {
  owner: m[1], repo: m[2], confirm: target,
  mode: process.env.MODE === "logs_artifacts" ? "logs_artifacts" : "runs",
  keep_latest: process.env.KEEP === undefined || process.env.KEEP === "" ? 5 : Number(process.env.KEEP),
  dry_run: String(process.env.DRY_RUN || "true").toLowerCase() !== "false",
  max_deletes: 60,
};
if (process.env.WORKFLOW) args.workflow = process.env.WORKFLOW;

const V = "2026-07-28";
let nextId = 1;
async function callTool(name, a) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`,
      "mcp-protocol-version": V, "mcp-method": "tools/call", "mcp-name": name,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: a,
      _meta: { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "housekeeping", version: "1" } } } }),
  });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch {
    const line = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).pop();
    try { body = line ? JSON.parse(line.slice(5)) : null; } catch {}
  }
  const res = body && body.result;
  const out = res && res.content && res.content[0] && res.content[0].text;
  if (!res) return { error: `HTTP ${r.status}: ${(body && body.error && body.error.message) || "no result"}` };
  if (res.isError) return { error: String(out || "tool error") };
  try { return { data: JSON.parse(out) }; } catch { return { data: out }; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s) => { console.log(s); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, s + "\n"); };

// Wake the runner (tool calls answer RUNNER_STARTING until it is up).
await callTool("wake_runner", {});

// Back up the records of the runs that may be deleted (BACKUP_REPO, e.g. the private artifacts repo). A failed backup
// stops here. Never request unarchived deletion.
const backupRepo = String(process.env.BACKUP_REPO || "").trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hide = (s) => String(s).replace(new RegExp(esc(target), "gi"), "<repo>").replace(backupRepo ? new RegExp(esc(backupRepo), "gi") : /$^/, "<backup repo>").slice(0, 300);
if (!args.dry_run) {
  if (backupRepo) {
    console.log(`::add-mask::${backupRepo}`);
    if (!/^[\w-]+\/[\w.-]+$/.test(backupRepo) || /\/\.{1,2}$/.test(backupRepo)) throw new Error('Invalid backup repository');
    args.backup_repo = backupRepo;
    args.archive_logs = true;
    await preflight();
  } else throw Error('Deletion refused: configure a private backup repository');
}
async function preflight() {
    // Check before writing even the metadata, and require an archive-aware runner before deleting.
    let info;
    for (let attempt = 0; attempt < 6; attempt++) {
      info = await callTool('github_api', { method: 'GET', path: `/repos/${backupRepo}`, fields: ['private', 'visibility'] });
      if (!info.error || !/RUNNER_STARTING|retryable|^queue full\n/i.test(info.error)) break;
      await sleep(Number(process.env.RETRY_MS) || 20000);
    }
    const meta = info.data?.data ?? info.data;
    if (meta?.private !== true || meta.visibility && meta.visibility !== 'private') throw new Error('An accessible private backup repository is required');
    {
      const probe = await callTool('actions_cleanup', { ...args, dry_run: true });
      if(probe.data?.destination_changed)throw Error('destination_changed: refresh backup configuration and restart');
      if (probe.data?.archive_version !== 2 || !probe.data.metadata_scope) {
        throw new Error('Archive preflight failed; enable archiving and check runner version, configuration and permissions');
      }
    }
}
if(!args.dry_run) {
    const b = await backupRuns({ callTool, owner: args.owner, repo: args.repo, keep: args.keep_latest, workflow: args.workflow || "",
      backupRepo, waitMs: Number(process.env.RETRY_MS) || 20000 });
    if (b.error) { say(`**FAIL** (backup; nothing was deleted): metadata listing or commit failed`); process.exit(1); }
    say(`- backed up: ${b.records} run records in ${b.files} file(s) before deleting`);
    args.backed_attempts=b.attempts??[];
}

const tot = { runs: 0, logs: 0, artifacts: 0, batches: 0, archived: 0, expired: 0, gone: 0 };
const missing = new Set(), retry = new Set(), persistent = new Set();
const archiveFailure = 'Archive lookup, commit or verification failed';
const validId = id => Number.isSafeInteger(id) && id > 0;
const pause = ms => sleep(Number(process.env.RETRY_MS) || ms);
const processed=new Set(), reasons=new Map();
let initial,last, capped = false, retried = 0;

function count(d) {
  initial??=d;last=d;
  for(const id of d.processed_ids||[])if(validId(id))processed.add(id);
  tot.batches++;
  tot.runs += d.deleted_runs || 0;
  tot.logs += d.deleted_logs || 0;
  tot.artifacts += d.deleted_artifacts || 0;
  tot.archived += d.archived_logs || 0;
  tot.expired += d.expired_logs || 0;
  tot.gone += d.already_gone?.count || 0;
  for (const id of d.logs_missing || []) missing.add(id);
}

// Batch-wide transport and cold-cache failures have no safe run ID. Retry
// the same cursor, separately from the one pass over run-specific errors.
async function batch(request, failures) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    let response;
    try { response = await callTool('actions_cleanup', request); }
    catch { response = { error: 'retryable transport failure' }; }
    const { data, error } = response;
    const errors = data?.errors || [];
    if (data) {
      if (typeof data.done !== 'boolean' || !Array.isArray(errors)) throw Error('Invalid cleanup answer');
      if (request.dry_run) return data;
      count(data);
      if(data.destination_changed){
        await preflight();
        throw Error('destination_changed: restart with a fresh metadata snapshot');
      }
      const failed = data.errored ?? [];
      if (!Array.isArray(failed) || failed.length > 50 ||
          failed.some(id => !validId(id) || (request.retry_run_ids && !request.retry_run_ids.includes(id)))) {
        throw Error('Invalid cleanup retry list');
      }
      for (const id of failed) {
        failures.add(id);
        const code=data.failure_reasons?.[id];
        if(typeof code==='string' && /^(log_download|metadata|recheck|artifact_list|artifact_delete|run_delete|log_delete):(http_[45]\d\d|invalid_zip|empty_unconfirmed|transport|timeout|changed|oversize|invalid|incomplete)$/.test(code))reasons.set(id,code);
      }
      if (errors.some(e => !e.startsWith(archiveFailure)) && !failed.length)
        throw Error('Unattributed cleanup error; check runner version');
    }
    const cold = error?.includes(archiveFailure) || errors.some(e => e.startsWith(archiveFailure));
    if (!error && !cold && data) return data;
    if (error && /permission|refus|unauthori[sz]ed|\b401\b|\b403\b/i.test(error))
      throw Error('Cleanup refused or permission denied');
    if (!cold && !/RUNNER_STARTING|OUTCOME_UNKNOWN|retryable|QUEUE_TIMEOUT|^queue full\n|HTTP 5\d\d/i.test(error))
      throw Error('Cleanup request failed');
    if (attempt === 3) throw Error(`${cold ? archiveFailure : 'Worker unavailable'} after 3 attempts`);
    await pause(cold ? 2000 : 20000);
  }
}

// ID groups are disjoint. A cursor can advance within a group but never
// escapes the filter, even if a run disappeared between listing and retry.
async function pass(ids) {
  const request = { ...args };
  if (ids) request.retry_run_ids = ids;
  // Log-only deletes never shrink the list. Allow the full metadata snapshot
  // to traverse multiple search windows, even with one artifact per run.
  const cap=request.mode==='logs_artifacts' ? 300 : 60;
  let stalls=0;
  for (let i = 0; i < cap; i++) {
    const d = await batch(request, ids ? persistent : retry);
    if(args.dry_run)initial=last=d;
    if (args.dry_run || d.done) return;
    if (d.below_created_at!==undefined) {
      const at=Date.parse(d.below_created_at), prior=Date.parse(request.below_created_at);
      if(!validId(d.below_run_id) || !Number.isFinite(at) || at>prior ||
          (at===prior && d.below_run_id>request.below_run_id)) throw Error('Invalid cleanup window');
      const same=at===prior && d.below_run_id===request.below_run_id;
      if(same && !d.stopped && !d.deleted_artifacts && !d.deadline_reached) throw Error('Cleanup listing made no progress');
      request.below_created_at=d.below_created_at;
      request.below_run_id=d.below_run_id;
    } else if (d.below_run_id) {
      request.below_run_id=d.below_run_id;
      delete request.below_created_at;
    } else if (!d.stopped && !d.remaining && d.not_listed) throw Error('Cleanup listing made no progress');
    if(d.deadline_reached && !d.processed_ids?.length && !d.deleted_artifacts && !d.archived_logs) {
      if(++stalls>=3) throw Error('Cleanup deadline reached without progress three times');
    } else stalls=0;
    if (d.stopped && i+1<cap) await pause(60000);
  }
  capped = true;
}

let fatal;
try {
  await pass();
  const ids = [...retry];
  for (let offset = 0; offset < ids.length; offset += 50) {
    const group = ids.slice(offset,offset+50);
    retried += group.length;
    await pass(group);
  }
} catch (e) { fatal = e; }
say(`### Actions housekeeping (${args.mode}${args.dry_run ? ", dry run" : ""})`);
for(const [label,snapshot] of [['initial',initial],['final',last]])if(snapshot)
  say(`- ${label} snapshot: ${snapshot.total_runs} runs in scope; kept newest: ${snapshot.kept.length}; skipped (not completed): ${snapshot.skipped_not_completed.length}`);
const counts = new Map();
if (args.dry_run && last) say(`- would process: ${last.candidates} runs`);
if (!args.dry_run) {
  say(`- deleted: ${tot.runs} runs, ${tot.logs} logs, ${tot.artifacts} artifacts in ${tot.batches} batches`);
  say(`- archived: ${tot.archived}; expired: ${tot.expired}; logs_missing: ${missing.size}; already_gone: ${tot.gone}`);
  say(`- retried: ${retried}; still failing: ${persistent.size}`);
  say(`- cumulative distinct runs processed: ${processed.size}`);
  for(const id of persistent){const code=reasons.get(id)||'unknown';counts.set(code,(counts.get(code)||0)+1);}
  for(const [code,n] of counts)say(`- persistent ${code}: ${n}`);
  if (capped) say('- batch cap reached; continues next run');
}
if (fatal) say(`**FAIL**: ${hide(fatal.message)}`);
// Only the weekly workflow can report a partial, and only after every
// persistent error has appeared under a concrete reason in the step summary.
const weekly = process.env.HK_WEEKLY_SUMMARY === 'true' && !args.dry_run &&
  process.env.GITHUB_STEP_SUMMARY && process.env.GITHUB_OUTPUT;
if (weekly && capped) appendFileSync(process.env.GITHUB_OUTPUT, 'incomplete=true\n');
if (weekly && !fatal && !capped && persistent.size && [...persistent].every(id => reasons.has(id))) {
  say('**Partial**: persistent failures by reason above.');
  // Each target runs in a separate process within the same Actions step. The last output wins.
  const previous = readFileSync(process.env.GITHUB_OUTPUT, 'utf8').split('\n').filter(line => line.startsWith('reason_counts=')).at(-1);
  if (previous) {
    for (const [code, n] of Object.entries(JSON.parse(previous.slice('reason_counts='.length)))) {
      counts.set(code, (counts.get(code) || 0) + n);
    }
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `partial=true\nreason_counts=${JSON.stringify(Object.fromEntries(counts))}\n`);
} else if (fatal || persistent.size) process.exitCode = 1;
