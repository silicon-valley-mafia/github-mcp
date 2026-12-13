import test from "node:test";
import assert from "node:assert/strict";
import { housekeepingTick, weekStartUTC, scheduleTargets, HK_KEY } from "../src/housekeeping-backstop.js";

function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
function env(extra = {}) { return { GH_REPO: "o/r", MCP_GH_PAT: "x", STATE: kv(), ...extra }; }
function stub(routes) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", body: init.body });
    for (const [re, res] of routes) if (re.test(String(url))) return typeof res === "function" ? res(url, init) : new Response(res.body == null ? null : JSON.stringify(res.body), { status: res.status });
    return new Response(null, { status: 500 });
  };
  return calls;
}
const SUN_0400 = new Date("2026-12-13T04:00:00Z"); // Sunday
const VAR = [/\/actions\/variables\/HOUSEKEEPING_SCHEDULE$/, { status: 200, body: { value: "# c\no/a runs 30\n" } }];

test("weekStartUTC = Sunday 00:00 UTC", () => {
  assert.equal(new Date(weekStartUTC(new Date("2026-12-16T10:00:00Z"))).toISOString(), "2026-12-13T00:00:00.000Z");
  assert.equal(new Date(weekStartUTC(new Date("2026-12-13T00:00:00Z"))).toISOString(), "2026-12-13T00:00:00.000Z");
  assert.equal(new Date(weekStartUTC(new Date("2026-12-12T23:59:59Z"))).toISOString(), "2026-12-06T00:00:00.000Z");
});
test("scheduleTargets ignores comments and blanks", () => {
  assert.deepEqual(scheduleTargets("# x\n\n o/a runs 30 \r\n#y"), ["o/a runs 30"]);
});
test("not due before Sunday 03:30 UTC; off switch", async () => {
  const calls = stub([]);
  assert.equal(await housekeepingTick(env(), new Date("2026-12-13T03:00:00Z")), "not due");
  assert.equal(await housekeepingTick(env({ HOUSEKEEPING_BACKSTOP: "off" }), SUN_0400), "off");
  assert.equal(calls.length, 0);
});
test("missed run -> dispatches once with empty repo input, then done for the week", async () => {
  const e = env();
  const calls = stub([VAR, [/\/runs\?/, { status: 200, body: { total_count: 0, workflow_runs: [] } }], [/\/dispatches$/, { status: 204 }]]);
  assert.equal(await housekeepingTick(e, SUN_0400), "dispatched");
  const d = calls.find((c) => c.url.endsWith("/dispatches"));
  assert.equal(d.method, "POST");
  assert.deepEqual(JSON.parse(d.body), { ref: "main", inputs: { repo: "" } });
  assert.ok(calls.find((c) => c.url.includes("/runs?")).url.includes(encodeURIComponent(">=2026-12-13T00:00:00.000Z")));
  assert.equal(await housekeepingTick(e, new Date("2026-12-15T09:00:00Z")), "done");
  assert.equal(calls.filter((c) => c.url.endsWith("/dispatches")).length, 1);
  // next week it checks again
  assert.equal(await housekeepingTick(e, new Date("2026-12-20T04:00:00Z")), "dispatched");
});
test("run already there -> no dispatch", async () => {
  const calls = stub([VAR, [/\/runs\?/, { status: 200, body: { total_count: 1 } }]]);
  assert.equal(await housekeepingTick(env(), SUN_0400), "ran");
  assert.equal(calls.filter((c) => c.url.endsWith("/dispatches")).length, 0);
});
test("no variable / only comments -> nothing started", async () => {
  let calls = stub([[/variables/, { status: 404 }]]);
  assert.equal(await housekeepingTick(env(), SUN_0400), "no schedule");
  calls = stub([[/variables/, { status: 200, body: { value: "# nothing\n" } }]]);
  assert.equal(await housekeepingTick(env(), SUN_0400), "no schedule");
  assert.equal(calls.length, 1);
});
test("GitHub error -> retried at most hourly", async () => {
  const e = env();
  const calls = stub([VAR, [/\/runs\?/, { status: 200, body: { total_count: 0 } }], [/\/dispatches$/, { status: 403 }]]);
  assert.match(await housekeepingTick(e, SUN_0400), /dispatch: GitHub answered 403/);
  assert.equal(await housekeepingTick(e, new Date("2026-12-13T04:30:00Z")), "wait");
  const st = JSON.parse(e.STATE.m.get(HK_KEY));
  assert.equal(st.tries, 1);
  assert.match(await housekeepingTick(e, new Date("2026-12-13T05:01:00Z")), /403/);
  assert.equal(calls.filter((c) => c.url.endsWith("/dispatches")).length, 2);
});
