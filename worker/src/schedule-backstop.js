import {runnerBlocked} from './pc-fallback.js';
// Schedule backstop for the other scheduled workflows (2026-12-14). On Monday 2026-12-14 GitHub's own "schedule"
// trigger started none of e2e.yml (02:15 UTC), platform-e2e.yml (Mon 02:17) and token-expiry.yml (Mon 03:30): the
// workflow files were last changed by the bot App, and the one bot-edited cron that did fire (housekeeping) came 14 h
// late. Same idea as housekeeping-backstop.js: the Worker's 5-minute cron checks, at most once an hour from one hour
// after each slot, whether the slot's run exists (any event: schedule, manual or an earlier backstop start). If not,
// it starts the workflow with MCP_GH_PAT (the run's actor is the owner). One start per slot at most.
// e2e.yml is started with as_schedule=true, so its gate still applies HEALTH_CHECK_DAYS (admin page > Runner settings).
// Off switches (Worker variables): SCHEDULE_BACKSTOP=off (all), SCHEDULE_BACKSTOP_SKIP="platform-e2e.yml,..." (some).
const HOUR = 3600e3;
const DAY = 24 * HOUR;

// file, weekday (0 = Sunday; null = every day), due = ms after 00:00 UTC of that day (one hour after the cron slot).
export const BACKSTOPS = [
  { file: "e2e.yml", weekday: null, due: 3.25 * HOUR, inputs: { as_schedule: "true" } }, // cron 15 2 * * *
  { file: "platform-e2e.yml", weekday: 1, due: (3 + 17 / 60) * HOUR, inputs: {} }, // cron 17 2 * * 1
  { file: "token-expiry.yml", weekday: 1, due: 4.5 * HOUR, inputs: {} }, // cron 30 3 * * 1
];
export const keyFor = (file) => `schedule_backstop:${file}`;

/** Start (ms) of the slot window `now` belongs to: today 00:00 UTC, or the latest matching weekday 00:00 UTC. */
export function slotStart(b, now) {
  const d = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (b.weekday === null || b.weekday === undefined) return d;
  const back = (now.getUTCDay() - b.weekday + 7) % 7;
  return d - back * DAY;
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

// -> "off" | "skip" | "not due" | "done" | "wait" | "ran" | "dispatched" | "error: .."
export async function backstopOne(env, b, now = new Date(), f = fetch) {
  if (String(env.SCHEDULE_BACKSTOP || "on").toLowerCase() === "off") return "off";
  const skip = String(env.SCHEDULE_BACKSTOP_SKIP || "").split(/[\s,]+/).filter(Boolean);
  if (skip.includes(b.file)) return "skip";
  const ws = slotStart(b, now);
  if (now.getTime() < ws + b.due) return "not due";
  const slot = new Date(ws).toISOString().slice(0, 10);
  const key = keyFor(b.file);
  const st = (await env.STATE.get(key, "json").catch(() => null)) || {};
  if (st.slot === slot && st.done) return "done";
  if (st.slot === slot && st.checked_at && now.getTime() - Date.parse(st.checked_at) < HOUR) return "wait";
  if (!env.GH_REPO || !/^[\w.-]+\/[\w.-]+$/.test(env.GH_REPO) || !env.MCP_GH_PAT) return "error: GH_REPO / MCP_GH_PAT not set";
  const save = (o) => env.STATE.put(key, JSON.stringify({ slot, ...o })).catch(() => {});
  const fail = async (msg) => {
    await save({ done: false, checked_at: now.toISOString(), tries: (st.slot === slot ? Number(st.tries) || 0 : 0) + 1, last: msg });
    return `error: ${msg}`;
  };
  try {
    const r = await gh(env, `/actions/workflows/${encodeURIComponent(b.file)}/runs?per_page=1&created=${encodeURIComponent(">=" + new Date(ws).toISOString())}`, {}, f);
    if (r.status !== 200) { try { await r.body?.cancel(); } catch {} return fail(`runs: GitHub answered ${r.status}`); }
    const rd = await r.json().catch(() => ({}));
    if (rd && Number(rd.total_count) > 0) { await save({ done: true, result: "ran", at: now.toISOString() }); return "ran"; }
    if(await runnerBlocked(env,b.file))return fail('PC offline');
    const d = await gh(env, `/actions/workflows/${encodeURIComponent(b.file)}/dispatches`, { method: "POST",
      body: JSON.stringify({ ref: env.RUNNER_REF || "main", inputs: b.inputs || {} }) }, f);
    try { await d.body?.cancel(); } catch {}
    if (d.status === 204 || d.status === 200) { await save({ done: true, result: "dispatched", at: now.toISOString() }); return "dispatched"; }
    return fail(`dispatch: GitHub answered ${d.status}`);
  } catch (e) {
    return fail(String((e && e.message) || e).slice(0, 120));
  }
}

/** All backstops, one after the other (cheap: only a KV read until a slot is due). -> { file: result } */
export async function scheduleBackstopTick(env, now = new Date(), f = fetch) {
  const out = {};
  for (const b of BACKSTOPS) out[b.file] = await backstopOne(env, b, now, f);
  return out;
}
