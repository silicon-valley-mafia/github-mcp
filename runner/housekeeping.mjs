// Actions housekeeping through this deployment's Worker (as an MCP client): calls the actions_cleanup tool in
// batches until it is done. Used by .github/workflows/housekeeping.yml; works the same from any MCP client.
// Env: WORKER_URL, MCP_KEY, TARGET (owner/repo), MODE (runs | logs_artifacts), KEEP (default 5),
// DRY_RUN ("true" default), WORKFLOW (optional). Prints counts only (never run ids or repo names: public logs).
import { appendFileSync } from "node:fs";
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
// stops here. Only the runner's owner-controlled escape hatch permits unarchived cleanup.
const backupRepo = String(process.env.BACKUP_REPO || "").trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hide = (s) => String(s).replace(new RegExp(esc(target), "gi"), "<repo>").replace(backupRepo ? new RegExp(esc(backupRepo), "gi") : /$^/, "<backup repo>").slice(0, 300);
if (!args.dry_run) {
  if (backupRepo) {
    console.log(`::add-mask::${backupRepo}`);
    if (!/^[\w-]+\/[\w.-]+$/.test(backupRepo) || /\/\.{1,2}$/.test(backupRepo)) throw new Error('Invalid backup repository');
    args.backup_repo = backupRepo;
    args.archive_logs = process.env.ARCHIVE_LOGS !== 'false';
    // Check before writing even the metadata, and require an archive-aware runner before deleting.
    let info;
    for (let attempt = 0; attempt < 6; attempt++) {
      info = await callTool('github_api', { method: 'GET', path: `/repos/${backupRepo}`, fields: ['private', 'visibility'] });
      if (!info.error || !/RUNNER_STARTING|retryable/i.test(info.error)) break;
      await sleep(Number(process.env.RETRY_MS) || 20000);
    }
    const meta = info.data?.data ?? info.data;
    if (meta?.private !== true || meta.visibility && meta.visibility !== 'private') throw new Error('An accessible private backup repository is required');
    {
      const probe = await callTool('actions_cleanup', { ...args, dry_run: true });
      if (args.archive_logs ? probe.data?.archive_version !== 2 : !probe.data?.allow_unarchived) {
        throw new Error('Archive preflight failed; enable archiving and check runner version, configuration and permissions');
      }
    }
    const b = await backupRuns({ callTool, owner: args.owner, repo: args.repo, keep: args.keep_latest, workflow: args.workflow || "",
      backupRepo, waitMs: Number(process.env.RETRY_MS) || 20000 });
    if (b.error) { say(`**FAIL** (backup; nothing was deleted): ${hide(b.error)}`); process.exit(1); }
    say(`- backed up: ${b.records} run records in ${b.files} file(s) before deleting`);
  } else {
    if (process.env.ARCHIVE_LOGS === 'true') throw new Error('Archiving requires a private backup repository');
    args.archive_logs = false;
    const probe = await callTool('actions_cleanup', { ...args, dry_run: true });
    if (!probe.data?.allow_unarchived) throw new Error('Deletion refused: configure a private backup repository');
  }
}
const tot = { runs: 0, logs: 0, artifacts: 0, batches: 0 };
let failures = 0;
let missing = 0;
let gone = 0;
let last = null;
for (let i = 0; i < 60; i++) {
  // A cold runner may need multiple calls to populate its immutable manifest cache. Keep the
  // cursor fixed and count completed work, but do not carry a recovered lookup error forward.
  const archiveFailure = 'Archive lookup, commit or verification failed';
  let r;
  for (let attempt = 0; attempt < 3; attempt++) {
    r = await callTool('actions_cleanup', args);
    gone += r.data?.already_gone?.count || 0;
    const errors = r.data?.errors || [];
    const cold = r.error?.includes(archiveFailure) ||
      (errors.length && errors.every(message => message.startsWith(archiveFailure)));
    if (!cold || args.dry_run) break;
    if (attempt === 2) {
      say(`**FAIL**: ${archiveFailure} after 3 attempts`);
      process.exit(1);
    }
    if (r.data) {
      tot.runs += r.data.deleted_runs || 0;
      tot.logs += r.data.deleted_logs || 0;
      tot.artifacts += r.data.deleted_artifacts || 0;
      tot.batches++;
    }
    await sleep(Number(process.env.RETRY_MS) || 2000);
  }
  if (r.error) {
    // Starting / busy / a batch that ran too long: repeating is safe (the tool re-lists what is left).
    if (/RUNNER_STARTING|OUTCOME_UNKNOWN|retryable/i.test(r.error)) { await sleep(Number(process.env.RETRY_MS) || 20000); continue; }
    say(`**FAIL**: ${r.error.replace(new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "<repo>").slice(0, 300)}`);
    process.exit(1);
  }
  last = r.data;
  failures += last.errors?.length || 0;
  missing += last.logs_missing?.length || 0;
  tot.batches++;
  tot.runs += last.deleted_runs || 0; tot.logs += last.deleted_logs || 0; tot.artifacts += last.deleted_artifacts || 0;
  if (last.dry_run || last.done) break;
  if (last.errors?.length && !last.below_run_id && !last.stopped) break;
  if (last.stopped) { await sleep(60000); }
  if (last.below_run_id) args.below_run_id = last.below_run_id;
  else if (!last.stopped && !last.remaining) delete args.below_run_id;
}
if (!last) { say("**FAIL**: the runner never answered"); process.exit(1); }
say(`### Actions housekeeping (${args.mode}${args.dry_run ? ", dry run" : ""})`);
say(`- runs in scope: ${last.total_runs}; kept newest: ${last.kept.length}; skipped (not completed): ${last.skipped_not_completed.length}`);
if (args.dry_run) say(`- would process: ${last.candidates} runs`);
else say(`- deleted: ${tot.runs} runs, ${tot.logs} logs, ${tot.artifacts} artifacts in ${tot.batches} batches; done: ${last.done}; errors in last batch: ${last.errors.length}`);
if (missing) say(`- retained runs with missing logs (404): ${missing}`);
if (gone) say(`- already gone (run or artifact list returned 404): ${gone}`);
if (failures) say(`- errors across batches: ${failures}; retry from the top`);
if (!args.dry_run && (!last.done || failures)) process.exit(1);
