// 2026-12-14: GitHub's schedule started almost nothing for hours; the schedule watch starts missed slots in the
// repositories listed on the admin page (Repos > SCHEDULE_WATCH_REPOS), only for workflows with an as_schedule input.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCron, lastFire, scheduleInfo, watchList, watchRepo, scheduleWatchTick, GRACE_MS } from "../src/schedule-watch.js";
import { REPO_SETTINGS, canonicalRepoSetting } from "../src/repo-settings.js";

const iso = (ms) => new Date(ms).toISOString();
const T = (s) => Date.parse(s);
function kv() { const m = new Map(); return { m, get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => { m.set(k, v); } }; }
function env(extra = {}) { return { GH_REPO: "me/mcp", MCP_GH_PAT: "t", STATE: kv(), ...extra }; }
function withFetch(handler, fn) {
  const old = globalThis.fetch; const calls = [];
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init); };
  return fn(calls).finally(() => { globalThis.fetch = old; });
}
const res = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const b64 = (s) => Buffer.from(s).toString("base64");

const ADMIN = "on:\n  workflow_dispatch:\n    inputs:\n      action:\n        default: \"on\"\n      as_schedule:\n        default: \"false\"\n  schedule:\n    - cron: \"17,47 * * * *\"\n";
const WEEKLY = "on:\n  schedule:\n    - cron: \"30 1 * * 1\"   # Mondays\n  workflow_dispatch:\n    inputs:\n      as_schedule:\n        description: x\n";
const NO_OPT = "on:\n  schedule:\n    - cron: '0 3 * * *'\n  workflow_dispatch:\n";
const TZ = "on:\n  schedule:\n    - cron: \"0 3 * * *\"\n      timezone: \"Asia/Kolkata\"\n  workflow_dispatch:\n    inputs:\n      as_schedule:\n        default: x\n";

test("cron: lists, ranges, steps, weekday 7, dom/dow OR; junk -> null", () => {
  assert.equal(iso(lastFire("17,47 * * * *", T("2026-12-14T09:40:00Z"))), "2026-12-14T09:17:00.000Z");
  assert.equal(iso(lastFire("17,47 * * * *", T("2026-12-14T09:47:00Z"))), "2026-12-14T09:47:00.000Z", "inclusive");
  assert.equal(iso(lastFire("30 1 * * 1", T("2026-12-14T09:10:00Z"))), "2026-12-14T01:30:00.000Z");
  assert.equal(iso(lastFire("30 1 * * 1", T("2026-12-14T01:29:00Z"))), "2026-12-07T01:30:00.000Z", "a week back");
  assert.equal(iso(lastFire("30 1 * * 7", T("2026-12-14T09:00:00Z"))), "2026-12-13T01:30:00.000Z", "7 = Sunday");
  assert.equal(iso(lastFire("*/20 8-10 * * *", T("2026-12-14T11:30:00Z"))), "2026-12-14T10:40:00.000Z");
  assert.equal(iso(lastFire("0 0 1 * 3", T("2026-12-14T09:00:00Z"))), "2026-12-09T00:00:00.000Z", "Wednesday OR the 1st");
  assert.equal(iso(lastFire("15 2 * 12 *", T("2026-12-14T02:14:00Z"))), "2026-12-13T02:15:00.000Z");
  for (const bad of ["", "* * * *", "60 * * * *", "MON * * * *", "5-1 * * * *", "*/0 * * * *", "1 1 1 13 *"]) assert.equal(parseCron(bad), null, bad);
  assert.equal(lastFire("0 0 31 2 *", T("2026-12-14T09:00:00Z")), null, "never within 8 days");
});

test("workflow file: crons, as_schedule opt-in, timezone; repo list", () => {
  assert.deepEqual(scheduleInfo(ADMIN), { crons: ["17,47 * * * *"], optIn: true, timezone: false });
  assert.deepEqual(scheduleInfo(WEEKLY), { crons: ["30 1 * * 1"], optIn: true, timezone: false });
  assert.deepEqual(scheduleInfo(NO_OPT), { crons: ["0 3 * * *"], optIn: false, timezone: false });
  assert.equal(scheduleInfo(TZ).timezone, true);
  assert.equal(scheduleInfo("on:\n  push:\n").crons.length, 0);
  assert.deepEqual(watchList("a/b, bad, a/b c/d e/f g/h i/j k/l"), ["a/b", "c/d", "e/f", "g/h", "i/j"]);
  assert.equal(REPO_SETTINGS.SCHEDULE_WATCH_REPOS.list, true, "admin page Repos row, list of repos");
  assert.deepEqual(canonicalRepoSetting("SCHEDULE_WATCH_REPOS", "o/a o/b"), { value: "o/a,o/b" });
});

function github({ runs = {}, files = { "admin-page.yml": ADMIN, "wc-version.yml": WEEKLY, "plain.yml": NO_OPT, "tz.yml": TZ, "ci.yml": "on: push\n" }, variable = "me/webchat", status = {} } = {}) {
  return (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/repos/me/mcp/actions/variables/SCHEDULE_WATCH_REPOS") return variable === null ? res(404, {}) : res(status.var || 200, { value: variable });
    if (u.pathname === "/repos/me/webchat") return res(status.repo || 200, { default_branch: "main" });
    if (u.pathname === "/repos/me/webchat/actions/workflows") return res(200, { workflows: [...Object.keys(files).map((f) => ({ path: `.github/workflows/${f}`, state: "active" })), { path: ".github/workflows/off.yml", state: "disabled_manually" }] });
    const fm = /^\/repos\/me\/webchat\/contents\/\.github\/workflows\/(.+)$/.exec(u.pathname);
    if (fm) return files[fm[1]] !== undefined ? res(200, { content: b64(files[fm[1]]) }) : res(404, {});
    const rm = /^\/repos\/me\/webchat\/actions\/workflows\/(.+)\/runs$/.exec(u.pathname);
    if (rm) return res(200, { total_count: (runs[rm[1]] || []).filter((t) => t >= u.searchParams.get("created").slice(2)).length });
    if (/\/dispatches$/.test(u.pathname) && init.method === "POST") return res(status.dispatch || 204);
    return res(599, {});
  };
}
const dispatched = (calls) => calls.filter((c) => c.url.endsWith("/dispatches")).map((c) => ({ file: decodeURIComponent(c.url.split("/workflows/")[1].split("/")[0]), body: JSON.parse(c.init.body), auth: c.init.headers.authorization }));

test("missed slots: started once with as_schedule=true as the owner; plain/timezone/push workflows never; then 30 min wait", async () => {
  const e = env();
  const now = T("2026-12-14T09:40:00Z");
  await withFetch(github({ runs: { "admin-page.yml": ["2026-12-14T00:09:05Z"] } }), async (calls) => {
    const r = await scheduleWatchTick(e, now);
    assert.deepEqual(r["me/webchat"], { "admin-page.yml": "dispatched", "wc-version.yml": "dispatched", "plain.yml": "skip: no as_schedule input", "tz.yml": "skip: timezone schedules not handled" });
    const d = dispatched(calls);
    assert.deepEqual(d.map((x) => x.file).sort(), ["admin-page.yml", "wc-version.yml"]);
    for (const x of d) { assert.deepEqual(x.body, { ref: "main", inputs: { as_schedule: "true" } }); assert.equal(x.auth, "Bearer t"); }
    assert.ok(!calls.some((c) => c.url.includes("off.yml")), "disabled workflows are not read");
    const n = calls.length;
    assert.deepEqual(await scheduleWatchTick(e, now + 5 * 60e3), { "me/webchat": "wait" });
    assert.equal(calls.length, n, "within 30 min: KV only, no GitHub call");
  });
});

test("slot is the latest one at least 30 min old; a run since it (any event) = nothing started; same slot never twice", async () => {
  const e = env();
  // 09:40: latest slot <= 09:10 is 08:47; a run at 08:50 covers it
  await withFetch(github({ runs: { "admin-page.yml": ["2026-12-14T08:50:00Z"], "wc-version.yml": ["2026-12-14T01:31:00Z"] } }), async (calls) => {
    const r = await watchRepo(e, "me/webchat", T("2026-12-14T09:40:00Z"));
    assert.equal(r["admin-page.yml"], "ran");
    assert.equal(r["wc-version.yml"], "ran");
    assert.equal(dispatched(calls).length, 0);
  });
  // a slot only 20 min old is not looked at yet (GitHub may still be late): 09:20 -> latest <= 08:50 is 08:47 (covered)
  const e2 = env();
  await withFetch(github({ runs: { "admin-page.yml": ["2026-12-14T08:48:00Z"], "wc-version.yml": ["2026-12-14T01:31:00Z"] } }), async (calls) => {
    assert.equal((await watchRepo(e2, "me/webchat", T("2026-12-14T09:07:00Z")))["admin-page.yml"], "ran");
    assert.equal(GRACE_MS, 30 * 60e3);
  });
  // dispatch recorded per slot: GitHub's run list lagging behind does not cause a second start
  const e3 = env();
  await withFetch(github(), async (calls) => {
    assert.equal((await watchRepo(e3, "me/webchat", T("2026-12-14T09:40:00Z")))["wc-version.yml"], "dispatched");
    assert.equal((await watchRepo(e3, "me/webchat", T("2026-12-14T10:15:00Z")))["wc-version.yml"], "done", "same Monday slot");
    assert.equal((await watchRepo(e3, "me/webchat", T("2026-12-14T10:15:00Z") + 31 * 60e3))["admin-page.yml"], "dispatched", "new half-hour slot");
  });
});

test("off switches and failures: SCHEDULE_WATCH=off, empty list, GitHub errors are reported and retried later", async () => {
  await withFetch(github(), async (calls) => {
    assert.equal(await scheduleWatchTick(env({ SCHEDULE_WATCH: "OFF" }), T("2026-12-14T09:40:00Z")), "off");
    assert.equal(calls.length, 0);
    assert.match(await scheduleWatchTick(env({ MCP_GH_PAT: "" }), T("2026-12-14T09:40:00Z")), /^error/);
  });
  await withFetch(github({ variable: null }), async (calls) => {
    assert.deepEqual(await scheduleWatchTick(env(), T("2026-12-14T09:40:00Z")), {}, "variable not set = nothing watched");
    assert.equal(dispatched(calls).length, 0);
  });
  const e = env();
  await withFetch(github({ status: { dispatch: 403 } }), async () => {
    const r = await watchRepo(e, "me/webchat", T("2026-12-14T09:40:00Z"));
    assert.equal(r["wc-version.yml"], "error: dispatch: GitHub answered 403");
  });
  await withFetch(github(), async () => {
    assert.equal(await watchRepo(e, "me/webchat", T("2026-12-14T09:50:00Z")), "wait");
    assert.equal((await watchRepo(e, "me/webchat", T("2026-12-14T10:11:00Z")))["wc-version.yml"], "dispatched", "a failed start is tried again at the next check");
  });
  await withFetch(github({ status: { repo: 500 } }), async () => {
    assert.equal(await watchRepo(env(), "me/webchat", T("2026-12-14T09:40:00Z")), "error: repo: GitHub answered 500");
  });
  // a GitHub hiccup reading the list keeps the last known list
  const e4 = env();
  await withFetch(github(), async () => { await scheduleWatchTick(e4, T("2026-12-14T09:40:00Z")); });
  await withFetch(github({ status: { var: 502 } }), async () => {
    assert.deepEqual(Object.keys(await scheduleWatchTick(e4, T("2026-12-14T09:40:00Z") + 11 * 60e3)), ["me/webchat"]);
  });
});

test("Worker cron calls the schedule watch", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(src, /import \{ scheduleWatchTick \} from "\.\/schedule-watch\.js"/);
  assert.match(src, /async scheduled\([\s\S]*?ctx\.waitUntil\(scheduleWatchTick\(env, undefined, net\.fetch\)/);
});
