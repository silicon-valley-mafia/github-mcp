import { BACKSTOP_TITLE, weeklyCompletion, weekStartUTC, housekeepingWindow } from './housekeeping-week.js';
export { weekStartUTC };
import {runnerBlocked} from './pc-fallback.js';
// Weekly housekeeping backstop (2026-12-13). GitHub's own "schedule" trigger for housekeeping.yml did not fire on
// Sunday 2026-12-13 (no run, no backup commit): a cron is only (re)armed by a push from a user, and the file was last
// changed by a bot App. The Worker's 5-minute cron therefore checks, at most once an hour from Sunday 03:30 UTC
// (one hour after the workflow's own 02:30 slot), whether this week's housekeeping completed or is running. Otherwise, if the
// repository variable HOUSEKEEPING_SCHEDULE lists any target, it starts the workflow with an empty repo input (= run
// the schedule now) using MCP_GH_PAT, so the run's actor is the owner. Recheck hourly until confirmed.
// Off switch: Worker variable HOUSEKEEPING_BACKSTOP=off. Workflow file: HOUSEKEEPING_WORKFLOW (default housekeeping.yml).
export const HK_KEY = "housekeeping_backstop";
const HOUR = 3600e3;
const DUE_AFTER = 3.5 * HOUR; // Sunday 03:30 UTC

// f: the fetch to use for every call to GitHub. Default: the global fetch, as always. The cron hands in one that counts its calls.
function gh(env, path, init = {}, f = fetch) {
  return f(`https://api.github.com/repos/${env.GH_REPO}${path}`, {
    ...init,
    headers: { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp",
      ...(init.body ? { "content-type": "application/json" } : {}) },
    signal: AbortSignal.timeout(15000),
  });
}

// Lines of HOUSEKEEPING_SCHEDULE that name a target (not blank, not a # comment).
export function scheduleTargets(value) {
  return String(value || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}

// Returns "off" | "not due" | "done" | "wait" | "no schedule" | "ran" | "dispatched" | "capped" | "error: ..".
export async function housekeepingTick(env, now = new Date(), f = fetch) {
  if (String(env.HOUSEKEEPING_BACKSTOP || "on").toLowerCase() === "off") return "off";
  const {start, end, week} = housekeepingWindow(now);
  if (now.getTime() < start + DUE_AFTER) return 'not due';
  // Never treat a KV outage as a fresh dispatch budget.
  const st = (await env.STATE.get(HK_KEY, 'json')) || {};
  const configured = Number(env.HOUSEKEEPING_BACKSTOP_MAX_PER_WEEK);
  const limit = Number.isInteger(configured) && configured >= 1 && configured <= 5 ? configured : 2;
  // Preserve accepted starts (including ID-less ones) during migration from
  // Monday keys, but never trust a completion from the previous window.
  const dispatched = Date.parse(st.dispatched_at);
  const current = st.week === week ? st : dispatched >= start && dispatched < end ?
    {starts:st.starts, dispatch_id:st.dispatch_id, dispatched_at:st.dispatched_at} : {};
  // Old versions cached even a dispatch as done. Only trust verified results.
  if (current.done && current.verified_run_id) return "done";
  if (now.getTime() - Date.parse(current.checked_at) < HOUR) return "wait";
  const at = now.toISOString();
  const state = { week, checked_at: at, done: false, dispatch_id: current.dispatch_id,
    starts: current.starts ?? (current.dispatch_id ? 1 : 0), dispatched_at: current.dispatched_at,
    last: st.last, failed_at: st.failed_at || (st.last && st.checked_at), tries: current.tries || 0 };
  const save = async (result, extra = {}) => {
    await env.STATE.put(HK_KEY, JSON.stringify({ ...state, result, at, ...extra }));
    return result;
  };
  const failure = (last) => Object.assign(state, { last, failed_at: at, tries: state.tries + 1 });
  const fail = async (msg) => {
    failure(msg);
    await save("error");
    return `error: ${msg}`;
  };
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.GH_REPO) || !env.MCP_GH_PAT) return fail("GH_REPO / MCP_GH_PAT not set");
  const wf = env.HOUSEKEEPING_WORKFLOW || "housekeeping.yml";
  const workflow = `/actions/workflows/${encodeURIComponent(wf)}`;
  const get = async (path, label) => {
    const r = await gh(env, path, {}, f);
    if (r.status !== 200) {
      await r.body?.cancel();
      if (label === "variable" && r.status === 404) return { value: "" };
      throw Error(`${label}: GitHub answered ${r.status}`);
    }
    return r.json();
  };
  try {
    const plan = await get("/actions/variables/HOUSEKEEPING_SCHEDULE", "variable");
    if (typeof plan.value !== "string") return fail("variable: missing value");
    const targets = scheduleTargets(plan.value);
    if (!targets.some(line => line.split("#")[0].trim().split(/\s+/)[3] !== "dry")) return save("no schedule");

    const since = Math.max(start, Date.parse(plan.updated_at) || 0);
    const created = encodeURIComponent(">=" + new Date(start).toISOString());
    const backstops = new Set();
    let pending = false, problem;
    for (let page = 1; page <= 10; page++) {
      const { workflow_runs: runs } = await get(`${workflow}/runs?per_page=100&created=${created}&page=${page}`, "runs");
      if (!Array.isArray(runs)) return fail("runs: invalid response");
      for (const run of runs) {
        const time = Date.parse(run.created_at);
        if (!Number.isSafeInteger(run.id) || !(time >= start && time < end)) continue;
        const tagged = run.event === 'workflow_dispatch' && run.display_title === BACKSTOP_TITLE;
        if (tagged) backstops.add(run.id);
        if (time < since) continue;
        if (run.event !== 'schedule' && !tagged && !(run.event === 'workflow_dispatch' &&
            (run.id === current.dispatch_id || (!current.dispatch_id && !run.display_title &&
              time >= Math.floor(Date.parse(current.dispatched_at) / 1000) * 1000)))) continue;
        if (run.status !== "completed") {
          pending = true;
          continue;
        }
        if (run.conclusion !== "success") {
          problem ??= `weekly run ${run.id}: ${run.conclusion}`;
          continue;
        }
        // Step conclusions are available via REST; the Markdown summary isn't.
        const { jobs } = await get(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs");
        if (!Array.isArray(jobs)) return fail("jobs: invalid response");
        const completion = weeklyCompletion(jobs);
        if (completion) return save('ran', { done: true, verified_run_id: run.id, ...completion });
        problem ??= `weekly run ${run.id}: no full live completion summary`;
      }
      if (runs.length < 100) break;
      if (page === 10) return fail('runs: incomplete listing');
    }
    state.starts = Math.max(state.starts, backstops.size);
    if (pending) return save("wait");
    if (state.starts >= limit) {
      const message = `${problem || 'weekly completion not verified'}; weekly backstop limit reached (${state.starts}/${limit} starts)`;
      if (state.last !== message) failure(message);
      return save('capped');
    }
    if (await runnerBlocked(env, wf)) return fail("PC offline");
    const d = await gh(env, `${workflow}/dispatches`, { method: "POST",
      body: JSON.stringify({ ref: env.RUNNER_REF || "main", inputs: { repo: "", dry_run: false, backstop: true }, return_run_details: true }) }, f);
    if (d.status !== 200 && d.status !== 204) {
      await d.body?.cancel();
      return fail(`dispatch: GitHub answered ${d.status}`);
    }
    state.starts++;
    state.dispatched_at = at;
    state.dispatch_id = undefined;
    const id = (await d.json().catch(() => null))?.workflow_run_id;
    if (Number.isSafeInteger(id) && id > 0) state.dispatch_id = id;
    if (problem) failure(problem);
    return save('dispatched');
  } catch (e) {
    return fail(String(e?.message || e).slice(0, 120));
  }
}
