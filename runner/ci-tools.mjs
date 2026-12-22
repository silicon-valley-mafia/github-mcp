// custom GitHub MCP - wait_for_checks (research #83 item 24 "server-side CI waiter" + item 25 "CI failure triage";
// owner ruling 2026-12-01 09:20 IST: implement the listed features). One call waits ON THE SERVER for the checks of a
// commit / branch / pull request to finish (instead of the agent polling list tools again and again), and for failed
// GitHub Actions jobs it returns the failed step plus the error lines and the end of the job log (ANSI colours and
// timestamps removed), so the agent can see WHY without downloading whole logs. search_job_log (2026-12-08) greps a
// whole job log on the server, for failures buried in the middle of a log that the reply budget would cut.
// A call never waits longer than timeout_s (max 90 s: under the Worker's 110 s forward limit and the 120 s tool limit
// of Copilot Studio; the 45 s default also fits ChatGPT's ~60 s). When checks are still running the reply has
// `next` = the exact arguments for the next call. Reads only; checks ALLOWED_OWNERS. Loaded by runner/server.mjs.
import { numArg } from "./num-arg.mjs";
import { checkRepo } from "./aggregator.mjs";
import { regexRunner } from "./safe-regex.mjs";
import { leadingFlags } from "./regex-flags.mjs";

export const CI_LIMITS = {
  timeoutDefault: 45, timeoutMax: 90, pollDefault: 10, pollMin: 5, pollMax: 30,
  logLinesDefault: 40, logLinesMax: 200, rerunMax: 3, jobsDefault: 3, jobsMax: 10, errorLinesMax: 20, lineMax: 300, checksMax: 300,
  // search_job_log
  contextDefault: 3, contextMax: 10, matchesDefault: 30, matchesMax: 200, patternMax: 300, replyLinesMax: 600,
};
// Conclusions that count as failed. neutral / skipped / success / stale count as passed.
const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
const SHA_RE = /^[0-9a-f]{40}$/i;
const enc = (s) => String(s).split("/").map(encodeURIComponent).join("/");
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };

export const CI_TOOLS = [
  {
    name: "wait_for_checks",
    description:
      "Wait on the server until the CI checks (check runs + commit statuses) of a commit, branch or pull request " +
      "finish, then return one state: success / failure / failing (a check failed, others still running) / pending / " +
      "cancelled (nothing failed but some checks were cancelled, e.g. no runner) / no_checks, a count per state and each check " +
      "(name, status, conclusion, link). For failed GitHub Actions jobs it also returns the failed step, the error " +
      "lines and the log lines just before the job stopped. Waits at most timeout_s (default 45, max 90 per call - larger values are capped and reported in `adjusted`; 0 = report now); if " +
      "checks are still running, call again with the returned `next` arguments. fail_fast (default true) returns as " +
      "soon as one check fails. Read-only, unless rerun_cancelled > 0: then cancelled Actions jobs (e.g. no macOS " +
      "runner) are re-run while it waits, listed in `reruns` (a write; rules in that argument).",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", description: "Repository owner" },
        repo: { type: "string", description: "Repository name" },
        ref: { type: "string", description: "Commit SHA, branch or tag (give ref OR pull_number)" },
        pull_number: { type: "integer", description: "Pull request number: its current head commit is checked" },
        timeout_s: { type: "integer", description: "Longest wait in seconds (0-90, default 45; 0 = report now)" },
        poll_s: { type: "integer", description: "Seconds between looks (5-30, default 10)" },
        fail_fast: { type: "boolean", description: "Return as soon as one check fails (default true)" },
        names: { type: "array", items: { type: "string" }, description: "Only checks whose name contains one of these texts (case-insensitive)" },
        ignore: { type: "array", items: { type: "string" }, description: "Skip checks whose name is exactly one of these (case-insensitive), e.g. a long-running service job. * is a wildcard: \"*macos*\" skips every check with macos in its name (a plain word matches only that exact name)" },
        log_lines: { type: "integer", description: "Last log lines per failed Actions job (0-200, default 40; 0 = no logs)" },
        max_failed_jobs: { type: "integer", description: "Failed Actions jobs to read logs for (0-10, default 3)" },
        rerun_cancelled: { type: "integer", description: "Re-run cancelled GitHub Actions jobs automatically, at most this many times per workflow run (0-3, default 0 = never; counted by GitHub's run attempt). Only when no check really failed, only after the run finished. A write: needs a read-write connection" },
      },
      required: ["owner", "repo"],
      additionalProperties: false,
    },
  },
  {
    name: "search_job_log",
    description:
      "Search the WHOLE log of one GitHub Actions job on the server and return only the matching lines with line " +
      "numbers and context (timestamps + ANSI colours removed). Use it when wait_for_checks / get_job_logs do not show " +
      "why a job failed: long logs are cut in the middle by the reply budget, and the failing test is often there " +
      "(e.g. Go's '--- FAIL: TestX' + 'x_test.go:12: want 1, got 2'). Without pattern it looks for failure markers of " +
      "common tools (Go, node:test, Jest/Vitest, pytest, cargo, GitHub ##[error], panics, tracebacks); pattern is a " +
      "JavaScript regular expression. Paged with offset (a line number) / next_offset. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", description: "Repository owner" },
        repo: { type: "string", description: "Repository name" },
        job_id: { type: "integer", description: "The Actions job id (wait_for_checks returns it as job_id)" },
        run_id: { type: "integer", description: "Instead of job_id: a workflow run id; used when the run has one job, or exactly one failed job (else the reply lists the jobs)" },
        pattern: { type: "string", description: "JavaScript regular expression (default: failure markers of common test tools)" },
        ignore_case: { type: "boolean", description: "Case-insensitive pattern (default false)" },
        context: { type: "integer", description: "Lines shown before and after each match (0-10, default 3)" },
        max_matches: { type: "integer", description: "Matches in this reply (1-200, default 30)" },
        offset: { type: "integer", description: "Start searching at this log line (1-based; use next_offset of the last reply)" },
      },
      required: ["owner", "repo"],
      additionalProperties: false,
    },
  },
];

// search_job_log {run_id} (audit 2026-12-15: agents pass the run id they have): pick the one job, or the one failed
// job; otherwise refuse with the job list so the next call can name job_id.
export function pickJob(runId, jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  if (!list.length) throw new Error(`run ${runId} has no jobs (yet). Nothing was read.`);
  if (list.length === 1) return list[0].id;
  const failed = list.filter((j) => j.conclusion === "failure");
  if (failed.length === 1) return failed[0].id;
  const shown = list.slice(0, 20).map((j) => `${j.name} = ${j.id} (${j.conclusion || j.status})`).join("; ");
  throw new Error(`run ${runId} has ${list.length} jobs${failed.length ? ` (${failed.length} failed)` : ""}: give job_id - ${shown}${list.length > 20 ? "; ..." : ""}. Nothing was read.`);
}

// One list of checks from check runs + legacy commit statuses.
export function normalise(runs = [], statuses = []) {
  const out = [];
  for (const r of runs) {
    const actions = r.app && r.app.slug === "github-actions";
    out.push({
      name: r.name, kind: "check_run", status: r.status, conclusion: r.conclusion || null,
      url: r.html_url || r.details_url || null, app: (r.app && r.app.slug) || null,
      ...(actions ? { job_id: r.id } : {}), started_at: r.started_at || null, completed_at: r.completed_at || null,
    });
  }
  for (const s of statuses) {
    const st = s.state; // success | failure | error | pending
    out.push({
      name: s.context, kind: "status", status: st === "pending" ? "in_progress" : "completed",
      conclusion: st === "pending" ? null : st === "error" ? "failure" : st,
      url: s.target_url || null, description: s.description || undefined,
    });
  }
  return out;
}

// A cancelled check ran nothing to the end (GitHub found no runner, a newer push replaced the run, someone cancelled
// it): counted apart; it never makes the state "failure" - the state is "cancelled" only when nothing else failed.
export function verdict(checks) {
  const n = { total: checks.length, success: 0, failure: 0, cancelled: 0, pending: 0, skipped: 0 };
  for (const c of checks) {
    if (c.status !== "completed") n.pending++;
    else if (c.conclusion === "cancelled") n.cancelled++;
    else if (FAILED.has(c.conclusion)) n.failure++;
    else if (c.conclusion === "skipped" || c.conclusion === "neutral") n.skipped++;
    else n.success++;
  }
  const state = !n.total ? "no_checks" : n.failure ? (n.pending ? "failing" : "failure") : n.pending ? "pending" : n.cancelled ? "cancelled" : "success";
  return { state, counts: n };
}

// Job log -> { error_lines, tail }: timestamps + ANSI removed, GitHub's ##[group] markers dropped.
// The failure is where the job STOPPED, not the end of the log (the end is "Post job cleanup" of the later steps), so
// both lists only look at the log up to the first "##[error]" line (inclusive), else up to "Post job cleanup.".
// Error lines = lines that state a failure (GitHub ##[error], test-runner ✖ / not ok / FAIL, "<Something>Error:",
// npm ERR!, "error TS1234:", Traceback, panic:, a "| name | FAIL |" results-table row), never passing-test lines or
// "# fail 0" summaries; duplicates once.
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const TS_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z ?/;
const ERR_RE = /^##\[error\]|^\s*--- FAIL:|^\s+[\w./-]+_test\.go:\d+:|^[\w./-]+\.go:\d+:\d+: |^\s*\|.*\|\s*(FAIL|FAILED|ERROR)\s*\||^\s*[✖✗×]\s|^\s*not ok\b|^\s*(FAIL|FAILED|ERROR)\b|\b\w*(Error|Exception)\b( \[[A-Z_]+\])?:|npm ERR!|\berror(\s+[A-Z]+\d+)?:|^Traceback \(|^\s*panic:|^\s*E\s{2,}/;
const OK_RE = /^\s*(✔|ok \d|# (pass|fail|tests|suites|skipped|todo|cancelled|duration_ms|Subtest)\b)/;
// Lines that name THE failure (a failed test, an assertion, a crash). When a log has more error-looking lines than
// fit, these are kept first: found live 2026-12-08 on a Go job whose passing tests log expected "... failed: Error: x"
// lines - they pushed the one "--- FAIL: TestX" out of the last 20. Go: "--- FAIL:", "x_test.go:12:" assertion
// lines, "file.go:3:4:" compile errors.
const STRONG_RE = /^##\[error\]|^\s*--- FAIL:|^\s+[\w./-]+_test\.go:\d+:|^[\w./-]+\.go:\d+:\d+: |^\s*panic:|^Traceback \(|^\s*not ok\b|^\s*[✖✗×]\s|^\s*(FAIL|FAILED)\b|^\s*\|.*\|\s*(FAIL|FAILED|ERROR)\s*\||^\s*E\s{2,}|^error\[E\d+\]|^\s*thread '.*' panicked/;
// Default search_job_log pattern: the strong markers plus the usual summary / error words.
export const FAILURE_RE = new RegExp(STRONG_RE.source + "|\\b\\w*(Error|Exception)\\b( \\[[A-Z_]+\\])?:|npm ERR!|\\berror(\\s+[A-Z]+\\d+)?:|^\\s*--- (FAIL|PANIC)|\\bFAIL\\b");
const cleanLine = (l) => l.replace(TS_RE, "").replace(ANSI_RE, "").replace(/\s+$/, "");
export function triageLog(text, tailLines = CI_LIMITS.logLinesDefault) {
  const lines = String(text || "").split(/\r?\n/).map(cleanLine)
    .filter((l) => l && !/^##\[(group|endgroup)\]/.test(l));
  let end = lines.findIndex((l) => l.startsWith("##[error]"));
  if (end >= 0) end += 1;
  else { end = lines.findIndex((l) => l === "Post job cleanup."); if (end < 0) end = lines.length; }
  const cut = (l) => (l.length > CI_LIMITS.lineMax ? l.slice(0, CI_LIMITS.lineMax) + " ..." : l);
  const errs = [];
  for (const l of lines.slice(0, end)) {
    if (OK_RE.test(l) || !ERR_RE.test(l)) continue;
    const x = cut(l.replace(/^##\[error\]/, ""));
    if (!errs.some((e) => e.text === x)) errs.push({ text: x, strong: STRONG_RE.test(l) });
  }
  // The LAST ones (nearest to where the job stopped), strong ones first; the reply keeps log order.
  const max = CI_LIMITS.errorLinesMax;
  let keep = errs;
  if (errs.length > max) {
    const strong = errs.filter((e) => e.strong).slice(-max);
    const weak = errs.filter((e) => !e.strong).slice(-(max - strong.length) || errs.length);
    const pick = new Set([...strong, ...(strong.length < max ? weak : [])]);
    keep = errs.filter((e) => pick.has(e));
  }
  return { error_lines: keep.map((e) => e.text), tail: tailLines > 0 ? lines.slice(Math.max(0, end - tailLines), end).map(cut) : [], log_lines_total: lines.length };
}

// search_job_log core: whole log -> matching lines with context, paged by line number. Pure (tested directly).
// ignore entries are lower-cased; "*" = any run of characters, everything else is literal.
// Agent review G18 (2026-12-13): the old version built a regex ".*a.*b.*..." - each "*" multiplied the backtracking
// (3.3 s at six stars), blocking the event loop for every connection. Linear-time glob match, no regex.
export function globMatch(p, s) {
  let pi = 0, si = 0, star = -1, mark = 0;
  while (si < s.length) {
    if (pi < p.length && p[pi] !== "*" && p[pi] === s[si]) { pi++; si++; }
    else if (pi < p.length && p[pi] === "*") { star = pi++; mark = si; }
    else if (star >= 0) { pi = star + 1; si = ++mark; }
    else return false;
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}
export function ignoreMatch(ignore, name) {
  return ignore.some((p) => p.includes("*") ? globMatch(p, name) : p === name);
}

export async function searchLog(text, { pattern, ignore_case, context, max_matches, offset } = {}) {
  let re = FAILURE_RE;
  if (pattern !== undefined) {
    if (typeof pattern !== "string" || !pattern || pattern.length > CI_LIMITS.patternMax) throw new Error(`pattern must be a regular expression of 1-${CI_LIMITS.patternMax} characters`);
    try { const lf = leadingFlags(pattern, ignore_case ? "i" : ""); re = new RegExp(lf.pattern, lf.flags); } catch (e) { throw new Error(`bad pattern: ${e.message}`); }
  } else if (ignore_case) re = new RegExp(FAILURE_RE.source, "i");
  const ctx = numArg(context, "context", 0, CI_LIMITS.contextMax, CI_LIMITS.contextDefault);
  const max = numArg(max_matches, "max_matches", 1, CI_LIMITS.matchesMax, CI_LIMITS.matchesDefault);
  const lines = String(text || "").split(/\r?\n/).map(cleanLine);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const start = Math.min(numArg(offset, "offset", 1, Number.MAX_SAFE_INTEGER, 1), Math.max(1, lines.length)) - 1;
  const cut = (l) => (l.length > CI_LIMITS.lineMax ? l.slice(0, CI_LIMITS.lineMax) + " ..." : l);
  const hits = [];
  // Bug hunt 2026-12-13: the caller's pattern runs under a time limit (safe-regex.mjs); a runaway regex such as
  // (a+)+$ used to freeze the whole runner, every connection, while it ran.
  let i = lines.length;
  for (const f of await regexRunner().lines(re, start ? lines.slice(start) : lines)) {
    if (hits.length >= max) { i = f.i + start; break; }
    hits.push(f.i + start);
  }
  // Context blocks: overlapping / touching ranges merge; ">" marks a matching line.
  const blocks = [];
  let shown = 0, stoppedAt = null;
  for (const h of hits) {
    const from = Math.max(0, h - ctx), to = Math.min(lines.length - 1, h + ctx);
    const last = blocks[blocks.length - 1];
    const b = last && from <= last.to + 1 ? last : null;
    const lo = b ? last.to + 1 : from;
    if (shown + (to - lo + 1) > CI_LIMITS.replyLinesMax) { stoppedAt = h; break; }
    if (b) { for (let k = lo; k <= to; k++) b.lines.push(k); b.to = to; } else { blocks.push({ from, to, lines: Array.from({ length: to - from + 1 }, (_, k) => from + k) }); }
    shown += to - lo + 1;
  }
  const hitSet = new Set(hits);
  const out = blocks.map((b) => ({ from: b.from + 1, to: b.to + 1, lines: b.lines.map((k) => `${k + 1}${hitSet.has(k) ? ">" : ":"} ${cut(lines[k])}`) }));
  const next = stoppedAt !== null ? stoppedAt + 1 : i < lines.length ? i + 1 : null;
  return {
    log_lines_total: lines.length, searched_from: start + 1, pattern: pattern === undefined ? "(failure markers)" : pattern,
    matches: hits.filter((h) => stoppedAt === null || h < stoppedAt).length, blocks: out, next_offset: next,
    ...(next ? { note: "More matches after this: call again with offset = next_offset." } : {}),
  };
}

export function makeCiTools({ gh, writeGh = gh, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() }) {
  let calls = 0, waitedMs = 0, searches = 0, reruns = 0, rerunErrors = 0;

  async function resolve(a) {
    if (a.pull_number !== undefined && a.ref !== undefined) throw new Error("give ref OR pull_number, not both");
    if (a.pull_number !== undefined) {
      const n = Number(a.pull_number);
      if (!Number.isInteger(n) || n < 1) throw new Error("pull_number must be a positive integer");
      const pr = (await gh("GET", `/repos/${a.owner}/${a.repo}/pulls/${n}`)).data;
      return { sha: pr.head.sha, pull_number: n, pr_state: pr.merged_at ? "merged" : pr.state, head_ref: pr.head.ref };
    }
    if (a.ref === undefined || a.ref === "") throw new Error("ref or pull_number is required");
    if (typeof a.ref !== "string" || a.ref.length > 250 || a.ref.includes("..")) throw new Error("bad ref");
    if (SHA_RE.test(a.ref)) return { sha: a.ref.toLowerCase() };
    const r = await gh("GET", `/repos/${a.owner}/${a.repo}/commits/${enc(a.ref)}`, undefined, { accept: "application/vnd.github.sha" });
    const sha = String(r.data || "").trim();
    if (!SHA_RE.test(sha)) throw new Error(`could not resolve ref "${a.ref}"`);
    return { sha: sha.toLowerCase() };
  }

  // A fine-grained token reads check runs / statuses of PRIVATE repositories only with "Checks: read" / "Commit
  // statuses: read" (public repositories need neither). A 403 on one kind is reported as a warning and the other kind is
  // still used; only when both are refused does the call fail.
  async function look(a, sha, names, ignore = []) {
    const runs = [], warnings = [];
    let refused = 0;
    try {
      for (let page = 1; page <= 3; page++) { // up to 300 check runs (latest attempt of each)
        const d = (await gh("GET", `/repos/${a.owner}/${a.repo}/commits/${sha}/check-runs?filter=latest&per_page=100&page=${page}`)).data || {};
        runs.push(...(d.check_runs || []));
        if (!d.check_runs || d.check_runs.length < 100) break;
      }
    } catch (e) {
      if (e.status !== 403) throw e;
      refused++;
      warnings.push("Check runs (GitHub Actions and apps) can't be read with this token: it needs the \"Checks: read\" permission for this repository. Only commit statuses are shown.");
    }
    let st = {};
    try { st = (await gh("GET", `/repos/${a.owner}/${a.repo}/commits/${sha}/status?per_page=100`)).data || {}; } catch (e) {
      if (e.status !== 403) throw e;
      refused++;
      warnings.push("Commit statuses can't be read with this token: it needs the \"Commit statuses: read\" permission for this repository.");
    }
    if (refused === 2) throw new Error(`this token can read neither the check runs nor the commit statuses of ${a.owner}/${a.repo}: give it "Checks: read" and "Commit statuses: read"`);
    let checks = normalise(runs, st.statuses || []);
    const reported = checks.length;
    if (names.length) checks = checks.filter((c) => names.some((n) => String(c.name || "").toLowerCase().includes(n)));
    // ignore = EXACT names (a "contains" match would silently drop e.g. every "ubuntu-latest" leg for "test");
    // an entry with * is an explicit wildcard ("*macos*").
    const named = checks.length;
    if (ignore.length) checks = checks.filter((c) => !ignoreMatch(ignore, String(c.name || "").toLowerCase()));
    return { checks, warnings, dropped: reported - checks.length, ignoredAll: named > 0 && checks.length === 0 };
  }

  // Agent review G19 (2026-12-13): "every check reported so far passed" is not "CI passed": a workflow run that is
  // queued / requested / waiting (or a workflow_run follow-up just created) has no check runs yet. Before saying
  // success, list the commit's workflow runs once and report each unfinished one as a pending check (same names /
  // ignore filters, by workflow name). One extra call per success; a token without Actions access = no change.
  async function unfinishedRuns(a, sha, names, ignore) {
    let d;
    try { d = (await gh("GET", `/repos/${a.owner}/${a.repo}/actions/runs?head_sha=${sha}&per_page=100`)).data || {}; }
    catch { return []; }
    const runs = Array.isArray(d.workflow_runs) ? d.workflow_runs : [];
    // A re-run keeps one entry per workflow: only the newest run of each workflow counts.
    const newest = new Map();
    for (const r of runs) {
      const k = r.workflow_id ?? r.name;
      const o = newest.get(k);
      if (!o || Number(r.id) > Number(o.id) || (Number(r.id) === Number(o.id) && Number(r.run_attempt || 1) > Number(o.run_attempt || 1))) newest.set(k, r);
    }
    return [...newest.values()].filter((r) => r && r.status && r.status !== "completed")
      .map((r) => ({ name: String(r.name || r.display_title || "workflow run"), kind: "workflow_run", status: "in_progress", conclusion: null, url: r.html_url || null, run_status: r.status }))
      .filter((c) => !names.length || names.some((n) => c.name.toLowerCase().includes(n)))
      .filter((c) => !ignore.length || !ignoreMatch(ignore, c.name.toLowerCase()));
  }

  // Owner idea 2026-12-15: cancelled Actions jobs (no runner found, e.g. macOS / iOS queues) are re-run by the server
  // while it waits. Per workflow run, once it finished: all its cancelled jobs at once (rerun-failed-jobs) when nothing
  // in that run really failed; otherwise only the first cancelled job (jobs/{id}/rerun), so a real failure is not run
  // again. Checked live 2026-12-15 (runs 49610035526, 49612055785): the new attempt lists every job with a new id, but
  // the passed ones are copies (same start time + runner), only the re-run jobs really run. A run that is busy again
  // can't take a second job re-run, so further cancelled jobs go on a later call. Limit = GitHub's run_attempt
  // (attempt 1 + `max` re-runs), so it holds across calls.
  async function rerunCancelled(a, cancelled, max, done, log, jobRuns = new Map()) {
    const byRun = new Map();
    let started = 0;
    // One log entry per run (polls repeat every few seconds while a run is still busy).
    const note = (entry) => { const i = log.findIndex((x) => x.run_id === entry.run_id && !x.rerun); if (i >= 0) log[i] = entry; else log.push(entry); };
    for (const c of cancelled) {
      if (!c.job_id) continue;
      if (!jobRuns.has(c.job_id)) {
        try { jobRuns.set(c.job_id, Number(((await gh("GET", `/repos/${a.owner}/${a.repo}/actions/jobs/${c.job_id}`)).data || {}).run_id)); }
        catch (e) { jobRuns.set(c.job_id, 0); log.push({ name: c.name, job_id: c.job_id, rerun: false, reason: `could not read the job: ${String(e.message || e).slice(0, 160)}` }); continue; }
      }
      const runId = jobRuns.get(c.job_id);
      if (!Number.isInteger(runId) || runId < 1) continue;
      if (!byRun.has(runId)) byRun.set(runId, []);
      byRun.get(runId).push(c);
    }
    for (const [runId, jobs] of byRun) {
      if (done.has(runId)) continue;
      const names = jobs.map((j) => j.name);
      let run;
      try { run = (await gh("GET", `/repos/${a.owner}/${a.repo}/actions/runs/${runId}`)).data || {}; }
      catch (e) { note({ run_id: runId, jobs: names, rerun: false, reason: `could not read the run: ${String(e.message || e).slice(0, 160)}` }); continue; }
      const attempt = Number(run.run_attempt || 1);
      if (run.status !== "completed") { note({ run_id: runId, jobs: names, rerun: false, reason: `run still ${run.status || "running"}; re-run once it finished` }); continue; }
      if (attempt > max) { done.add(runId); note({ run_id: runId, attempt, jobs: names, rerun: false, reason: `limit reached: ${attempt - 1} re-run(s) already (rerun_cancelled ${max})` }); continue; }
      let realFail = false;
      try {
        const jd = (await gh("GET", `/repos/${a.owner}/${a.repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`)).data || {};
        realFail = (jd.jobs || []).some((j) => j.conclusion && j.conclusion !== "cancelled" && FAILED.has(j.conclusion));
      } catch { realFail = true; } // unknown: take the narrow way below
      const path = realFail ? `/repos/${a.owner}/${a.repo}/actions/jobs/${jobs[0].job_id}/rerun` : `/repos/${a.owner}/${a.repo}/actions/runs/${runId}/rerun-failed-jobs`;
      try {
        await writeGh("POST", path, {});
        done.add(runId); reruns++; started++;
        const i = log.findIndex((x) => x.run_id === runId && !x.rerun); if (i >= 0) log.splice(i, 1); // the "still running" note is over
        log.push({ run_id: runId, attempt: attempt + 1, jobs: realFail ? [jobs[0].name] : names, rerun: true, url: run.html_url || null,
          ...(realFail && jobs.length > 1 ? { later: names.slice(1), later_note: "this run also has a real failure, so its cancelled jobs are re-run one at a time: call again with `next` once this attempt finished" } : {}) });
      } catch (e) {
        done.add(runId); rerunErrors++;
        note({ run_id: runId, jobs: realFail ? [jobs[0].name] : names, rerun: false, reason: `GitHub refused the re-run (${e.status || "error"}): ${String(e.message || e).slice(0, 200)}` });
      }
    }
    return started;
  }

  // GitHub writes WHY a job never ran (no runner acquired, capacity notice, environment rules) only into the check
  // run's annotations. Best-effort: [] when they can't be read.
  async function annotationWhy(a, id, levels) {
    try {
      const an = await gh("GET", `/repos/${a.owner}/${a.repo}/check-runs/${id}/annotations`);
      const arr = an && an.data !== undefined ? an.data : an;
      return (Array.isArray(arr) ? arr : []).filter((x) => x && x.message && levels.includes(x.annotation_level))
        .slice(0, 3).map((x) => String(x.message).replace(/\s+/g, " ").slice(0, 200));
    } catch { return []; }
  }

  async function failureLogs(a, failed, logLines, maxJobs) {
    const out = [];
    for (const c of failed.filter((x) => x.job_id).slice(0, maxJobs)) {
      const item = { name: c.name, job_id: c.job_id, url: c.url };
      try {
        const job = (await gh("GET", `/repos/${a.owner}/${a.repo}/actions/jobs/${c.job_id}`)).data || {};
        const step = (job.steps || []).find((s) => FAILED.has(s.conclusion));
        if (step) item.failed_step = step.name;
      } catch (e) { item.steps_error = String(e.message || e).slice(0, 200); }
      if (logLines > 0) {
        try {
          const buf = await gh("GET", `/repos/${a.owner}/${a.repo}/actions/jobs/${c.job_id}/logs`, undefined, { raw: true });
          Object.assign(item, triageLog(buf.toString("utf8"), logLines));
        } catch (e) { item.log_error = String(e.message || e).slice(0, 200); }
      }
      out.push(item);
    }
    return out;
  }

  return {
    stats: () => ({ calls, waited_s: Math.round(waitedMs / 1000), searches, reruns, rerun_errors: rerunErrors }),
    tools: {
      async search_job_log(a = {}) {
        checkRepo(a.owner, a.repo);
        let id = Number(a.job_id);
        if (a.job_id === undefined && a.run_id !== undefined) {
          const run = Number(a.run_id);
          if (!Number.isInteger(run) || run < 1) throw new Error("run_id must be a positive integer");
          const r = await gh("GET", `/repos/${a.owner}/${a.repo}/actions/runs/${run}/jobs?per_page=100&filter=latest`);
          const body = r && r.data !== undefined ? r.data : r;
          id = pickJob(run, body && body.jobs);
        }
        if (!Number.isInteger(id) || id < 1) throw new Error("job_id must be a positive integer (wait_for_checks returns it), or give run_id");
        searches++;
        let buf;
        try {
          buf = await gh("GET", `/repos/${a.owner}/${a.repo}/actions/jobs/${id}/logs`, undefined, { raw: true });
        } catch (e) {
          // Live 2026-12-09: a job still running has no log yet; GitHub answered 404 with a raw Azure XML
          // "BlobNotFound" page. Say what it means instead.
          if (!(e && (e.status === 404 || /GitHub API 404\b/.test(String(e.message))))) throw e;
          let job = null;
          try { const j = await gh("GET", `/repos/${a.owner}/${a.repo}/actions/jobs/${id}`); job = j && j.data !== undefined ? j.data : j; } catch { /* job itself unknown */ }
          if (!job || !job.status) throw new Error(`job ${id} not found in ${a.owner}/${a.repo} (check the job_id; wait_for_checks returns it). Nothing was read.`);
          if (job.status !== "completed") throw new Error(`job ${id} is still ${job.status}: GitHub publishes a job's log only when the job finishes. Wait (wait_for_checks) and call again. Nothing was read.`);
          // Live 2026-12-11 (job 149637556293): a job refused before it started (environment protection rules) never got
          // a runner, so it has no log; GitHub puts the reason in the check run's annotations. Quote them instead of
          // blaming log retention.
          const why = (await annotationWhy(a, id, ["failure"])).map((m) => `"${m}"`);
          const said = why.length ? ` GitHub says: ${why.join("; ")}.` : "";
          const fin = `job ${id} finished (${job.conclusion || "no conclusion"})`;
          if (!job.runner_name && !job.runner_id) {
            throw new Error(`${fin} without ever running: no runner picked it up, so there is no log.${said || " Typical causes: environment protection rules (allowed deployment branches), a job cancelled or skipped before it started, or no matching runner."} Nothing was read.`);
          }
          throw new Error(`${fin} but GitHub has no log for it: logs expire after the repository's retention period or were deleted.${said} Nothing was read.`);
        }
        return { job_id: id, ...await searchLog(Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf && buf.data !== undefined ? buf.data : buf), a) };
      },
      async wait_for_checks(a = {}) {
        checkRepo(a.owner, a.repo);
        calls++;
        const timeout = clamp(a.timeout_s, 0, CI_LIMITS.timeoutMax, CI_LIMITS.timeoutDefault);
        const poll = clamp(a.poll_s, CI_LIMITS.pollMin, CI_LIMITS.pollMax, CI_LIMITS.pollDefault);
        const failFast = a.fail_fast !== false;
        const logLines = clamp(a.log_lines, 0, CI_LIMITS.logLinesMax, CI_LIMITS.logLinesDefault);
        const maxJobs = clamp(a.max_failed_jobs, 0, CI_LIMITS.jobsMax, CI_LIMITS.jobsDefault);
        if (a.rerun_cancelled !== undefined && a.rerun_cancelled !== null && !(Number.isInteger(Number(a.rerun_cancelled)) && typeof a.rerun_cancelled !== "boolean")) throw new Error("rerun_cancelled must be a whole number 0-3 (re-runs per workflow run)");
        const rerunMax = clamp(a.rerun_cancelled, 0, CI_LIMITS.rerunMax, 0);
        // #173: numbers outside the limits are capped, not refused - say so, and pass the used value on in `next`.
        const used = { timeout_s: timeout, poll_s: poll, log_lines: logLines, max_failed_jobs: maxJobs, ...(a.rerun_cancelled !== undefined ? { rerun_cancelled: rerunMax } : {}) };
        const adjusted = {};
        for (const k of Object.keys(used)) {
          if (a[k] === undefined || a[k] === null || a[k] === "") continue;
          const n = Number(a[k]);
          if (!Number.isFinite(n) || n !== used[k]) adjusted[k] = { asked: a[k], used: used[k] };
        }
        if (a.names !== undefined && (!Array.isArray(a.names) || a.names.some((n) => typeof n !== "string" || !n))) throw new Error("names must be a list of non-empty texts");
        const names = (a.names || []).map((n) => n.toLowerCase());
        if (a.ignore !== undefined && (!Array.isArray(a.ignore) || a.ignore.some((n) => typeof n !== "string" || !n))) throw new Error("ignore must be a list of non-empty check names");
        const ignore = (a.ignore || []).map((n) => n.toLowerCase());
        const target = await resolve(a);
        const t0 = now();
        const deadline = t0 + timeout * 1000;
        let polls = 0, checks, v, warnings, dropped = 0, ignoredAll = false;
        const rerunLog = [], rerunDone = new Set(), jobRuns = new Map();
        for (;;) {
          ({ checks, warnings, dropped = 0, ignoredAll = false } = await look(a, target.sha, names, ignore));
          polls++;
          v = verdict(checks);
          if (v.state === "success") { // G19
            const more = await unfinishedRuns(a, target.sha, names, ignore);
            if (more.length) { checks = checks.concat(more); v = verdict(checks); }
          }
          // Bug hunt 2026-12-10: ignore ["*"] on a repo WITH CI said "no checks ... or the repository has no CI" and kept
          // polling. Polling stays as it was (other checks may still appear after the ignored ones); the reply now says
          // how many checks the filters left out instead of suggesting the repository has no CI.
          let done = v.state === "success" || v.state === "failure" || v.state === "cancelled" || (failFast && v.state === "failing");
          // Re-run cancelled jobs only when nothing really failed (a real failure is never hidden by a re-run).
          if (rerunMax > 0 && !v.counts.failure && v.counts.cancelled) {
            const canc = checks.filter((c) => c.status === "completed" && c.conclusion === "cancelled" && c.job_id);
            if (canc.length) await rerunCancelled(a, canc, rerunMax, rerunDone, rerunLog, jobRuns);
            // After a re-run GitHub may show the old "cancelled" attempt for a few seconds: keep waiting for the new one.
            if (v.state === "cancelled" && rerunLog.some((r) => r.rerun)) done = false;
          }
          const left = deadline - now();
          if (done || left <= 0) break;
          const nap = Math.min(poll * 1000, left);
          await sleep(nap);
        }
        const waited = now() - t0;
        waitedMs += waited;
        const failed = checks.filter((c) => c.status === "completed" && c.conclusion !== "cancelled" && FAILED.has(c.conclusion));
        const cancelled = checks.filter((c) => c.status === "completed" && c.conclusion === "cancelled");
        const finished = v.state === "success" || v.state === "failure" || (v.state === "cancelled" && !rerunLog.some((r) => r.rerun));
        const res = {
          state: v.state, finished, sha: target.sha,
          ...(target.pull_number ? { pull_number: target.pull_number, pr_state: target.pr_state, head_ref: target.head_ref } : {}),
          ...(a.ref !== undefined ? { ref: a.ref } : {}),
          counts: v.counts, waited_s: Math.round(waited / 1000), polls,
          checks: checks.slice(0, CI_LIMITS.checksMax).map(({ started_at, completed_at, ...c }) => c),
          ...(checks.length > CI_LIMITS.checksMax ? { checks_truncated: checks.length - CI_LIMITS.checksMax } : {}),
          ...(warnings.length ? { warnings } : {}),
          ...(dropped ? { filtered_out: dropped } : {}),
          ...(v.state === "no_checks" && dropped
            ? { filter_note: ignoredAll
              ? `all ${dropped} check(s) reported so far were left out by ignore (the repository does have CI) - narrow the ignore list, or keep waiting if more checks are still to start`
              : `${dropped} check(s) are reported for this commit but none matches names (yet); check the names or keep waiting` } : {}),
        };
        if (Object.keys(adjusted).length) {
          res.adjusted = adjusted;
          res.adjusted_note = `Out-of-range numbers were capped (timeout_s 0-${CI_LIMITS.timeoutMax} per call: one call must stay under the Worker's request limit). For a longer wait, call again with \`next\`.`;
        }
        if (failed.length) res.failed = await failureLogs(a, failed, logLines, maxJobs);
        if (rerunLog.length) {
          res.reruns = rerunLog;
          if (rerunLog.some((r) => r.rerun) && !finished) res.rerun_note = "Cancelled jobs were re-run; their new attempt shows as pending until it finishes. Call again with `next` to keep waiting.";
        }
        if (cancelled.length) {
          res.cancelled = cancelled.slice(0, CI_LIMITS.checksMax).map((c) => ({ name: c.name, ...(c.job_id ? { job_id: c.job_id } : {}), url: c.url }));
          // Live 2026-12-15: three macOS jobs "cancelled" at once; only the annotations said why ("The job was not acquired
          // by Runner of type hosted even after multiple attempts" + a macOS arm64 capacity notice) - without it the cause
          // was misread as our own timeout. Quote GitHub's reason for the first few (one read each).
          for (const c of res.cancelled.filter((x) => x.job_id).slice(0, 3)) {
            const why = await annotationWhy(a, c.job_id, ["failure", "warning", "notice"]);
            if (why.length) c.why = why;
          }
          res.cancelled_note = "Cancelled checks have no result (GitHub found no runner, a newer run replaced them, or someone cancelled them; `why` quotes GitHub's own reason when it gave one): not a test failure, and no log is read. Re-run those jobs for a result" + (rerunMax ? "." : " (or call again with rerun_cancelled: 2 to let the server re-run them).");
        }
        if (!finished) {
          // Same commit next time, so a push in between doesn't silently switch what is being watched.
          const next = { owner: a.owner, repo: a.repo, ref: target.sha };
          for (const k of ["timeout_s", "poll_s", "fail_fast", "names", "ignore", "log_lines", "max_failed_jobs", "rerun_cancelled"]) if (a[k] !== undefined) next[k] = k in used ? used[k] : a[k];
          if (v.state === "failing") next.fail_fast = false;
          res.next = next;
          res.note = v.state === "no_checks" && dropped
            ? "Only checks your filters leave out are reported so far (see filter_note). Call again with `next` to keep waiting."
            : v.state === "no_checks"
            ? "No checks reported for this commit yet (they can take a few seconds to appear, or the repository has no CI). Call again with `next` to keep waiting."
            : v.state === "failing"
              ? "At least one check failed; others are still running. Call again with `next` (fail_fast: false) to wait for all."
              : rerunLog.some((r) => r.rerun) ? "Cancelled jobs were re-run. Call again with `next` to wait for their result."
              : "Checks are still running. Call again with `next` to keep waiting.";
        }
        return res;
      },
    },
  };
}
