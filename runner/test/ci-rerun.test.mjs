// wait_for_checks rerun_cancelled (owner idea 2026-12-15): cancelled GitHub Actions jobs (no runner found, e.g. macOS /
// iOS queues) are re-run by the server while it waits. Never when a check really failed; only once the run finished;
// at most N re-runs per run (GitHub's run_attempt); the re-run uses the caller's token (writeGh), polls stay internal.
import test from "node:test";
import assert from "node:assert/strict";
import { CI_TOOLS, makeCiTools } from "../ci-tools.mjs";
import { effectOf, checkCall, normalizeProfile } from "../../worker/src/profiles.js";

process.env.ALLOWED_OWNERS = "zq-owner-7731";
const O = "zq-owner-7731", R = "r";
const SHA = "c".repeat(40);
const cr = (id, name, status, conclusion) => ({ id, name, status, conclusion, html_url: `https://x/${name}`, app: { slug: "github-actions" } });

// frames: check-runs per look (last repeats). runs: run_id -> { status, run_attempt, jobs: [{conclusion}] }.
// jobRun: job_id -> run_id. postFail: { path-part: status } makes a POST fail.
function rig({ frames, runs = {}, jobRun = {}, postFail = {}, afterPost = null, annotations = {} }) {
  let t = 0, i = 0;
  const reads = [], posts = [];
  const gh = async (method, url) => {
    reads.push(`${method} ${url}`);
    if (method !== "GET") throw new Error("polling token must not write: " + url);
    const an = url.match(/\/check-runs\/(\d+)\/annotations$/);
    if (an) { if (!annotations[an[1]]) { const e = new Error("GitHub API 404"); e.status = 404; throw e; } return { status: 200, data: annotations[an[1]] }; }
    if (url.includes("/check-runs")) { const f = frames[Math.min(i, frames.length - 1)]; i++; return { status: 200, data: { check_runs: f } }; }
    if (url.endsWith("/status?per_page=100")) return { status: 200, data: { statuses: [] } };
    if (url.includes("/actions/runs?head_sha=")) return { status: 200, data: { workflow_runs: [] } };
    let m = url.match(/\/actions\/jobs\/(\d+)$/);
    if (m) return { status: 200, data: { id: Number(m[1]), run_id: jobRun[m[1]], steps: [] } };
    m = url.match(/\/actions\/runs\/(\d+)\/jobs\?/);
    if (m) return { status: 200, data: { jobs: (runs[m[1]] && runs[m[1]].jobs) || [] } };
    m = url.match(/\/actions\/runs\/(\d+)$/);
    if (m) { const r = typeof runs[m[1]] === "function" ? runs[m[1]](i) : runs[m[1]]; if (!r) { const e = new Error("GitHub API 404"); e.status = 404; throw e; } return { status: 200, data: { id: Number(m[1]), html_url: `https://x/runs/${m[1]}`, ...r } }; }
    if (url.includes("/logs")) return Buffer.from("");
    throw new Error("unexpected " + url);
  };
  const writeGh = async (method, url, body) => {
    posts.push(`${method} ${url}`);
    for (const [part, st] of Object.entries(postFail)) if (url.includes(part)) { const e = new Error(`GitHub API ${st}: refused`); e.status = st; throw e; }
    if (afterPost) afterPost(url);
    return { status: 201, data: {} };
  };
  const ci = makeCiTools({ gh, writeGh, now: () => t, sleep: async (ms) => { t += ms; } });
  return { w: ci.tools.wait_for_checks, stats: ci.stats, reads, posts };
}

test("schema + effect: rerun_cancelled is optional 0-3; with it the call is a write, without it a read", () => {
  const p = CI_TOOLS[0].inputSchema.properties.rerun_cancelled;
  assert.equal(p.type, "integer");
  assert.match(CI_TOOLS[0].description, /rerun_cancelled/);
  assert.equal(effectOf("wait_for_checks", { owner: O, repo: R, ref: "main" }), "read");
  assert.equal(effectOf("wait_for_checks", { owner: O, repo: R, ref: "main", rerun_cancelled: 0 }), "read");
  assert.equal(effectOf("wait_for_checks", { owner: O, repo: R, ref: "main", rerun_cancelled: 2 }), "write");
  // research 2026-12-15: some clients cut or refuse tool descriptions over 1,024 characters
  assert.ok(CI_TOOLS.every((t) => t.description.length <= 1024), CI_TOOLS.map((t) => `${t.name} ${t.description.length}`).join(", "));
});

test("policy: read-only connection may wait but not re-run; branch-limited connection is refused the re-run", () => {
  const ro = normalizeProfile({ tier: "read-only" });
  assert.equal(checkCall(ro, "wait_for_checks", { owner: O, repo: R, ref: "main" }).ok, true);
  const r1 = checkCall(ro, "wait_for_checks", { owner: O, repo: R, ref: "main", rerun_cancelled: 2 });
  assert.equal(r1.ok, false); assert.equal(r1.code, "tier_too_low");
  const rw = normalizeProfile({ tier: "read-write" });
  assert.equal(checkCall(rw, "wait_for_checks", { owner: O, repo: R, pull_number: 3, rerun_cancelled: 2 }).ok, true);
  const br = normalizeProfile({ tier: "read-write", write_branches: ["feature/*"] });
  const r2 = checkCall(br, "wait_for_checks", { owner: O, repo: R, pull_number: 3, rerun_cancelled: 2 });
  assert.equal(r2.ok, false); assert.equal(r2.code, "branch_not_allowed");
  assert.equal(checkCall(br, "wait_for_checks", { owner: O, repo: R, pull_number: 3 }).ok, true, "plain wait stays allowed");
});

test("cancelled macOS job, nothing failed: run's cancelled jobs re-run (rerun-failed-jobs), wait continues, ends success", async () => {
  const runs = { 900: { status: "completed", run_attempt: 1, jobs: [{ conclusion: "success" }, { conclusion: "cancelled" }] } };
  const frames = [
    [cr(1, "ubuntu", "completed", "success"), cr(2, "macos", "completed", "cancelled")],
    [cr(1, "ubuntu", "completed", "success"), cr(3, "macos", "queued", null)],
    [cr(1, "ubuntu", "completed", "success"), cr(3, "macos", "completed", "success")],
  ];
  const g = rig({ frames, runs, jobRun: { 2: 900 } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 60, rerun_cancelled: 2 });
  assert.deepEqual(g.posts, [`POST /repos/${O}/${R}/actions/runs/900/rerun-failed-jobs`]);
  assert.equal(r.state, "success"); assert.equal(r.finished, true);
  assert.equal(r.reruns.length, 1); assert.equal(r.reruns[0].rerun, true); assert.equal(r.reruns[0].attempt, 2);
  assert.deepEqual(r.reruns[0].jobs, ["macos"]);
  assert.equal(g.stats().reruns, 1);
});

test("a real failure: nothing is re-run (a re-run never hides a failure)", async () => {
  const runs = { 900: { status: "completed", run_attempt: 1, jobs: [] } };
  const frames = [[cr(1, "ubuntu", "completed", "failure"), cr(2, "macos", "completed", "cancelled")]];
  const g = rig({ frames, runs, jobRun: { 2: 900 } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 30, rerun_cancelled: 3, log_lines: 0 });
  assert.equal(g.posts.length, 0);
  assert.equal(r.state, "failure"); assert.equal(r.reruns, undefined);
});

test("default (no rerun_cancelled): cancelled ends the wait as before, no write, note suggests the option", async () => {
  const frames = [[cr(1, "ubuntu", "completed", "success"), cr(2, "macos", "completed", "cancelled")]];
  const g = rig({ frames, runs: { 900: { status: "completed", run_attempt: 1 } }, jobRun: { 2: 900 } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 30 });
  assert.equal(g.posts.length, 0);
  assert.equal(r.state, "cancelled"); assert.equal(r.finished, true);
  assert.match(r.cancelled_note, /rerun_cancelled/);
  assert.equal(g.reads.some((u) => u.includes("/actions/jobs/2")), false, "no extra reads either");
  assert.equal(r.cancelled[0].why, undefined, "no annotations readable: no why, still no error");
});

test("cancelled checks quote GitHub's reason from the annotations (live 2026-12-15 macOS capacity), first 3 only", async () => {
  const notAcquired = { annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" };
  const capacity = { annotation_level: "notice", message: "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times." };
  const frames = [[cr(1, "ubuntu", "completed", "success"), cr(2, "macos-20", "completed", "cancelled"), cr(3, "macos-22", "completed", "cancelled"),
    cr(4, "c4", "completed", "cancelled"), cr(5, "c5", "completed", "cancelled")]];
  const g = rig({ frames, annotations: { 2: [notAcquired, capacity, { annotation_level: "other", message: "x" }], 3: [], 4: [notAcquired], 5: [notAcquired] } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 30 });
  assert.equal(r.state, "cancelled");
  assert.deepEqual(r.cancelled[0].why, [notAcquired.message, capacity.message]);
  assert.equal(r.cancelled[1].why, undefined, "empty annotations: no why");
  assert.deepEqual(r.cancelled[2].why, [notAcquired.message]);
  assert.equal(r.cancelled[3].why, undefined, "only the first 3 cancelled checks are looked up");
  assert.equal(g.reads.filter((u) => u.endsWith("/annotations")).length, 3);
  assert.match(r.cancelled_note, /`why`/);
});

test("limit: run already at attempt 3 with rerun_cancelled 2 -> not re-run, said why, wait ends cancelled", async () => {
  const frames = [[cr(2, "macos", "completed", "cancelled")]];
  const g = rig({ frames, runs: { 900: { status: "completed", run_attempt: 3, jobs: [] } }, jobRun: { 2: 900 } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 30, rerun_cancelled: 2 });
  assert.equal(g.posts.length, 0);
  assert.equal(r.state, "cancelled"); assert.equal(r.finished, true);
  assert.match(r.reruns[0].reason, /limit reached: 2 re-run/);
});

test("run still busy: not re-run yet, reason given, no POST", async () => {
  const frames = [[cr(2, "macos", "completed", "cancelled"), cr(4, "other", "in_progress", null)]];
  const g = rig({ frames, runs: { 900: { status: "in_progress", run_attempt: 1 } }, jobRun: { 2: 900 } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 10, rerun_cancelled: 1 });
  assert.equal(g.posts.length, 0);
  assert.match(r.reruns[0].reason, /run still in_progress/);
  assert.equal(r.finished, false); assert.equal(r.next.rerun_cancelled, 1, "next keeps the option");
});

test("run had a real failed job outside the filter: only the cancelled job is re-run (jobs/{id}/rerun)", async () => {
  const runs = { 900: { status: "completed", run_attempt: 1, jobs: [{ conclusion: "failure" }, { conclusion: "cancelled" }] } };
  const frames = [[cr(2, "macos", "completed", "cancelled")], [cr(5, "macos", "completed", "success")]];
  const g = rig({ frames, runs, jobRun: { 2: 900 } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 30, rerun_cancelled: 1, names: ["macos"] });
  assert.deepEqual(g.posts, [`POST /repos/${O}/${R}/actions/jobs/2/rerun`]);
  assert.equal(r.state, "success");
});

test("two cancelled jobs in one run -> one POST; GitHub refusing the re-run is reported, counted, never thrown", async () => {
  const frames = [[cr(2, "mac20", "completed", "cancelled"), cr(3, "mac22", "completed", "cancelled")]];
  const runs = { 900: { status: "completed", run_attempt: 1, jobs: [] } };
  const g = rig({ frames, runs, jobRun: { 2: 900, 3: 900 }, postFail: { "/rerun": 403 } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 30, rerun_cancelled: 2 });
  assert.equal(g.posts.length, 1, "one POST per run, not per job, and no retry loop after a refusal");
  assert.equal(r.reruns[0].rerun, false); assert.match(r.reruns[0].reason, /refused the re-run \(403\)/);
  assert.deepEqual(r.reruns[0].jobs, ["mac20", "mac22"]);
  assert.equal(r.state, "cancelled"); assert.equal(r.finished, true);
  assert.equal(g.stats().rerun_errors, 1);
});

test("two cancelled jobs, clean run: one POST re-runs both; run with a real failure: one at a time, the rest listed as later", async () => {
  const frames = [[cr(2, "mac20", "completed", "cancelled"), cr(3, "mac22", "completed", "cancelled")]];
  const g = rig({ frames, runs: { 900: { status: "completed", run_attempt: 1, jobs: [{ conclusion: "cancelled" }, { conclusion: "cancelled" }] } }, jobRun: { 2: 900, 3: 900 } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 20, rerun_cancelled: 2 });
  assert.deepEqual(g.posts, [`POST /repos/${O}/${R}/actions/runs/900/rerun-failed-jobs`]);
  assert.deepEqual(r.reruns[0].jobs, ["mac20", "mac22"]); assert.equal(r.reruns[0].later, undefined);
  assert.equal(r.finished, false, "the re-run attempt is still to come");
  assert.equal(r.next.rerun_cancelled, 2);
  const g2 = rig({ frames, runs: { 900: { status: "completed", run_attempt: 1, jobs: [{ conclusion: "failure" }, { conclusion: "cancelled" }] } }, jobRun: { 2: 900, 3: 900 } });
  const r2 = await g2.w({ owner: O, repo: R, ref: SHA, timeout_s: 20, rerun_cancelled: 2 });
  assert.deepEqual(g2.posts, [`POST /repos/${O}/${R}/actions/jobs/2/rerun`]);
  assert.deepEqual(r2.reruns[0].jobs, ["mac20"]); assert.deepEqual(r2.reruns[0].later, ["mac22"]);
});

test("same cancelled frame seen again right after the POST: no second re-run in the same call", async () => {
  const frames = [[cr(2, "macos", "completed", "cancelled")], [cr(2, "macos", "completed", "cancelled")], [cr(6, "macos", "completed", "success")]];
  const g = rig({ frames, runs: { 900: { status: "completed", run_attempt: 1, jobs: [] } }, jobRun: { 2: 900 } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 60, rerun_cancelled: 3 });
  assert.equal(g.posts.length, 1);
  assert.equal(r.state, "success");
});

test("bad rerun_cancelled values are refused; large ones are capped at 3 and reported", async () => {
  const g = rig({ frames: [[cr(1, "a", "completed", "success")]] });
  await assert.rejects(g.w({ owner: O, repo: R, ref: SHA, rerun_cancelled: "lots" }), /rerun_cancelled must be a whole number/);
  await assert.rejects(g.w({ owner: O, repo: R, ref: SHA, rerun_cancelled: true }), /rerun_cancelled must be a whole number/);
  await assert.rejects(g.w({ owner: O, repo: R, ref: SHA, rerun_cancelled: 1.5 }), /rerun_cancelled must be a whole number/);
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 0, rerun_cancelled: 9 });
  assert.deepEqual(r.adjusted.rerun_cancelled, { asked: 9, used: 3 });
});

test("busy run over several polls: one log entry, job looked up once; once the run finishes it is re-run", async () => {
  // looks = check-run reads so far: the run is busy for the first 3 looks, finished from the 4th on
  const runs = { 900: (looks) => ({ status: looks >= 4 ? "completed" : "in_progress", run_attempt: 1, jobs: [] }) };
  const busy = [cr(2, "macos", "completed", "cancelled"), cr(4, "other", "in_progress", null)];
  const frames = [busy, busy, busy, [cr(2, "macos", "completed", "cancelled"), cr(4, "other", "completed", "success")], [cr(8, "macos", "completed", "success"), cr(4, "other", "completed", "success")]];
  const g = rig({ frames, runs, jobRun: { 2: 900 } });
  const r = await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 80, rerun_cancelled: 1 });
  assert.equal(g.reads.filter((u) => /\/actions\/runs\/900$/.test(u)).length >= 4, true, "busy run status re-checked each poll");
  assert.equal(g.reads.filter((u) => /\/actions\/jobs\/2$/.test(u)).length, 1, "job -> run looked up once per call");
  assert.equal(r.reruns.length, 1, "the 'still running' note was replaced by the re-run entry");
  assert.equal(r.reruns[0].rerun, true);
  assert.equal(g.posts.length, 1);
  assert.equal(r.state, "success");
});

test("polling token never writes: every POST goes through writeGh", async () => {
  // rig's gh throws on any non-GET; the success test above passing proves the POST used writeGh.
  const frames = [[cr(2, "macos", "completed", "cancelled")], [cr(7, "macos", "completed", "success")]];
  const g = rig({ frames, runs: { 900: { status: "completed", run_attempt: 1, jobs: [] } }, jobRun: { 2: 900 } });
  await g.w({ owner: O, repo: R, ref: SHA, timeout_s: 30, rerun_cancelled: 1 });
  assert.equal(g.reads.every((u) => u.startsWith("GET ")), true);
  assert.equal(g.posts.length, 1);
});
