// 2026-12-14: GitHub's schedule started none of e2e / platform-e2e / token-expiry on Monday; the Worker cron backstops them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { backstopOne, scheduleBackstopTick, slotStart, BACKSTOPS, keyFor } from "../src/schedule-backstop.js";

const B = Object.fromEntries(BACKSTOPS.map((b) => [b.file, b]));
const MON_0400 = new Date("2026-12-14T04:00:00Z"); // Monday
function kv() { const m = new Map(); return { m, get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => { m.set(k, v); } }; }
function env(extra = {}) { return { GH_REPO: "o/r", MCP_GH_PAT: "t", STATE: kv(), ...extra }; }
function withFetch(handler, fn) {
  const old = globalThis.fetch; const calls = [];
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init); };
  return fn(calls).finally(() => { globalThis.fetch = old; });
}
const res = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
const noRuns = (url) => (url.includes("/runs?") ? res(200, { total_count: 0 }) : res(204));

test("slot windows: daily = today 00:00 UTC; weekly = latest matching weekday", () => {
  assert.equal(new Date(slotStart(B["e2e.yml"], MON_0400)).toISOString(), "2026-12-14T00:00:00.000Z");
  assert.equal(new Date(slotStart(B["platform-e2e.yml"], new Date("2026-12-17T10:00:00Z"))).toISOString(), "2026-12-14T00:00:00.000Z");
  assert.equal(new Date(slotStart(B["platform-e2e.yml"], new Date("2026-12-13T10:00:00Z"))).toISOString(), "2026-12-07T00:00:00.000Z");
});

test("missed e2e slot: started once with as_schedule=true (gate keeps HEALTH_CHECK_DAYS), then done for the day", async () => {
  const e = env();
  await withFetch(noRuns, async (calls) => {
    assert.equal(await backstopOne(e, B["e2e.yml"], new Date("2026-12-14T03:00:00Z")), "not due");
    assert.equal(calls.length, 0);
    assert.equal(await backstopOne(e, B["e2e.yml"], MON_0400), "dispatched");
    const d = calls.find((c) => c.url.endsWith("/actions/workflows/e2e.yml/dispatches"));
    assert.deepEqual(JSON.parse(d.init.body), { ref: "main", inputs: { as_schedule: "true" } });
    assert.match(d.init.headers.authorization, /^Bearer t$/, "owner's token -> the run's actor is the owner");
    assert.equal(await backstopOne(e, B["e2e.yml"], new Date("2026-12-14T20:00:00Z")), "done");
    assert.equal(await backstopOne(e, B["e2e.yml"], new Date("2026-12-15T04:00:00Z")), "dispatched", "next day = new slot");
  });
});

test("a run already in the slot (any event) -> no start; weekly ones only on Monday after their slot", async () => {
  await withFetch((url) => (url.includes("/runs?") ? res(200, { total_count: 1 }) : res(500)), async (calls) => {
    assert.equal(await backstopOne(env(), B["token-expiry.yml"], new Date("2026-12-14T05:00:00Z")), "ran");
    assert.ok(calls[0].url.includes("created=%3E%3D2026-12-14T00%3A00%3A00.000Z"));
    assert.ok(!calls.some((c) => c.url.endsWith("/dispatches")));
  });
  await withFetch(noRuns, async () => {
    assert.equal(await backstopOne(env(), B["token-expiry.yml"], new Date("2026-12-14T04:00:00Z")), "not due");
    const r = await scheduleBackstopTick(env(), new Date("2026-12-16T09:00:00Z")); // Wednesday: Monday's slot still open
    assert.deepEqual(r, { "e2e.yml": "dispatched", "platform-e2e.yml": "dispatched", "token-expiry.yml": "dispatched" });
  });
});

test("failures retry at most once an hour; off switches; missing secrets never call GitHub", async () => {
  const e = env();
  await withFetch((url) => (url.includes("/runs?") ? res(200, { total_count: 0 }) : res(403)), async () => {
    assert.match(await backstopOne(e, B["platform-e2e.yml"], MON_0400), /dispatch: GitHub answered 403/);
    assert.equal(await backstopOne(e, B["platform-e2e.yml"], new Date("2026-12-14T04:30:00Z")), "wait");
    assert.equal(JSON.parse(e.STATE.m.get(keyFor("platform-e2e.yml"))).tries, 1);
    assert.match(await backstopOne(e, B["platform-e2e.yml"], new Date("2026-12-14T05:01:00Z")), /403/);
    assert.equal(JSON.parse(e.STATE.m.get(keyFor("platform-e2e.yml"))).tries, 2);
  });
  await withFetch(noRuns, async (calls) => {
    assert.equal(await backstopOne(env({ SCHEDULE_BACKSTOP: "OFF" }), B["e2e.yml"], MON_0400), "off");
    assert.equal(await backstopOne(env({ SCHEDULE_BACKSTOP_SKIP: "x.yml, e2e.yml" }), B["e2e.yml"], MON_0400), "skip");
    assert.match(await backstopOne(env({ MCP_GH_PAT: "" }), B["e2e.yml"], MON_0400), /not set/);
    assert.equal(calls.length, 0);
  });
});

test("every backstop matches its workflow's cron (due = one hour after the slot) and the workflow can be dispatched", () => {
  for (const b of BACKSTOPS) {
    const y = readFileSync(new URL(`../../.github/workflows/${b.file}`, import.meta.url), "utf8");
    assert.match(y, /^  workflow_dispatch:/m, b.file);
    const m = /cron: "(\d+) (\d+) \* \* (\*|\d)"/.exec(y);
    assert.ok(m, `${b.file}: cron`);
    assert.equal(b.due, (Number(m[2]) + Number(m[1]) / 60 + 1) * 3600e3, `${b.file}: due one hour after ${m[2]}:${m[1]}`);
    assert.equal(b.weekday, m[3] === "*" ? null : Number(m[3]), `${b.file}: weekday`);
    for (const k of Object.keys(b.inputs || {})) assert.match(y, new RegExp(`^      ${k}:`, "m"), `${b.file}: input ${k}`);
  }
  const e2e = readFileSync(new URL("../../.github/workflows/e2e.yml", import.meta.url), "utf8");
  assert.match(e2e, /EVENT: \$\{\{ inputs\.as_schedule == 'true' && 'schedule' \|\| github\.event_name \}\}/, "a backstop start counts as the schedule (HEALTH_CHECK_DAYS decides)");
});

test("Worker cron calls the schedule backstop", () => {
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(src, /import \{ scheduleBackstopTick \} from "\.\/schedule-backstop\.js";/);
  assert.match(src, /ctx\.waitUntil\(scheduleBackstopTick\(env, undefined, net\.fetch\)\.catch\(\(\) => \{\}\)\);/);
});
