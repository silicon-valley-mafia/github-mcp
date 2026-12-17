// Re-run CI jobs GitHub dropped for lack of a runner (owner idea 2026-12-15). Live that night: queued macOS jobs on
// PRs #423/#424/#425 were dropped again and again - check-run annotation "The job was not acquired by Runner of type
// hosted even after multiple attempts" + "Due to capacity constraints, jobs targeting macOS arm64 runners may experience
// longer queue times." wait_for_checks rerun_cancelled only helps while someone is waiting; this runs from the Worker's
// 5-minute cron, so it also works when nobody is watching (GitHub's own "schedule" trigger is unreliable here, see
// schedule-backstop.js).
//
// What counts as dropped: a COMPLETED run whose conclusion is "failure" while every job that did not pass was cancelled
// before any step ran, without a runner (noRunnerOnly). A run someone cancelled, or a newer push replaced, ends
// "cancelled" instead and is left alone; a run with one real failure is left alone (a re-run never hides a failure).
// Only the newest run per workflow + branch + event is looked at (an older commit's run is not worth a macOS runner),
// at most RERUN_DROPPED_MAX re-runs per run (GitHub's run_attempt), at most 5 re-runs per tick, one tick every
// RERUN_DROPPED_MINUTES. Uses MCP_GH_PAT (POST .../runs/{id}/rerun-failed-jobs re-runs exactly the cancelled jobs).
// Worker variables: RERUN_DROPPED=off (switch off), RERUN_DROPPED_REPOS="owner/a,owner/b" (default: GH_REPO),
// RERUN_DROPPED_MAX 1..5 (3), RERUN_DROPPED_MINUTES 5..60 (10), RERUN_DROPPED_HOURS look-back 1..48 (12).
import { noRunnerOnly } from "./admin-status.js";

export const RERUN_KEY = "rerun_dropped";
const EVENTS = new Set(["pull_request", "push", "merge_group"]);
const PER_TICK = 5;
const num = (v, d, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : d; };

export function rerunConfig(env) {
  const repos = String(env.RERUN_DROPPED_REPOS || env.GH_REPO || "").split(/[\s,]+/).filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r));
  return {
    on: String(env.RERUN_DROPPED || "on").toLowerCase() !== "off",
    repos: [...new Set(repos)].slice(0, 10),
    max: num(env.RERUN_DROPPED_MAX, 3, 1, 5),
    minutes: num(env.RERUN_DROPPED_MINUTES, 10, 5, 60),
    hours: num(env.RERUN_DROPPED_HOURS, 12, 1, 48),
  };
}

/** Newest run per workflow + branch + event (runs come newest first), only CI events. */
export function newestRuns(runs) {
  const seen = new Set(), out = [];
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r || !EVENTS.has(r.event)) continue;
    const k = `${r.workflow_id}|${r.head_branch}|${r.event}`;
    if (seen.has(k)) continue;
    seen.add(k); out.push(r);
  }
  return out;
}

// f: the fetch to use for every call to GitHub. Default: the global fetch, as always. The cron hands in one that counts its calls.
function gh(env, path, init = {}, f = fetch) {
  return f(`https://api.github.com/repos/${path}`, {
    ...init,
    headers: { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp",
      ...(init.body ? { "content-type": "application/json" } : {}) },
    signal: AbortSignal.timeout(15000),
  });
}
async function json(r) { try { return await r.json(); } catch { return {}; } }
async function drain(r) { try { await r.body?.cancel(); } catch { /* nothing to free */ } }

// -> { result: "off" | "wait" | "error: .." | "ok", reran: [...], skipped: [...] }
export async function rerunDroppedTick(env, now = new Date(), f = fetch) {
  const cfg = rerunConfig(env);
  if (!cfg.on) return { result: "off" };
  if (!cfg.repos.length || !env.MCP_GH_PAT) return { result: "error: GH_REPO / MCP_GH_PAT not set" };
  if (!env.STATE) return { result: "error: no STATE" };
  const st = (await env.STATE.get(RERUN_KEY, "json").catch(() => null)) || {};
  if (st.checked_at && now.getTime() - Date.parse(st.checked_at) < cfg.minutes * 60e3) return { result: "wait" };
  const reran = [], skipped = [], errors = [];
  const since = new Date(now.getTime() - cfg.hours * 3600e3).toISOString();
  for (const repo of cfg.repos) {
    if (reran.length >= PER_TICK) break;
    try {
      const r = await gh(env, `${repo}/actions/runs?per_page=100&created=${encodeURIComponent(">=" + since)}`, {}, f);
      if (r.status !== 200) { await drain(r); errors.push(`${repo}: runs ${r.status}`); continue; }
      const runs = newestRuns((await json(r)).workflow_runs);
      for (const run of runs) {
        if (reran.length >= PER_TICK) break;
        if (run.status !== "completed" || run.conclusion !== "failure") continue;
        const attempt = Number(run.run_attempt) || 1;
        const j = await gh(env, `${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, {}, f);
        if (j.status !== 200) { await drain(j); errors.push(`${repo}#${run.id}: jobs ${j.status}`); continue; }
        const dropped = noRunnerOnly((await json(j)).jobs);
        if (!dropped) continue; // a real failure (or nothing dropped): never re-run
        const item = { repo, run_id: run.id, workflow: run.name || null, branch: run.head_branch || null, attempt, jobs: dropped };
        if (attempt > cfg.max) { skipped.push({ ...item, reason: `limit: ${attempt - 1} re-run(s) already` }); continue; }
        // Still current? (2026-12-15: closed PR #425's dropped job must not take a macOS runner.) The run's commit must
        // still be its branch's head (deleted branch / newer push / fork branch -> skip); a pull_request run must still
        // list its PR (GitHub fills pull_requests only for open same-repository PRs).
        if (run.event === "pull_request" && !(Array.isArray(run.pull_requests) && run.pull_requests.length)) { skipped.push({ ...item, reason: "pull request not open" }); continue; }
        const b = await gh(env, `${repo}/branches/${encodeURIComponent(run.head_branch || "")}`, {}, f);
        const head = b.status === 200 ? ((await json(b)).commit || {}).sha : (await drain(b), null);
        if (!run.head_branch || head !== run.head_sha) { skipped.push({ ...item, reason: head ? "branch moved on (newer commit)" : "branch gone" }); continue; }
        const p = await gh(env, `${repo}/actions/runs/${run.id}/rerun-failed-jobs`, { method: "POST", body: "{}" }, f);
        await drain(p);
        if (p.status === 201 || p.status === 204 || p.status === 200) reran.push({ ...item, at: now.toISOString() });
        else errors.push(`${repo}#${run.id}: re-run refused ${p.status}`);
      }
    } catch (e) {
      errors.push(`${repo}: ${String((e && e.message) || e).slice(0, 120)}`);
    }
  }
  const log = [...reran, ...(Array.isArray(st.log) ? st.log : [])].slice(0, 30);
  const total = (Number(st.total) || 0) + reran.length;
  await env.STATE.put(RERUN_KEY, JSON.stringify({ checked_at: now.toISOString(), total, log,
    last: { reran: reran.length, skipped, errors } })).catch(() => {});
  return { result: errors.length && !reran.length ? `error: ${errors[0]}` : "ok", reran, skipped, errors };
}
