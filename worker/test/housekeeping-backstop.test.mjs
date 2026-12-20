import { readFileSync } from 'node:fs';
import { alreadyCompleted, preflight } from '../../scripts/housekeeping-preflight.mjs';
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

test('weekStartUTC = Sunday 00:00 UTC for all seven dates across New Year', () => {
  const sunday=Date.parse('2026-12-27T00:00:00Z');
  for(let day=0;day<7;day++) {
    assert.equal(weekStartUTC(new Date(sunday+day*86400000)),sunday);
    assert.equal(weekStartUTC(new Date(sunday+(day+1)*86400000-1)),sunday);
  }
  assert.equal(weekStartUTC(new Date('2027-01-03T00:00Z')),sunday+7*86400000);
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
const scheduled = { id: 41, event: "schedule", created_at: "2026-12-13T02:30:00Z", run_attempt: 2,
  status: "completed", conclusion: "success" };
const dispatched = { ...scheduled, id: 42, event: "workflow_dispatch" };
const hour = n => new Date(+SUN_0400 + n * 3600e3);
const state = e => e.STATE.get(HK_KEY, "json");
function github(runs, name = "Weekly live complete", conclusion = "success") {
  return stub([VAR, [/\/runs\?/, { status: 200, body: { workflow_runs: runs } }],
    [/\/attempts\/2\/jobs$/, { status: 200, body: { jobs: [{ conclusion: "success", steps: [{ name, conclusion }] }] } }],
    [/\/dispatches$/, { status: 200, body: { workflow_run_id: 42 } }]]);
}

test("dispatch waits for its own full live run, not a manual success", async () => {
  const e = env();
  const runs = [{ ...dispatched, id: 43 }];
  const calls = github(runs, 'Weekly live partial with reasons {"metadata:timeout":2,"run_delete:http_403":1}');
  assert.equal(await housekeepingTick(e, SUN_0400), "dispatched");
  const d = calls.find(c => c.method === "POST");
  assert.deepEqual(JSON.parse(d.body), { ref: "main", inputs: { repo: "", dry_run: false, backstop: true }, return_run_details: true });
  assert.equal((await state(e)).done, false);
  runs.push({ ...dispatched, status: "in_progress", conclusion: null });
  assert.equal(await housekeepingTick(e, hour(1)), "wait");
  assert.equal((await state(e)).done, false);
  runs[1] = dispatched;
  assert.equal(await housekeepingTick(e, hour(2)), "ran");
  assert.equal((await state(e)).partial, true);
  assert.deepEqual((await state(e)).reason_counts, { 'metadata:timeout': 2, 'run_delete:http_403': 1 });
  assert.equal(await housekeepingTick(e, hour(3)), "done");
  assert.equal(calls.filter(c => c.method === "POST").length, 1);
  assert.equal(await housekeepingTick(e, hour(168)), "dispatched");
});
test("newer manual and failed runs do not hide a successful scheduled run", async () => {
  const calls = github([dispatched, { ...scheduled, id: 45, conclusion: "failure" }, scheduled]);
  assert.equal(await housekeepingTick(env(), SUN_0400), "ran");
  assert.equal(calls.some(c => c.method === "POST"), false);
});
test("ignore stale done flags, unsuccessful runs, skipped markers and unqualified partials", async () => {
  for (const [run, marker, conclusion] of [
    [{ ...scheduled, conclusion: "cancelled" }], [{ ...scheduled, conclusion: "failure" }],
    [scheduled, "Weekly live complete", "skipped"], [scheduled, "Weekly live partial"],
    [scheduled, "Clean up"], [dispatched], [{ ...scheduled, created_at: "2026-12-06T23:59:59Z" }],
  ]) {
    const e = env();
    await e.STATE.put(HK_KEY, JSON.stringify({ week: "2026-12-13", result: "dispatched", done: true }));
    github([run], marker, conclusion);
    assert.equal(await housekeepingTick(e, SUN_0400), "dispatched");
    assert.equal((await state(e)).done, false);
  }
});
test("failed backstop run is retried and failure time survives recovery", async () => {
  const e = env();
  github([]);
  await housekeepingTick(e, SUN_0400);
  github([{ ...dispatched, conclusion: "failure" }]);
  assert.equal(await housekeepingTick(e, hour(1)), "dispatched");
  github([scheduled]);
  assert.equal(await housekeepingTick(e, hour(2)), "ran");
  assert.match((await state(e)).last, /failure/);
  assert.equal((await state(e)).failed_at, hour(1).toISOString());
});
test('accepted starts stop at the configured budget; errors do not keep moving the alert time', async () => {
  for (const [value, limit] of [[undefined, 2], ['1', 1], ['5', 5], ['0', 2], ['6', 2], ['1.5', 2]]) {
    const e = env({ HOUSEKEEPING_BACKSTOP_MAX_PER_WEEK: value });
    const calls = github([{ ...dispatched, conclusion: 'failure' }]);
    for (let i = 0; i < limit; i++) assert.equal(await housekeepingTick(e, hour(i)), 'dispatched');
    assert.equal(await housekeepingTick(e, hour(limit)), 'capped');
    assert.equal(await housekeepingTick(e, hour(limit + 1)), 'capped');
    assert.equal(calls.filter(c => c.method === 'POST').length, limit);
    assert.match((await state(e)).last, /failure.*limit reached/);
    assert.equal((await state(e)).failed_at, hour(limit).toISOString());
    assert.equal(await housekeepingTick(e, hour(168)), 'dispatched');
    assert.equal((await state(e)).starts, 1);
  }
});

test('200/204 without an ID spend a start and can still be verified after the cap', async () => {
  for (const status of [200, 204]) {
    const e = env({ HOUSEKEEPING_BACKSTOP_MAX_PER_WEEK: '1' });
    const calls = stub([VAR, [/runs\?/, { status: 200, body: { workflow_runs: [] } }], [/dispatches$/, { status }]]);
    assert.equal(await housekeepingTick(e, SUN_0400), 'dispatched');
    assert.equal(await housekeepingTick(e, hour(1)), 'capped');
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
    github([{ ...dispatched, display_title: 'Weekly housekeeping backstop', created_at: SUN_0400.toISOString() }]);
    assert.equal(await housekeepingTick(e, hour(2)), 'ran');
    assert.equal((await state(e)).verified_run_id, dispatched.id);
  }
});

test('late schedule skips only a successful full-plan backstop in this Sunday window', async () => {
  const run = { ...dispatched, display_title: 'Weekly housekeeping backstop' };
  for (const [changes, name, expected] of [
    [{}, 'Weekly live complete', true], [{}, 'Weekly live partial with reasons {"metadata:timeout":2}', true],
    [{}, 'Weekly live partial with reasons {"private":1}', false], [{}, 'Clean up', false],
    [{ display_title: 'manual' }, 'Weekly live complete', false], [{ conclusion: 'failure' }, 'Weekly live complete', false],
    [{ created_at: '2026-12-06T23:59:59Z' }, 'Weekly live complete', false],
  ]) {
    const get = async path => path === '/variables/HOUSEKEEPING_SCHEDULE' ? {updated_at:'2026-12-01T00:00:00Z'} : path.endsWith('/attempts/2/jobs') ?
      { jobs: [{ conclusion: 'success', steps: [{ name, conclusion: 'success' }] }] } : { workflow_runs: [{ ...run, ...changes }] };
    assert.equal(await alreadyCompleted(get, SUN_0400), expected);
  }
});

test('Sunday dispatch errors spend nothing; Tuesday retries and verifies under the same budget', async () => {
  const e = env();
  stub([VAR, [/runs\?/, { status: 200, body: { workflow_runs: [] } }], [/dispatches$/, { status: 503 }]]);
  for (let i=0; i<48; i++) assert.match(await housekeepingTick(e, hour(i)), /503/);
  assert.equal((await state(e)).starts, 0);
  const runs = [], calls = github(runs);
  assert.equal(await housekeepingTick(e, hour(48)), 'dispatched');
  runs.push({...dispatched, created_at:hour(48).toISOString()});
  assert.equal(await housekeepingTick(e, hour(49)), 'ran');
  assert.equal(await housekeepingTick(e, hour(150)), 'done');
  assert.equal((await state(e)).week, '2026-12-13');
  assert.equal(calls.filter(c=>c.method==='POST').length,1);
});

test('Monday and New Year do not reset Sunday budget; Saturday 23:59 is eligible',async()=>{
  const e=env(),calls=github([]);
  const tick=date=>housekeepingTick(e,new Date(date+'Z'));
  assert.equal(await tick('2026-12-27T03:30:00'),'dispatched');
  assert.equal(await tick('2027-01-02T23:59:59'),'dispatched');
  assert.equal((await state(e)).week,'2026-12-27');
  assert.equal((await state(e)).starts,2);
  assert.equal(await tick('2027-01-03T00:00:00'),'not due');
  assert.equal(await tick('2027-01-03T03:30:00'),'dispatched');
  assert.equal((await state(e)).week,'2027-01-03');
  assert.equal(await tick('2027-01-04T00:00:00'),'dispatched');
  assert.equal(await tick('2027-01-05T05:30:00'),'capped');
  assert.equal(calls.filter(c=>c.method==='POST').length,4);
});

test('prior Saturday cannot consume a new budget or prove Sunday completion',async()=>{
  const e=env({HOUSEKEEPING_BACKSTOP_MAX_PER_WEEK:'1'});
  github([{...dispatched,display_title:'Weekly housekeeping backstop',created_at:'2026-12-12T23:59:59Z'}]);
  assert.equal(await housekeepingTick(e,SUN_0400),'dispatched');
});

test('preflight counts only backstops at or after the schedule edit in this Sunday window',async()=>{
  for(const [date,expected] of [['2026-12-13T04:59:59Z',false],['2026-12-13T05:00:00Z',true],['2026-12-14T01:00:00Z',true]]){
    let jobs=0;
    const get=async path=>{
      if(path==='/variables/HOUSEKEEPING_SCHEDULE')return {updated_at:'2026-12-13T05:00:00Z'};
      if(path.includes('/runs?'))return {workflow_runs:[{...dispatched,display_title:'Weekly housekeeping backstop',created_at:date}]};
      jobs++;return {jobs:[{conclusion:'success',steps:[{name:'Weekly live complete',conclusion:'success'}]}]};
    };
    assert.equal(await alreadyCompleted(get,hour(48)),expected);assert.equal(jobs,Number(expected));
  }
});

test('preflight errors warn without exposing response text or spending a backstop start',async()=>{
  for(const failAt of [1,2,3]){
    const warnings=[],paths=[];
    const skip=await preflight(async path=>{
      paths.push(path);if(paths.length===failAt)throw Error('private response');
      if(paths.length===1)return {updated_at:'2026-12-01T00:00:00Z'};
      return {workflow_runs:[{...dispatched,display_title:'Weekly housekeeping backstop'}]};
    },SUN_0400,w=>warnings.push(w));
    assert.equal(skip,false);assert.equal(warnings.length,1);assert.match(warnings[0],/continuing scheduled cleanup/);
    assert.doesNotMatch(warnings[0],/private response/);assert.ok(paths.every(p=>!p.includes('/dispatches')));
  }
  const e=env(),calls=github([scheduled]);
  assert.equal(await housekeepingTick(e,SUN_0400),'ran');assert.equal((await state(e)).starts,0);
  assert.ok(calls.every(c=>c.method==='GET'));
});

test('deployment forwards the cap and the scheduled preflight guards the live step', () => {
  const workflow = file => readFileSync(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), 'utf8');
  assert.match(workflow('housekeeping'),/id: preflight\s+if: github.event_name == 'schedule'\s+continue-on-error: true/);
  const deploy = workflow('deploy');
  assert.ok(deploy.includes('HOUSEKEEPING_BACKSTOP_MAX_PER_WEEK: ${{ vars.HOUSEKEEPING_BACKSTOP_MAX_PER_WEEK }}'));
  assert.match(deploy, /\bHOUSEKEEPING_BACKSTOP_MAX_PER_WEEK\s+HOUSEKEEPING_WORKFLOW\b/);
  assert.match(workflow('housekeeping'), /id: preflight\s+if: github.event_name == 'schedule'[\s\S]*run: node scripts\/housekeeping-preflight.mjs[\s\S]*id: weekly\s+if: steps.preflight.outputs.skip != 'true' && \(/);
});

test("dry-only plan never completes or triggers a live retry", async () => {
  const e = env();
  const calls = stub([[/variables/, { status: 200, body: { value: "o/a runs 30 dry # preview" } }]]);
  assert.equal(await housekeepingTick(e, SUN_0400), "no schedule");
  assert.equal((await state(e)).done, false);
  assert.equal(calls.length, 1);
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
  const calls = stub([VAR, [/\/runs\?/, { status: 200, body: { total_count: 0, workflow_runs: [] } }], [/\/dispatches$/, { status: 403 }]]);
  assert.match(await housekeepingTick(e, SUN_0400), /dispatch: GitHub answered 403/);
  assert.equal(await housekeepingTick(e, new Date("2026-12-13T04:30:00Z")), "wait");
  const st = JSON.parse(e.STATE.m.get(HK_KEY));
  assert.equal(st.tries, 1);
  assert.equal(st.failed_at, SUN_0400.toISOString());
  assert.match(await housekeepingTick(e, new Date("2026-12-13T05:01:00Z")), /403/);
  assert.equal(calls.filter((c) => c.url.endsWith("/dispatches")).length, 2);
});
