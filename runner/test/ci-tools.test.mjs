import test from "node:test";
import assert from "node:assert/strict";
import { CI_TOOLS, CI_LIMITS, makeCiTools, normalise, verdict, triageLog, ignoreMatch } from "../ci-tools.mjs";
import { baseEffect } from "../../worker/src/profiles.js";

process.env.ALLOWED_OWNERS = "zq-owner-7731";
const O = "zq-owner-7731", R = "r";
const SHA = "b".repeat(40);
const run = (name, status, conclusion, extra = {}) => ({ id: extra.id || 1, name, status, conclusion, html_url: `https://x/${name}`, app: { slug: extra.app || "github-actions" } });

// Fake clock + GitHub: `frames` = what check-runs returns on each look (last one repeats).
function rig({ frames, statuses = [], sha = SHA, pr = null, jobs = {}, logs = {}, logFail = false, deny = [] }) {
  const forbidden = () => { const e = new Error("GitHub API 403: Resource not accessible by personal access token"); e.status = 403; return e; };
  let t = 0, i = 0;
  const calls = [];
  const gh = async (method, url, body, opts = {}) => {
    calls.push(url);
    if (url.includes("/pulls/")) return { status: 200, data: pr };
    if (/\/commits\/[^/]+$/.test(url) && opts.accept === "application/vnd.github.sha") return { status: 200, data: sha };
    if (url.includes("/check-runs") && deny.includes("runs")) throw forbidden();
    if (url.endsWith("/status?per_page=100") && deny.includes("statuses")) throw forbidden();
    if (url.includes("/check-runs")) { const f = frames[Math.min(i, frames.length - 1)]; i++; return { status: 200, data: { check_runs: f } }; }
    if (url.endsWith("/status?per_page=100")) return { status: 200, data: { statuses } };
    const lm = url.match(/\/actions\/jobs\/(\d+)\/logs$/);
    if (lm) { if (logFail) throw new Error("GitHub API 410: gone"); return Buffer.from(logs[lm[1]] || ""); }
    const jm = url.match(/\/actions\/jobs\/(\d+)$/);
    if (jm) return { status: 200, data: jobs[jm[1]] || { steps: [] } };
    throw new Error("unexpected " + url);
  };
  const naps = [];
  const tools = makeCiTools({ gh, now: () => t, sleep: async (ms) => { naps.push(ms); t += ms; } });
  return { tools: tools.tools, stats: tools.stats, calls, naps, looks: () => i };
}

test("schema: read-only tool, owner+repo required, no extra args", () => {
  const s = CI_TOOLS[0];
  assert.equal(s.name, "wait_for_checks");
  assert.deepEqual(s.inputSchema.required, ["owner", "repo"]);
  assert.equal(s.inputSchema.additionalProperties, false);
  assert.equal(baseEffect("wait_for_checks"), "read");
});

test("verdict: success / failure / failing / pending / no_checks; skipped+neutral pass", () => {
  assert.equal(verdict([]).state, "no_checks");
  assert.equal(verdict(normalise([run("a", "completed", "success"), run("b", "completed", "skipped")])).state, "success");
  assert.equal(verdict(normalise([run("a", "completed", "neutral")])).state, "success");
  assert.equal(verdict(normalise([run("a", "completed", "failure"), run("b", "completed", "success")])).state, "failure");
  assert.equal(verdict(normalise([run("a", "completed", "timed_out"), run("b", "in_progress", null)])).state, "failing");
  assert.equal(verdict(normalise([run("a", "queued", null)])).state, "pending");
  assert.equal(verdict(normalise([run("a", "completed", "cancelled")])).state, "cancelled", "cancelled is not a failure");
  assert.equal(verdict(normalise([run("a", "completed", "cancelled"), run("b", "completed", "failure")])).state, "failure", "a real failure still wins");
  assert.equal(verdict(normalise([run("a", "completed", "cancelled"), run("b", "queued", null)])).state, "pending", "cancelled does not end the wait early");
  const v = verdict(normalise([run("a", "completed", "success"), run("b", "completed", "skipped"), run("c", "in_progress", null), run("d", "completed", "failure")]));
  assert.deepEqual(v.counts, { total: 4, success: 1, failure: 1, cancelled: 0, pending: 1, skipped: 1 });
  assert.deepEqual(verdict(normalise([run("n", "completed", "neutral")])).counts, { total: 1, success: 0, failure: 0, cancelled: 0, pending: 0, skipped: 1 });
});

test("triageLog strips ANSI colour codes from every kept line", () => {
  const t = triageLog("2026-12-03T07:00:01.0000000Z \u001b[32mok 1 - fine\u001b[0m\n\u001b[31mError: boom\u001b[0m", 5);
  assert.deepEqual(t.tail, ["ok 1 - fine", "Error: boom"]);
  assert.deepEqual(t.error_lines, ["Error: boom"]);
});

test("commit statuses count too: pending waits, error = failure", () => {
  assert.equal(verdict(normalise([], [{ context: "ci/x", state: "pending" }])).state, "pending");
  assert.equal(verdict(normalise([], [{ context: "ci/x", state: "error" }])).state, "failure");
  assert.equal(verdict(normalise([run("a", "completed", "success")], [{ context: "ci/x", state: "success" }])).state, "success");
});

test("waits on the server until checks finish, then stops polling", async () => {
  const r = rig({ frames: [[run("t", "queued", null)], [run("t", "in_progress", null)], [run("t", "completed", "success")]] });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, ref: "main", poll_s: 5 });
  assert.equal(res.state, "success");
  assert.equal(res.finished, true);
  assert.equal(res.sha, SHA);
  assert.equal(res.polls, 3);
  assert.deepEqual(r.naps, [5000, 5000]);
  assert.equal(res.waited_s, 10);
  assert.equal(res.next, undefined);
  assert.equal(res.checks[0].name, "t");
  assert.equal(res.checks[0].started_at, undefined); // lean
});

test("timeout: returns pending with `next` pinned to the SHA; never naps past the deadline", async () => {
  const r = rig({ frames: [[run("t", "in_progress", null)]] });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, ref: "main", timeout_s: 12, poll_s: 5, names: ["T"] });
  assert.equal(res.state, "pending");
  assert.equal(res.finished, false);
  assert.deepEqual(r.naps, [5000, 5000, 2000]);
  assert.equal(res.waited_s, 12);
  assert.deepEqual(res.next, { owner: O, repo: R, ref: SHA, timeout_s: 12, poll_s: 5, names: ["T"] });
  assert.match(res.note, /still running/);
});

test("timeout_s 0 = one look, no wait; limits clamp (90 s max, 5 s min poll)", async () => {
  const r = rig({ frames: [[run("t", "in_progress", null)]] });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, timeout_s: 0 });
  assert.equal(res.polls, 1);
  assert.deepEqual(r.naps, []);
  const r2 = rig({ frames: [[run("t", "in_progress", null)]] });
  const res2 = await r2.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, timeout_s: 9999, poll_s: 1 });
  assert.equal(res2.waited_s, CI_LIMITS.timeoutMax);
  assert.ok(r2.naps.every((n) => n <= 5000) && r2.naps[0] === 5000);
  // a full SHA is not resolved again
  assert.ok(!r.calls.some((u) => /\/commits\/[^/]+$/.test(u)));
  // #173: the cap is reported and `next` carries the used values, never the asked ones
  assert.deepEqual(res2.adjusted, { timeout_s: { asked: 9999, used: CI_LIMITS.timeoutMax }, poll_s: { asked: 1, used: CI_LIMITS.pollMin } });
  assert.match(res2.adjusted_note, /capped/);
  assert.equal(res2.next.timeout_s, CI_LIMITS.timeoutMax);
  assert.equal(res2.next.poll_s, CI_LIMITS.pollMin);
  assert.equal(res.adjusted, undefined, "in-range values: no adjusted field");
  assert.equal(res.next.timeout_s, 0);
});

test("fail_fast (default) returns at the first failure; fail_fast false keeps waiting", async () => {
  const frames = [[run("a", "completed", "failure", { id: 7 }), run("b", "in_progress", null, { id: 8 })], [run("a", "completed", "failure", { id: 7 }), run("b", "completed", "success", { id: 8 })]];
  const r = rig({ frames, jobs: { 7: { steps: [{ name: "Set up", conclusion: "success" }, { name: "Run tests", conclusion: "failure" }] } }, logs: { 7: "x" } });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, fail_fast: true });
  assert.equal(res.state, "failing");
  assert.equal(res.polls, 1);
  assert.equal(res.next.fail_fast, false);
  assert.match(res.note, /fail_fast: false/);
  const r2 = rig({ frames, logs: { 7: "x" } });
  const res2 = await r2.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, fail_fast: false });
  assert.equal(res2.state, "failure");
  assert.equal(res2.finished, true);
  assert.equal(res2.polls, 2);
  assert.equal(res.failed[0].failed_step, "Run tests");
});

test("failed Actions job: failed step, error lines and log tail (ANSI + timestamps stripped); others skipped", async () => {
  const log = [
    "2026-12-03T07:00:00.0000000Z ##[group]Run npm test",
    "2026-12-03T07:00:01.0000000Z \u001b[32mok 1 - fine\u001b[0m",
    "2026-12-03T07:00:02.0000000Z not ok 2 - adds numbers",
    "2026-12-03T07:00:02.1000000Z   AssertionError: 3 !== 4",
    "2026-12-03T07:00:03.0000000Z ##[endgroup]",
    "2026-12-03T07:00:04.0000000Z ##[error]Process completed with exit code 1.",
  ].join("\n");
  const frames = [[run("test", "completed", "failure", { id: 42 }), run("ext", "completed", "failure", { id: 43, app: "other-ci" })]];
  const r = rig({ frames, jobs: { 42: { steps: [{ name: "Run tests", conclusion: "failure" }] } }, logs: { 42: log } });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, log_lines: 3 });
  assert.equal(res.state, "failure");
  assert.equal(res.failed.length, 1); // only GitHub Actions jobs have logs here
  const f = res.failed[0];
  assert.equal(f.job_id, 42);
  assert.equal(f.failed_step, "Run tests");
  assert.deepEqual(f.error_lines, ["not ok 2 - adds numbers", "  AssertionError: 3 !== 4", "Process completed with exit code 1."]);
  assert.deepEqual(f.tail, ["not ok 2 - adds numbers", "  AssertionError: 3 !== 4", "##[error]Process completed with exit code 1."]);
  assert.ok(!JSON.stringify(f).includes("\u001b"));
  assert.equal(f.log_lines_total, 4);
});

test("log_lines 0 = no log download; max_failed_jobs caps; an expired log is reported, not thrown", async () => {
  const frames = [[1, 2, 3, 4].map((id) => run("j" + id, "completed", "failure", { id }))];
  const r = rig({ frames });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, log_lines: 0, max_failed_jobs: 2 });
  assert.equal(res.failed.length, 2);
  assert.ok(!r.calls.some((u) => u.endsWith("/logs")));
  const r2 = rig({ frames, logFail: true });
  const res2 = await r2.tools.wait_for_checks({ owner: O, repo: R, ref: SHA });
  assert.equal(res2.failed.length, 3);
  assert.match(res2.failed[0].log_error, /410/);
});

test("pull_number: head SHA of the PR is checked; ref + pull_number refused", async () => {
  const pr = { head: { sha: "c".repeat(40), ref: "feat/x" }, state: "open", merged_at: null };
  const r = rig({ frames: [[run("t", "completed", "success")]], pr });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, pull_number: 5 });
  assert.equal(res.sha, "c".repeat(40));
  assert.equal(res.pull_number, 5);
  assert.equal(res.head_ref, "feat/x");
  assert.equal(res.pr_state, "open");
  assert.ok(r.calls.some((u) => u.includes(`/commits/${"c".repeat(40)}/check-runs`)));
  await assert.rejects(r.tools.wait_for_checks({ owner: O, repo: R, pull_number: 5, ref: "main" }), /not both/);
  await assert.rejects(r.tools.wait_for_checks({ owner: O, repo: R, pull_number: 0 }), /positive integer/);
  await assert.rejects(r.tools.wait_for_checks({ owner: O, repo: R }), /required/);
});

test("no checks yet -> no_checks with next; names filter; owner check; bad ref", async () => {
  const r = rig({ frames: [[]] });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, timeout_s: 0 });
  assert.equal(res.state, "no_checks");
  assert.ok(res.next);
  assert.match(res.note, /No checks/);
  const r2 = rig({ frames: [[run("lint", "completed", "failure"), run("Unit tests", "completed", "success")]] });
  const res2 = await r2.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, names: ["unit"] });
  assert.equal(res2.state, "success");
  assert.equal(res2.counts.total, 1);
  await assert.rejects(r2.tools.wait_for_checks({ owner: "someone-else", repo: R, ref: SHA }), /not allowed/);
  await assert.rejects(r2.tools.wait_for_checks({ owner: O, repo: R, ref: "a..b" }), /bad ref/);
  await assert.rejects(r2.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, names: [""] }), /names/);
  const r3 = rig({ frames: [[]], sha: "not-a-sha" });
  await assert.rejects(r3.tools.wait_for_checks({ owner: O, repo: R, ref: "nope" }), /could not resolve/);
});

// Found live 2026-12-03 (e2e-tools on the private sandbox): a fine-grained PAT without "Checks: read" gets 403 for
// check runs of a PRIVATE repo (public repos need no permission).
test("token without Checks: read -> statuses only + warning; without both -> clear error; other errors still throw", async () => {
  const r = rig({ frames: [[]], statuses: [{ context: "ci/x", state: "success" }], deny: ["runs"] });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, ref: SHA });
  assert.equal(res.state, "success");
  assert.equal(res.counts.total, 1);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /Checks: read/);
  const r2 = rig({ frames: [[run("t", "completed", "success")]], deny: ["statuses"] });
  const res2 = await r2.tools.wait_for_checks({ owner: O, repo: R, ref: SHA });
  assert.equal(res2.state, "success");
  assert.match(res2.warnings[0], /Commit statuses: read/);
  const ok = await rig({ frames: [[run("t", "completed", "success")]] }).tools.wait_for_checks({ owner: O, repo: R, ref: SHA });
  assert.equal(ok.warnings, undefined);
  const r3 = rig({ frames: [[]], deny: ["runs", "statuses"] });
  await assert.rejects(r3.tools.wait_for_checks({ owner: O, repo: R, ref: SHA }), /neither the check runs nor the commit statuses/);
  for (const where of ["/check-runs", "/status?"]) {
    const gh = async (m, url) => {
      if (url.includes(where)) { const e = new Error("GitHub API 500: boom"); e.status = 500; throw e; }
      return { data: url.includes("/check-runs") ? { check_runs: [] } : { statuses: [] } };
    };
    await assert.rejects(makeCiTools({ gh, now: () => 0, sleep: async () => {} }).tools.wait_for_checks({ owner: O, repo: R, ref: SHA, timeout_s: 0 }), /500/, where);
  }
});

test("triageLog: a results-table row with FAIL / ERROR in a cell is an error line; PASS / LIMITED rows are not", () => {
  const t = triageLog("| get_me | PASS | 294 | ok |\n| wait_for_checks | FAIL | 565 | 403 |\n| x | LIMITED | 1 | Resource not accessible |\n##[error]Process completed with exit code 1.", 0);
  assert.deepEqual(t.error_lines, ["| wait_for_checks | FAIL | 565 | 403 |", "Process completed with exit code 1."]);
});

// Found live 2026-12-03: on github-mcp main the long-running MCP `runner` job keeps every commit "pending".
test("ignore: exact names skipped (case-insensitive), kept in next; not a contains match; validated", async () => {
  const frames = [[run("runner", "in_progress", null), run("Test", "completed", "success"), run("local (ubuntu-latest, 22)", "completed", "success")]];
  const r = rig({ frames });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, ignore: ["Runner"] });
  assert.equal(res.state, "success");
  assert.equal(res.counts.total, 2);
  const r2 = rig({ frames });
  const res2 = await r2.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, ignore: ["test"], timeout_s: 0 });
  assert.equal(res2.counts.total, 2); // "test" drops only "Test", not "...ubuntu-latest..."
  assert.equal(res2.state, "pending");
  assert.deepEqual(res2.next.ignore, ["test"]);
  await assert.rejects(r2.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, ignore: "runner" }), /ignore must be/);
  await assert.rejects(r2.tools.wait_for_checks({ owner: O, repo: R, ref: SHA, ignore: [""] }), /ignore must be/);
});

test("filters that leave out every check: filter_note instead of 'the repository has no CI' (bug hunt 2026-12-10)", async () => {
  const frames = [[run("runner", "in_progress", null), run("Test", "completed", "success"), run("local (ubuntu-latest, 22)", "completed", "success")]];
  const all = await rig({ frames }).tools.wait_for_checks({ owner: O, repo: R, ref: SHA, ignore: ["*"], timeout_s: 0 });
  assert.equal(all.state, "no_checks");
  assert.equal(all.filtered_out, 3);
  assert.match(all.filter_note, /^all 3 check\(s\) reported so far were left out by ignore \(the repository does have CI\)/);
  assert.match(all.note, /^Only checks your filters leave out/);
  assert.ok(all.next, "still offers next: more checks may start");
  const nm = await rig({ frames }).tools.wait_for_checks({ owner: O, repo: R, ref: SHA, names: ["deploy"], timeout_s: 0 });
  assert.match(nm.filter_note, /^3 check\(s\) are reported for this commit but none matches names \(yet\)/);
  const ok = await rig({ frames }).tools.wait_for_checks({ owner: O, repo: R, ref: SHA, ignore: ["runner"] });
  assert.deepEqual([ok.state, ok.filtered_out, ok.filter_note], ["success", 1, undefined]);
});

test("ignore wildcard: *macos* skips every macOS leg; plain word stays exact; regex characters are literal", async () => {
  const frames = [[run("local (macos-latest, 20)", "queued", null), run("local (macos-latest, 22)", "in_progress", null),
    run("local (ubuntu-latest, 22)", "completed", "success"), run("test", "completed", "success")]];
  const res = await rig({ frames }).tools.wait_for_checks({ owner: O, repo: R, ref: SHA, ignore: ["*macos*"] });
  assert.equal(res.state, "success"); assert.equal(res.counts.total, 2);
  const plain = await rig({ frames }).tools.wait_for_checks({ owner: O, repo: R, ref: SHA, ignore: ["macos"], timeout_s: 0 });
  assert.equal(plain.counts.total, 4, "no * = exact name only");
  assert.equal(ignoreMatch(["local (macos-latest, *)"], "local (macos-latest, 20)"), true);
  assert.equal(ignoreMatch(["local (macos-latest, *)"], "local xmacos-latest, 20)"), false, "( is literal");
  assert.equal(ignoreMatch(["*"], "anything"), true);
});

test("pages check runs (up to 300) and reports stats", async () => {
  let n = 0;
  const gh = async (m, url) => {
    if (url.includes("/check-runs")) { n++; const page = Number(url.match(/page=(\d+)/)[1]); return { data: { check_runs: Array.from({ length: page < 3 ? 100 : 100 }, (_, i) => run(`c${page}-${i}`, "completed", "success")) } }; }
    return { data: { statuses: [] } };
  };
  const t = makeCiTools({ gh, now: () => 0, sleep: async () => {} });
  const res = await t.tools.wait_for_checks({ owner: O, repo: R, ref: SHA });
  assert.equal(n, 3);
  assert.equal(res.counts.total, 300);
  assert.equal(t.stats().calls, 1);
});

test("triageLog keeps the LAST 20 error lines and cuts long lines", () => {
  const t = triageLog(Array.from({ length: 30 }, (_, i) => `Error: n${i} ` + "x".repeat(400)).join("\n"), 2);
  assert.equal(t.error_lines.length, 20);
  assert.ok(t.error_lines[0].startsWith("Error: n10 "));
  assert.ok(t.error_lines[0].length < 320 && t.error_lines[0].endsWith(" ..."));
  assert.equal(t.tail.length, 2);
});

// Shape of a real node:test job log (github-mcp PR #88's red run): passing tests whose NAMES contain "fail" must not
// count, the failure summary repeats the ✖ line, and the log goes on with "Post job cleanup." after the error.
test("triageLog on a real-shaped log: only failure lines, deduplicated; tail ends where the job stopped", () => {
  const log = [
    "##[group]Run node --test",
    "# Subtest: failed flush keeps events",
    "ok 10 - failed flush keeps events",
    "✔ failed flush keeps events, hides the repo name in the error, and retries (0.4ms)",
    "✔ a non-retryable delete error is not retried (51ms)",
    "✔ rejects bad input with TypeError: x is not a string (1ms)",
    "ok 11 - npm ERR! lines are parsed",
    "✖ HTTP mode end to end: health, keys (310ms)",
    "  AssertionError [ERR_ASSERTION]: The input was expected to not match the regular expression /me/",
    "# fail 0",
    "ℹ fail 1",
    "✖ failing tests:",
    "✖ HTTP mode end to end: health, keys (310ms)",
    "  error: 'The input was expected to not match'",
    "##[endgroup]",
    "##[error]Process completed with exit code 1.",
    "Post job cleanup.",
    "[command]/usr/bin/git version",
    "##[error]a later post-step error",
  ].join("\n");
  const t = triageLog(log, 3);
  assert.deepEqual(t.error_lines, [
    "✖ HTTP mode end to end: health, keys (310ms)",
    "  AssertionError [ERR_ASSERTION]: The input was expected to not match the regular expression /me/",
    "✖ failing tests:",
    "  error: 'The input was expected to not match'",
    "Process completed with exit code 1.",
  ]);
  assert.deepEqual(t.tail, ["✖ HTTP mode end to end: health, keys (310ms)", "  error: 'The input was expected to not match'", "##[error]Process completed with exit code 1."]);
  // no ##[error]: the tail stops before "Post job cleanup."
  const t2 = triageLog("step output\nTypeError: x is undefined\nPost job cleanup.\ngit version 2.56.1", 5);
  assert.deepEqual(t2.tail, ["step output", "TypeError: x is undefined"]);
  assert.deepEqual(t2.error_lines, ["TypeError: x is undefined"]);
  // other runners' failure words
  const t3 = triageLog("npm ERR! code ELIFECYCLE\nsrc/a.ts(1,1): error TS2304: Cannot find name 'x'.\nFAIL src/a.test.js\nTraceback (most recent call last):\npanic: boom\n", 0);
  assert.equal(t3.error_lines.length, 5);
  assert.deepEqual(t3.tail, []);
});

// ---- 2026-12-08: Go failures + search_job_log ----
import { searchLog, FAILURE_RE, pickJob } from "../ci-tools.mjs";

// Shaped like TDrive PR #2 run 48062138466 job 147462679743: passing tests log expected "... failed: Error: x" lines,
// the one real failure is a Go "--- FAIL" with its _test.go assertion line, followed by the package FAIL lines.
const goLog = [
  "2026-12-08T12:44:40.0000000Z ##[group]Run go test ./...",
  ...Array.from({ length: 25 }, (_, i) => `2026-12-08T12:44:41.0000000Z OpenMedia failed: Error: expected case ${i}`),
  "2026-12-08T12:44:45.0000000Z --- FAIL: TestMemoryLimitAppliedAtStartup (0.01s)",
  "2026-12-08T12:44:45.0000000Z     startup_test.go:88: limit = 0, want 805306368",
  ...Array.from({ length: 5 }, (_, i) => `2026-12-08T12:44:46.0000000Z time=x level=DEBUG msg="noise ${i}"`),
  "2026-12-08T12:44:47.0000000Z FAIL",
  "2026-12-08T12:44:47.0000000Z FAIL\tTDrive/internal/app\t7.194s",
  "2026-12-08T12:44:47.0000000Z ok  \tTDrive/cmd/tdrive\t0.008s",
  "2026-12-08T12:44:59.0000000Z ##[error]Process completed with exit code 1.",
].join("\n");

test("triageLog: a Go --- FAIL and its _test.go line survive 25 noisy Error: lines AFTER them (strong lines kept first)", () => {
  // later tests of the same package keep logging expected errors after the failure (as in the real job)
  const lines = goLog.split("\n");
  const at = lines.findIndex((l) => l.includes("startup_test.go:88"));
  const noisyAfter = [...lines.slice(0, at + 1), ...Array.from({ length: 25 }, (_, i) => `2026-12-08T12:44:46.0000000Z SyncChannel: Error: later case ${i}`), ...lines.slice(at + 1)].join("\n");
  const t = triageLog(noisyAfter, 0);
  assert.ok(t.error_lines.includes("--- FAIL: TestMemoryLimitAppliedAtStartup (0.01s)"), JSON.stringify(t.error_lines));
  assert.ok(t.error_lines.includes("    startup_test.go:88: limit = 0, want 805306368"));
  assert.ok(t.error_lines.includes("FAIL\tTDrive/internal/app\t7.194s"));
  assert.equal(t.error_lines.length, CI_LIMITS.errorLinesMax);
  // log order kept: the FAIL line comes after every kept OpenMedia line
  const iFail = t.error_lines.indexOf("--- FAIL: TestMemoryLimitAppliedAtStartup (0.01s)");
  assert.ok(t.error_lines.slice(0, iFail).every((l) => l.startsWith("OpenMedia")) && iFail === 0, String(iFail));
  assert.equal(t.error_lines[t.error_lines.length - 1], "Process completed with exit code 1.");
});

test("triageLog: Go compile errors (file.go:L:C:) count as error lines", () => {
  const t = triageLog("# TDrive/internal/app\ninternal/app/run.go:72:5: undefined: memorylimit.Apply\n##[error]Process completed with exit code 1.", 0);
  assert.deepEqual(t.error_lines, ["internal/app/run.go:72:5: undefined: memorylimit.Apply", "Process completed with exit code 1."]);
});

test("searchLog: default failure markers, line numbers, '>' on matches, merged context blocks", async () => {
  const r = await searchLog(goLog, { context: 1, max_matches: 3, offset: 27 });
  assert.equal(r.searched_from, 27);
  assert.equal(r.pattern, "(failure markers)");
  assert.equal(r.matches, 3);
  assert.deepEqual(r.blocks[0], {
    from: 26, to: 29,
    lines: ["26: OpenMedia failed: Error: expected case 24", "27> --- FAIL: TestMemoryLimitAppliedAtStartup (0.01s)",
      "28>     startup_test.go:88: limit = 0, want 805306368", "29: time=x level=DEBUG msg=\"noise 0\""],
  });
  assert.deepEqual(r.blocks[1].lines, ["33: time=x level=DEBUG msg=\"noise 4\"", "34> FAIL", "35: FAIL\tTDrive/internal/app\t7.194s"]);
  assert.equal(r.next_offset, 35); // the 4th match, not shown
  const r2 = await searchLog(goLog, { context: 0, offset: r.next_offset });
  assert.ok(r2.blocks.some((b) => b.lines.some((l) => /> FAIL\tTDrive\/internal\/app/.test(l))));
  assert.equal(r2.next_offset, null);
});

test("searchLog: own pattern (+ ignore_case), paging, bad / oversized pattern refused", async () => {
  const r = await searchLog(goLog, { pattern: "openmedia", ignore_case: true, context: 0, max_matches: 10 });
  assert.equal(r.matches, 10);
  assert.equal(r.next_offset, 12); // line 12 is the 11th OpenMedia line (line 1 is the group marker)
  const r2 = await searchLog(goLog, { pattern: "openmedia", ignore_case: true, context: 0, max_matches: 200, offset: r.next_offset });
  assert.equal(r2.matches, 15);
  assert.equal(r2.next_offset, null);
  assert.equal((await searchLog(goLog, { pattern: "nothing-like-this" })).matches, 0);
  await assert.rejects(() => searchLog(goLog, { pattern: "(" }), /bad pattern/);
  await assert.rejects(() => searchLog(goLog, { pattern: "x".repeat(301) }), /1-300 characters/);
  await assert.rejects(() => searchLog(goLog, { pattern: "" }), /1-300/);
});

test("searchLog: the reply stops at 600 shown lines and next_offset resumes at the first match not shown", async () => {
  const big = Array.from({ length: 5000 }, (_, i) => (i % 10 === 0 ? `Error: e${i}` : `line ${i}`)).join("\n");
  const r = await searchLog(big, { context: 10, max_matches: 200 });
  const shown = r.blocks.reduce((n, b) => n + b.lines.length, 0);
  assert.ok(shown <= CI_LIMITS.replyLinesMax, String(shown));
  assert.ok(r.next_offset && r.next_offset > 1);
  const again = await searchLog(big, { context: 10, max_matches: 200, offset: r.next_offset });
  assert.ok(again.blocks[0].lines.some((l) => l.startsWith(`${r.next_offset}>`)), "the first match not shown comes first next time");
});

test("search_job_log tool: reads the raw job log once, checks owner and job_id, counts searches", async () => {
  const calls = [];
  const gh = async (m, url, body, opts) => { calls.push({ m, url, opts }); return Buffer.from(goLog); };
  const t = makeCiTools({ gh, now: () => 0, sleep: async () => {} });
  const res = await t.tools.search_job_log({ owner: O, repo: R, job_id: 147462679743, pattern: "--- FAIL", context: 0 });
  assert.equal(res.job_id, 147462679743);
  assert.equal(res.matches, 1);
  assert.deepEqual(calls, [{ m: "GET", url: `/repos/${O}/${R}/actions/jobs/147462679743/logs`, opts: { raw: true } }]);
  assert.equal(t.stats().searches, 1);
  await assert.rejects(t.tools.search_job_log({ owner: O, repo: R, job_id: 0 }), /job_id/);
  await assert.rejects(t.tools.search_job_log({ owner: "someone-else", repo: R, job_id: 1 }), /not allowed/);
  assert.equal(CI_TOOLS[1].name, "search_job_log");
  assert.equal(baseEffect("search_job_log"), "read");
  assert.ok(FAILURE_RE.test("--- FAIL: TestX (0.00s)"));
});

test("cancelled job (e.g. no macOS runner): state cancelled, listed apart, its log is never read", async () => {
  const frames = [[run("mac", "completed", "cancelled", { id: 9 }), run("linux", "completed", "success", { id: 10 })]];
  const r = rig({ frames, logFail: true });
  const res = await r.tools.wait_for_checks({ owner: O, repo: R, ref: SHA });
  assert.equal(res.state, "cancelled");
  assert.equal(res.finished, true);
  assert.equal(res.next, undefined);
  assert.equal(res.counts.cancelled, 1);
  assert.equal(res.counts.failure, 0);
  assert.equal(res.failed, undefined);
  assert.deepEqual(res.cancelled.map((c) => c.name), ["mac"]);
  assert.match(res.cancelled_note, /not a test failure/);
  assert.ok(!r.calls.some((u) => /\/actions\/jobs\//.test(u)), "no job or log fetch for a cancelled check");
  // with a real failure as well: the failure gets its log, the cancelled one does not
  const r2 = rig({ frames: [[run("mac", "completed", "cancelled", { id: 9 }), run("t", "completed", "failure", { id: 7 })]], logs: { 7: "Error: boom" } });
  const res2 = await r2.tools.wait_for_checks({ owner: O, repo: R, ref: SHA });
  assert.equal(res2.state, "failure");
  assert.deepEqual(res2.failed.map((f) => f.name), ["t"]);
  assert.deepEqual(res2.cancelled.map((c) => c.name), ["mac"]);
  assert.ok(!r2.calls.some((u) => u.endsWith("/jobs/9/logs")));
});

test("search_job_log: a 404 log says why - job still running, finished without a log, or unknown job (no raw XML)", async () => {
  const xml = () => { const e = new Error('GitHub API 404: <?xml version="1.0"?><Error><Code>BlobNotFound</Code></Error>'); e.status = 404; return e; };
  const mk = (job) => makeCiTools({ now: () => 0, sleep: async () => {}, gh: async (m, url) => {
    if (url.endsWith("/logs")) throw xml();
    if (job === null) throw xml();
    return { status: 200, data: job };
  } });
  const a = { owner: O, repo: R, job_id: 148426973212 };
  await assert.rejects(mk({ status: "in_progress" }).tools.search_job_log(a), (e) => /still in_progress/.test(e.message) && !/BlobNotFound/.test(e.message));
  await assert.rejects(mk({ status: "completed", conclusion: "success", runner_id: 7, runner_name: "GitHub Actions 7" }).tools.search_job_log(a), /finished \(success\) but GitHub has no log/);
  await assert.rejects(mk(null).tools.search_job_log(a), /job 148426973212 not found/);
  // other errors pass through unchanged
  const t = makeCiTools({ now: () => 0, sleep: async () => {}, gh: async () => { const e = new Error("GitHub API 403: nope"); e.status = 403; throw e; } });
  await assert.rejects(t.tools.search_job_log(a), /403: nope/);
});

test("search_job_log: a job that never got a runner says so and quotes GitHub's failure annotations", async () => {
  // Shaped like github-mcp job 149637556293 (2026-12-11): e2e run from a feature branch, refused by the environment.
  const nf = () => { const e = new Error("GitHub API 404: Not Found"); e.status = 404; return e; };
  const ann = [
    { annotation_level: "failure", message: 'Branch "e2e-x" is not allowed to deploy to custom-github-mcp due to environment protection rules.' },
    { annotation_level: "failure", message: "The deployment was rejected or didn't satisfy other protection rules." },
    { annotation_level: "notice", message: "not shown" },
  ];
  const urls = [];
  const mk = (job, annotations) => makeCiTools({ now: () => 0, sleep: async () => {}, gh: async (m, url) => {
    urls.push(url);
    if (url.endsWith("/logs")) throw nf();
    if (url.endsWith("/annotations")) { if (annotations === null) throw nf(); return { status: 200, data: annotations }; }
    return { status: 200, data: job };
  } });
  const a = { owner: O, repo: R, job_id: 149637556293 };
  const never = { status: "completed", conclusion: "failure", runner_id: 0, runner_name: "" };
  await assert.rejects(mk(never, ann).tools.search_job_log(a), (e) =>
    /finished \(failure\) without ever running/.test(e.message) && /environment protection rules/.test(e.message)
    && /rejected or didn't satisfy/.test(e.message) && !/not shown/.test(e.message) && !/retention/.test(e.message));
  assert.ok(urls.includes(`/repos/${O}/${R}/check-runs/149637556293/annotations`));
  // no annotations readable: still "never ran", with the typical causes
  await assert.rejects(mk(never, null).tools.search_job_log(a), /without ever running.*Typical causes: environment protection rules/);
  // a job that did run keeps the retention message, plus any annotation
  await assert.rejects(mk({ status: "completed", conclusion: "failure", runner_id: 5, runner_name: "r5" }, [ann[1]]).tools.search_job_log(a),
    (e) => /but GitHub has no log for it: logs expire/.test(e.message) && /GitHub says: "The deployment was rejected/.test(e.message));
});

test("audit 2026-12-15: search_job_log run_id picks the only job / the only failed job, else lists the jobs", async () => {
  assert.equal(pickJob(5, [{ id: 7, name: "runner", status: "completed", conclusion: "success" }]), 7);
  assert.equal(pickJob(5, [{ id: 7, name: "a", conclusion: "success" }, { id: 8, name: "b", conclusion: "failure" }]), 8);
  assert.throws(() => pickJob(5, []), /no jobs/);
  assert.throws(() => pickJob(5, [{ id: 7, name: "a", conclusion: "failure" }, { id: 8, name: "b", conclusion: "failure" }]), /2 jobs \(2 failed\): give job_id - a = 7 \(failure\); b = 8 \(failure\)/);
  const calls = [];
  const gh = async (m, url) => {
    calls.push(url);
    if (/\/runs\/99\/jobs/.test(url)) return { data: { jobs: [{ id: 147462679743, name: "runner", status: "completed", conclusion: "failure" }] } };
    return Buffer.from(goLog);
  };
  const t = makeCiTools({ gh, now: () => 0, sleep: async () => {} });
  const res = await t.tools.search_job_log({ owner: O, repo: R, run_id: 99, pattern: "--- FAIL", context: 0 });
  assert.equal(res.job_id, 147462679743);
  assert.equal(res.matches, 1);
  assert.deepEqual(calls, [`/repos/${O}/${R}/actions/runs/99/jobs?per_page=100&filter=latest`, `/repos/${O}/${R}/actions/jobs/147462679743/logs`]);
  await assert.rejects(t.tools.search_job_log({ owner: O, repo: R }), /job_id must be a positive integer .*or give run_id/);
  await assert.rejects(t.tools.search_job_log({ owner: O, repo: R, run_id: -1 }), /run_id must be a positive integer/);
  assert.deepEqual(CI_TOOLS[1].inputSchema.required, ["owner", "repo"]);
});
