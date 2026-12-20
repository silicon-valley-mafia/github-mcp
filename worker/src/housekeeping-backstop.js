import {runnerBlocked} from './pc-fallback.js';
// Weekly housekeeping backstop (2026-12-13). GitHub's own "schedule" trigger for housekeeping.yml did not fire on
// Sunday 2026-12-13 (no run, no backup commit): a cron is only (re)armed by a push from a user, and the file was last
// changed by a bot App. The Worker's 5-minute cron therefore checks, at most once an hour from Sunday 03:30 UTC
// (one hour after the workflow's own 02:30 slot), whether this week's housekeeping run exists. If not, and the
// repository variable HOUSEKEEPING_SCHEDULE lists any target, it starts the workflow with an empty repo input (= run
// the schedule now) using MCP_GH_PAT, so the run's actor is the owner. One start per week at most.
// Off switch: Worker variable HOUSEKEEPING_BACKSTOP=off. Workflow file: HOUSEKEEPING_WORKFLOW (default housekeeping.yml).
export const HK_KEY = "housekeeping_backstop";
const HOUR = 3600e3;
const DUE_AFTER = 3.5 * HOUR; // Sunday 03:30 UTC

export function weekStartUTC(now) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return d.getTime() - d.getUTCDay() * 24 * HOUR; // getUTCDay(): 0 = Sunday
}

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

// Returns "off" | "not due" | "done" | "wait" | "no schedule" | "ran" | "dispatched" | "error: ..".
export async function housekeepingTick(env, now = new Date(), f = fetch) {
  if (String(env.HOUSEKEEPING_BACKSTOP || "on").toLowerCase() === "off") return "off";
  const ws = weekStartUTC(now);
  if (now.getTime() < ws + DUE_AFTER) return "not due";
  const week = new Date(ws).toISOString().slice(0, 10);
  const st = (await env.STATE.get(HK_KEY, "json").catch(() => null)) || {};
  if (st.week === week && st.done) return "done";
  if (st.week === week && st.checked_at && now.getTime() - Date.parse(st.checked_at) < HOUR) return "wait";
  const repo = env.GH_REPO;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !env.MCP_GH_PAT) return "error: GH_REPO / MCP_GH_PAT not set";
  const save = (o) => env.STATE.put(HK_KEY, JSON.stringify({ week, ...o })).catch(() => {});
  const fail = async (msg) => { await save({ done: false, checked_at: now.toISOString(), tries: (st.week === week ? Number(st.tries) || 0 : 0) + 1, last: msg }); return `error: ${msg}`; };
  const wf = env.HOUSEKEEPING_WORKFLOW || "housekeeping.yml";
  try {
    // 1. Anything to do at all?
    const v = await gh(env, "/actions/variables/HOUSEKEEPING_SCHEDULE", {}, f);
    if (v.status === 404) { try { await v.body?.cancel(); } catch {} await save({ done: true, result: "no schedule", at: now.toISOString() }); return "no schedule"; }
    if (v.status !== 200) { try { await v.body?.cancel(); } catch {} return fail(`variable: GitHub answered ${v.status}`); }
    const vd = await v.json().catch(() => ({}));
    if (!scheduleTargets(vd && vd.value).length) { await save({ done: true, result: "no schedule", at: now.toISOString() }); return "no schedule"; }
    // 2. Did this week's run already happen (schedule, or a manual run)?
    const r = await gh(env, `/actions/workflows/${encodeURIComponent(wf)}/runs?per_page=1&created=${encodeURIComponent(">=" + new Date(ws).toISOString())}`, {}, f);
    if (r.status !== 200) { try { await r.body?.cancel(); } catch {} return fail(`runs: GitHub answered ${r.status}`); }
    const rd = await r.json().catch(() => ({}));
    if (rd && Number(rd.total_count) > 0) { await save({ done: true, result: "ran", at: now.toISOString() }); return "ran"; }
    // 3. Start it.
    if(await runnerBlocked(env,wf))return fail('PC offline');
    const d = await gh(env, `/actions/workflows/${encodeURIComponent(wf)}/dispatches`, { method: "POST",
      body: JSON.stringify({ ref: env.RUNNER_REF || "main", inputs: { repo: "" } }) }, f);
    try { await d.body?.cancel(); } catch {}
    if (d.status === 204 || d.status === 200) { await save({ done: true, result: "dispatched", at: now.toISOString() }); return "dispatched"; }
    return fail(`dispatch: GitHub answered ${d.status}`);
  } catch (e) {
    return fail(String((e && e.message) || e).slice(0, 120));
  }
}
