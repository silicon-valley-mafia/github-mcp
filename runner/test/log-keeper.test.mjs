import test from "node:test";
import assert from "node:assert/strict";
import { logKeepConfig, makeLogKeeper, logPath } from "../log-keeper.mjs";

const ENV = { LOG_KEEP_REPO: "me/arts", GITHUB_REPOSITORY: "me/gm", GITHUB_WORKFLOW_REF: "me/gm/.github/workflows/runner.yml@refs/heads/main" };

test("logKeepConfig: off without LOG_KEEP_REPO / outside Actions; workflow file from GITHUB_WORKFLOW_REF; bounds", () => {
  assert.equal(logKeepConfig({}).enabled, false);
  assert.match(logKeepConfig({}).why, /LOG_KEEP_REPO not set/);
  assert.equal(logKeepConfig({ ...ENV, LOG_KEEP_REPO: "off" }).enabled, false);
  assert.match(logKeepConfig({ ...ENV, LOG_KEEP_REPO: "bad repo" }).why, /owner\/repo/);
  assert.match(logKeepConfig({ ...ENV, GITHUB_REPOSITORY: "" }).why, /GITHUB_REPOSITORY/);
  assert.match(logKeepConfig({ ...ENV, GITHUB_WORKFLOW_REF: "" }).why, /workflow file/);
  const c = logKeepConfig({ ...ENV, LOG_KEEP_RECENT: "999", LOG_KEEP_EVERY_MIN: "1" });
  assert.equal(c.enabled, true);
  assert.equal(c.workflow, "runner.yml");
  assert.deepEqual(c.dest, { owner: "me", repo: "arts" });
  assert.equal(c.recent, 30);
  assert.equal(c.every_min, 5);
  assert.equal(logKeepConfig({ ...ENV, LOG_KEEP_WORKFLOW: "other.yml" }).workflow, "other.yml");
});

test("logPath: month folder from the run start", () => {
  assert.equal(logPath("runner-logs", { id: 7, run_started_at: "2026-12-08T06:33:00Z" }, { id: 9 }), "runner-logs/2026-12/run-7-job-9.txt");
});

function fakeGh({ present = [], runs, jobs, logs }) {
  const calls = [];
  const gh = async (method, path, body, opts) => {
    calls.push(`${method} ${path}`);
    if (path === "/repos/me/arts") return { data: { default_branch: "main" } };
    if (path.startsWith("/repos/me/gm/actions/workflows/runner.yml/runs")) return { data: { workflow_runs: runs } };
    let m = /\/actions\/runs\/(\d+)\/jobs/.exec(path);
    if (m) return { data: { jobs: jobs[m[1]] || [] } };
    m = /\/actions\/jobs\/(\d+)\/logs$/.exec(path);
    if (m) { assert.equal(opts && opts.raw, true); if (logs[m[1]] instanceof Error) throw logs[m[1]]; return Buffer.from(logs[m[1]] || ""); }
    m = /^\/repos\/me\/arts\/contents\/(.+)$/.exec(path);
    if (m) {
      const names = present.filter((p) => p.startsWith(m[1] + "/")).map((p) => p.slice(m[1].length + 1));
      if (!names.length) throw new Error("GitHub 404 Not Found");
      return { data: names.map((name) => ({ name })) };
    }
    throw new Error("unexpected " + path);
  };
  return { gh, calls };
}

test("sweep copies finished job logs that are missing, skips present / running / skipped jobs", async () => {
  const runs = [{ id: 2, run_started_at: "2026-12-08T12:05:00Z" }, { id: 1, run_started_at: "2026-11-30T06:00:00Z" }];
  const jobs = {
    2: [{ id: 21, status: "completed", conclusion: "success" }, { id: 22, status: "in_progress" }, { id: 23, status: "completed", conclusion: "skipped" }],
    1: [{ id: 11, status: "completed", conclusion: "cancelled" }],
  };
  const { gh } = fakeGh({ present: ["runner-logs/2026-11/run-1-job-11.txt"], runs, jobs, logs: { 21: "log twenty-one" } });
  const commits = [];
  const k = makeLogKeeper({ gh, config: logKeepConfig(ENV), commit: async (c) => { commits.push(c); } });
  const r = await k.sweep();
  assert.deepEqual(r.copied, [{ path: "runner-logs/2026-12/run-2-job-21.txt", bytes: 14 }]);
  assert.equal(r.present, 1);
  assert.equal(r.skipped_running, 1);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].owner, "me"); assert.equal(commits[0].repo, "arts"); assert.equal(commits[0].branch, "main");
  assert.equal(commits[0].files[0].bytes.toString(), "log twenty-one", "byte-exact");
  assert.equal(k.stats().copied, 1);
  // A second sweep finds it present (the listing now has it) and copies nothing.
  const { gh: gh2 } = fakeGh({ present: ["runner-logs/2026-11/run-1-job-11.txt", "runner-logs/2026-12/run-2-job-21.txt"], runs, jobs, logs: {} });
  const k2 = makeLogKeeper({ gh: gh2, config: logKeepConfig(ENV), commit: async () => assert.fail("nothing to copy") });
  assert.equal((await k2.sweep()).copied.length, 0);
});

test("sweep: max per sweep, empty / failing logs are errors (not fatal), disabled keeper does nothing", async () => {
  const runs = [{ id: 3, created_at: "2026-12-08T00:00:00Z" }];
  const jobs = { 3: [1, 2, 3, 4].map((i) => ({ id: 30 + i, status: "completed", conclusion: "success" })) };
  const { gh } = fakeGh({ runs, jobs, logs: { 31: "", 32: new Error("HTTP 410 Gone"), 33: "a", 34: "b" } });
  const commits = [];
  const k = makeLogKeeper({ gh, config: logKeepConfig({ ...ENV, LOG_KEEP_MAX_PER_SWEEP: "1" }), commit: async (c) => { commits.push(c); } });
  const r = await k.sweep();
  assert.equal(r.copied.length, 1);
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0], /empty log/);
  assert.match(r.errors[1], /410/);
  assert.equal(commits[0].files[0].path, "runner-logs/2026-12/run-3-job-33.txt");
  const off = makeLogKeeper({ gh: async () => assert.fail("no calls when off"), config: logKeepConfig({}), commit: async () => {} });
  assert.match((await off.sweep()).disabled, /not set/);
  assert.equal(off.stats().enabled, false);
});

test("sweep: one at a time; a failing listing is recorded, not thrown", async () => {
  let n = 0;
  const gh = async (m, path) => { if (path === "/repos/me/arts") return { data: { default_branch: "main" } }; n++; await new Promise((r) => setTimeout(r, 10)); throw new Error("HTTP 500"); };
  const k = makeLogKeeper({ gh, config: logKeepConfig(ENV), commit: async () => {} });
  const [a, b] = [k.sweep(), k.sweep()];
  assert.equal(a, b, "the same promise while running");
  const r = await a;
  assert.match(r.error, /500/);
  assert.equal(n, 1);
  assert.equal(k.stats().errors, 1);
});

// 2026-12-11 (#172 rest): per-month INDEX.md built from the branch head of each commit attempt.
import { summaryOf, indexRow, updateIndex, INDEX_NAME } from "../log-keeper.mjs";

test("summaryOf reads the stop summary; empty when the log has none", () => {
  const log = "x\n2026-12-10T23:00:00Z served 5008 requests\n2026-12-10T23:00:00Z tool calls: 812 (14 errors, 3 refused, 40 tools); test calls: 0\n";
  assert.equal(summaryOf(log), "5008 requests; 812 calls, 14 errors, 3 refused");
  assert.equal(summaryOf("nothing here"), "");
});

test("indexRow: links, short commit, UTC times, pipes in values cannot break the table", () => {
  const row = indexRow({ owner: "me", repo: "gm" }, { id: 7, head_sha: "abcdef1234567", run_started_at: "2026-12-10T23:10:50Z" },
    { id: 9, started_at: "2026-12-10T23:10:52Z", completed_at: "2026-12-11T05:00:01Z", conclusion: "success" }, 27140, "a|b");
  assert.equal(row, "| [7](https://github.com/me/gm/actions/runs/7) | 9 | 2026-12-10 23:10:52 | 2026-12-11 05:00:01 | success | abcdef12 | 27140 | a b | [log](run-7-job-9.txt) |");
});

test("updateIndex: header when new, appends once, back-fills older logs, unchanged when complete", () => {
  const a = updateIndex("", "2026-12", "run-2-job-21.txt", "| ROW2 | [log](run-2-job-21.txt) |", ["run-1-job-11.txt", INDEX_NAME, "notes.txt"]);
  assert.match(a, /^# Runner job logs 2026-12\n/);
  assert.match(a, /\| 1 \| 11 \| - .*\(copied before this index\) \| \[log\]\(run-1-job-11\.txt\) \|\n\| ROW2/);
  assert.ok(!a.includes("notes.txt"));
  assert.equal(updateIndex(a, "2026-12", "run-2-job-21.txt", "| ROW2 again | [log](run-2-job-21.txt) |", ["run-1-job-11.txt"]), a, "no duplicate rows");
  const b = updateIndex(a, "2026-12", "run-3-job-31.txt", "| ROW3 | [log](run-3-job-31.txt) |", []);
  assert.ok(b.startsWith(a.trimEnd()));
  assert.ok(b.endsWith("| ROW3 | [log](run-3-job-31.txt) |\n"));
});

test("sweep: commit gets build(head) = log + INDEX.md read at that head (a clash re-reads)", async () => {
  const runs = [{ id: 2, run_started_at: "2026-12-08T12:05:00Z", head_sha: "1234567890" }];
  const jobs = { 2: [{ id: 21, status: "completed", conclusion: "success" }] };
  const idx = { HEAD1: "", HEAD2: "# Runner job logs 2026-12\n\n| run | job |\n|---|---|\n| X | [log](run-9-job-99.txt) |\n" };
  const { gh: base } = fakeGh({ present: ["runner-logs/2026-12/run-1-job-11.txt"], runs, jobs, logs: { 21: "served 10 requests\n" } });
  const reads = [];
  const gh = async (method, path, body, opts) => {
    const m = /\/contents\/runner-logs\/2026-12\/INDEX\.md\?ref=(\w+)$/.exec(path);
    if (m) { reads.push(m[1]); if (!idx[m[1]]) throw new Error("GitHub 404 Not Found"); return { data: { content: Buffer.from(idx[m[1]]).toString("base64") } }; }
    return base(method, path, body, opts);
  };
  let built;
  const k = makeLogKeeper({ gh, config: logKeepConfig(ENV), commit: async (c) => { await c.build("HEAD1"); built = await c.build("HEAD2"); } });
  const r = await k.sweep();
  assert.equal(r.copied.length, 1);
  assert.deepEqual(reads, ["HEAD1", "HEAD2"]);
  assert.equal(built.length, 2);
  assert.equal(built[0].bytes.toString(), "served 10 requests\n");
  assert.equal(built[1].path, "runner-logs/2026-12/INDEX.md");
  const text = built[1].bytes.toString();
  assert.ok(text.includes("| X | [log](run-9-job-99.txt) |"), "keeps the other runner's row");
  assert.ok(text.includes("[log](run-1-job-11.txt)"), "back-fills the older log");
  assert.match(text, /\| \[2\]\(https:\/\/github\.com\/me\/gm\/actions\/runs\/2\) \| 21 \| .* \| success \| 12345678 \| 19 \| 10 requests \| \[log\]\(run-2-job-21\.txt\) \|\n$/);
});
