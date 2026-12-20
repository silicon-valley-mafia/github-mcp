import {runnerBlocked} from './pc-fallback.js';
// Schedule watch (2026-12-14). GitHub's "schedule" trigger is best effort: on 2026-12-14 it started almost nothing in
// the owner's repositories for hours (a twice-hourly workflow fired once in ~10 h, a weekly one not at all). The
// built-in backstops (schedule-backstop.js, housekeeping-backstop.js) cover this server's own workflows; this module
// does the same for OTHER repositories, without knowing anything about them:
//   - the admin page's Repos section holds the list (repo variable SCHEDULE_WATCH_REPOS, "owner/repo" x max 5);
//   - every CHECK_MS (30 min) per repository the Worker's 5-minute cron reads each active workflow's `cron:` lines
//     (cached CRON_CACHE_MS), works out the latest slot at least GRACE_MS old, and looks for any run created since;
//   - no run -> it starts the workflow on the default branch with MCP_GH_PAT (the run's actor is the owner) and
//     inputs {as_schedule: "true"}. ONLY workflows that declare an `as_schedule` workflow_dispatch input are started:
//     the input is the workflow's promise that it then behaves like its scheduled run (a manual start with default
//     inputs may do something else entirely). Workflows with a `timezone:` schedule are left alone (UTC only).
// One start per slot at most (KV). A late GitHub run after a start can make a second run: accepted (same as the
// built-in backstops). Off switches: empty the list on the admin page (1 click), or Worker variable SCHEDULE_WATCH=off.
const MIN = 60e3;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const WATCH_VAR = "SCHEDULE_WATCH_REPOS";
export const GRACE_MS = 30 * MIN;
export const CHECK_MS = 30 * MIN;
export const LIST_CACHE_MS = 10 * MIN;
export const CRON_CACHE_MS = 6 * HOUR;
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

// ---------- pure: cron ----------
function field(s, lo, hi) {
  const out = new Set();
  for (const part of String(s).split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return null;
    let a = lo, b = hi;
    if (m[1] !== "*") { a = Number(m[2]); b = m[3] !== undefined ? Number(m[3]) : (m[4] !== undefined ? hi : a); }
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (!(step >= 1) || a < lo || b > hi || a > b) return null;
    for (let x = a; x <= b; x += step) out.add(x);
  }
  return out;
}

/** "m h dom mon dow" (numbers, * , - /) -> parsed object, or null when not understood (then the workflow is skipped). */
export function parseCron(expr) {
  const f = String(expr || "").trim().split(/\s+/);
  if (f.length !== 5) return null;
  const min = field(f[0], 0, 59), hour = field(f[1], 0, 23), dom = field(f[2], 1, 31), mon = field(f[3], 1, 12);
  const dow = field(f[4], 0, 7);
  if (!min || !hour || !dom || !mon || !dow) return null;
  if (dow.has(7)) dow.add(0);
  return { min, hour, dom, mon, dow, domStar: f[2] === "*", dowStar: f[4] === "*" };
}

function dayMatches(c, d) {
  if (!c.mon.has(d.getUTCMonth() + 1)) return false;
  const a = c.dom.has(d.getUTCDate()), b = c.dow.has(d.getUTCDay());
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return b;
  if (c.dowStar) return a;
  return a || b; // both restricted: cron fires on either
}

/** Latest fire time (ms, UTC) at or before `t` (ms), looking back up to 8 days; null if none / not understood. */
export function lastFire(expr, t) {
  const c = typeof expr === "string" ? parseCron(expr) : expr;
  if (!c) return null;
  const mins = [...c.min].sort((x, y) => y - x), hours = [...c.hour].sort((x, y) => y - x);
  const day0 = Math.floor(t / DAY) * DAY;
  for (let i = 0; i <= 8; i++) {
    const d = day0 - i * DAY;
    if (!dayMatches(c, new Date(d))) continue;
    for (const h of hours) for (const m of mins) { const x = d + h * HOUR + m * MIN; if (x <= t) return x; }
  }
  return null;
}

/** Pure: what the watch needs from a workflow file. -> { crons: [..], optIn, timezone } */
export function scheduleInfo(yml) {
  const text = String(yml || "");
  const crons = [...text.matchAll(/^\s*-?\s*cron:\s*["']([^"'\n]+)["']/gm)].map((m) => m[1].trim());
  return { crons, optIn: /workflow_dispatch:/.test(text) && /^\s+as_schedule:\s*$/m.test(text), timezone: /^\s+timezone:\s*\S/m.test(text) };
}

/** Pure: the repo variable's text -> list (invalid names dropped, max 5). */
export function watchList(raw) {
  const out = [];
  for (const p of String(raw || "").split(/[\s,]+/)) if (p && REPO_RE.test(p) && !out.includes(p)) out.push(p);
  return out.slice(0, 5);
}

// ---------- I/O ----------
// f: the fetch to use for every call to GitHub. Default: the global fetch, as always. The cron hands in one that counts its calls.
function gh(env, url, init = {}, f = fetch) {
  return f(`https://api.github.com${url}`, {
    ...init,
    headers: { authorization: ["Bearer", env.MCP_GH_PAT].join(" "), accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28", "user-agent": "custom-github-mcp",
      ...(init.body ? { "content-type": "application/json" } : {}) },
    signal: AbortSignal.timeout(15000),
  });
}
async function ghJson(env, url, f = fetch) {
  const r = await gh(env, url, {}, f);
  if (r.status !== 200) { try { await r.body?.cancel(); } catch {} return { status: r.status }; }
  return { status: 200, d: await r.json().catch(() => ({})) };
}
const getJ = (env, k) => env.STATE.get(k, "json").catch(() => null);
const putJ = (env, k, v) => env.STATE.put(k, JSON.stringify(v)).catch(() => {});

async function loadList(env, now, f = fetch) {
  const k = "schedule_watch:list";
  const c = await getJ(env, k);
  if (c && now - Date.parse(c.at) < LIST_CACHE_MS) return c.list || [];
  const r = await ghJson(env, `/repos/${env.GH_REPO}/actions/variables/${WATCH_VAR}`, f);
  if (r.status !== 200 && r.status !== 404) return (c && c.list) || []; // GitHub hiccup: keep the last known list
  const list = r.status === 200 ? watchList(r.d && r.d.value) : [];
  await putJ(env, k, { at: new Date(now).toISOString(), list });
  return list;
}

async function loadCrons(env, repo, now, f = fetch) {
  const k = `schedule_watch:crons:${repo}`;
  const c = await getJ(env, k);
  if (c && now - Date.parse(c.at) < CRON_CACHE_MS) return c;
  const rr = await ghJson(env, `/repos/${repo}`, f);
  if (rr.status !== 200) return { error: `repo: GitHub answered ${rr.status}` };
  const wr = await ghJson(env, `/repos/${repo}/actions/workflows?per_page=100`, f);
  if (wr.status !== 200) return { error: `workflows: GitHub answered ${wr.status}` };
  const branch = (rr.d && rr.d.default_branch) || "main";
  const wf = [];
  for (const w of (wr.d && wr.d.workflows) || []) {
    if (!w || w.state !== "active" || !/^\.github\/workflows\/[^/]+\.ya?ml$/.test(String(w.path))) continue;
    const fr = await ghJson(env, `/repos/${repo}/contents/${w.path}?ref=${encodeURIComponent(branch)}`, f);
    if (fr.status !== 200 || !fr.d || typeof fr.d.content !== "string") continue;
    let text = "";
    try { text = new TextDecoder().decode(Uint8Array.from(atob(fr.d.content.replace(/\s/g, "")), (ch) => ch.charCodeAt(0))); } catch { continue; }
    const info = scheduleInfo(text);
    if (info.crons.length) wf.push({ file: w.path.split("/").pop(), ...info });
  }
  const doc = { at: new Date(now).toISOString(), branch, wf };
  await putJ(env, k, doc);
  return doc;
}

// -> "off" | "wait" | {file: result} | "error: .."
export async function watchRepo(env, repo, now = Date.now(), f = fetch) {
  const rk = `schedule_watch:repo:${repo}`;
  const rs = (await getJ(env, rk)) || {};
  if (rs.checked_at && now - Date.parse(rs.checked_at) < CHECK_MS) return "wait";
  await putJ(env, rk, { checked_at: new Date(now).toISOString() });
  const cr = await loadCrons(env, repo, now, f);
  if (cr.error) { await putJ(env, rk, { checked_at: new Date(now).toISOString(), last: cr.error }); return `error: ${cr.error}`; }
  const out = {};
  for (const w of cr.wf) {
    if (!w.optIn) { out[w.file] = "skip: no as_schedule input"; continue; }
    if (w.timezone) { out[w.file] = "skip: timezone schedules not handled"; continue; }
    const slots = w.crons.map((c) => lastFire(c, now - GRACE_MS)).filter((x) => x !== null);
    if (!slots.length) { out[w.file] = "skip: cron not understood"; continue; }
    const slot = Math.max(...slots);
    const slotIso = new Date(slot).toISOString();
    const wk = `schedule_watch:wf:${repo}:${w.file}`;
    const st = (await getJ(env, wk)) || {};
    if (st.slot === slotIso && st.done) { out[w.file] = "done"; continue; }
    try {
      const r = await ghJson(env, `/repos/${repo}/actions/workflows/${encodeURIComponent(w.file)}/runs?per_page=1&created=${encodeURIComponent(">=" + slotIso)}`, f);
      if (r.status !== 200) { out[w.file] = `error: runs: GitHub answered ${r.status}`; continue; }
      if (Number(r.d && r.d.total_count) > 0) { await putJ(env, wk, { slot: slotIso, done: true, result: "ran" }); out[w.file] = "ran"; continue; }
      if(repo.toLowerCase()===env.GH_REPO?.toLowerCase() && await runnerBlocked(env,w.file)) {
        out[w.file]='skip: PC offline';continue;
      }
      const d = await gh(env, `/repos/${repo}/actions/workflows/${encodeURIComponent(w.file)}/dispatches`, { method: "POST",
        body: JSON.stringify({ ref: cr.branch, inputs: { as_schedule: "true" } }) }, f);
      try { await d.body?.cancel(); } catch {}
      if (d.status === 204 || d.status === 200) {
        await putJ(env, wk, { slot: slotIso, done: true, result: "dispatched", at: new Date(now).toISOString() });
        out[w.file] = "dispatched";
      } else out[w.file] = `error: dispatch: GitHub answered ${d.status}`;
    } catch (e) { out[w.file] = `error: ${String((e && e.message) || e).slice(0, 120)}`; }
  }
  await putJ(env, rk, { checked_at: new Date(now).toISOString(), results: out });
  return out;
}

/** Worker cron entry: every watched repository (cheap: KV reads until a check is due). -> { repo: result } */
export async function scheduleWatchTick(env, now = Date.now(), f = fetch) {
  if (String(env.SCHEDULE_WATCH || "on").toLowerCase() === "off") return "off";
  if (!env.GH_REPO || !REPO_RE.test(env.GH_REPO) || !env.MCP_GH_PAT || !env.STATE) return "error: GH_REPO / MCP_GH_PAT / STATE not set";
  const list = await loadList(env, now, f);
  const out = {};
  for (const repo of list) out[repo] = await watchRepo(env, repo, now, f);
  return out;
}
