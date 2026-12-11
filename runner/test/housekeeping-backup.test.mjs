import test from "node:test";
import assert from "node:assert/strict";
import { backupRuns, pickDeletable, toJsonlParts, runRecord } from "../housekeeping-backup.mjs";

const mkRun = (id, status = "completed") => ({ id, status, conclusion: status === "completed" ? "success" : null,
  name: "ci", created_at: new Date(Date.UTC(2026, 11, 1) + id * 60000).toISOString(), actor: { login: "me" },
  html_url: `https://x/${id}`, extra: "dropped" });

test("pickDeletable keeps the newest keep runs and never picks unfinished ones", () => {
  const runs = [mkRun(5), mkRun(4, "in_progress"), mkRun(3), mkRun(2), mkRun(1), mkRun(3)];
  assert.deepEqual(pickDeletable(runs, 2).map((r) => r.id), [3, 2, 1]);
  assert.deepEqual(pickDeletable(runs, 0).map((r) => r.id), [5, 3, 2, 1]);
  assert.deepEqual(pickDeletable(runs, 10), []);
});

test("runRecord keeps only the listed fields and flattens actor", () => {
  const r = runRecord(mkRun(7));
  assert.equal(r.actor, "me");
  assert.equal(r.extra, undefined);
  assert.equal(runRecord({ id: 1, actor: "x" }).actor, "x");
});

test("toJsonlParts splits by size", () => {
  const recs = Array.from({ length: 10 }, (_, i) => ({ i, pad: "x".repeat(40) }));
  const parts = toJsonlParts(recs, 200);
  assert.ok(parts.length > 1);
  assert.equal(parts.join("").trim().split("\n").length, 10);
  for (const p of parts) assert.ok(Buffer.byteLength(p) <= 200);
});

function fakeTool(runs, { failWrite = false, starting = 0 } = {}) {
  const calls = [];
  let left = starting;
  const callTool = async (name, a) => {
    calls.push({ name, a });
    if (left > 0) { left--; return { error: "RUNNER_STARTING (retryable)" }; }
    if (name === "github_api") {
      const page = Number(/[?&]page=(\d+)/.exec(a.path)[1]);
      return { data: { status: 200, data: { total_count: runs.length, workflow_runs: runs.slice((page - 1) * 100, page * 100) } } };
    }
    if (name === "commit_files") return failWrite ? { error: "no access" } : { data: { written: true } };
    return { error: "unknown" };
  };
  return { calls, callTool };
}

test("backupRuns pages, writes the deletable records, retries a starting runner", async () => {
  const runs = Array.from({ length: 250 }, (_, i) => mkRun(250 - i));
  const f = fakeTool(runs, { starting: 1 });
  const r = await backupRuns({ callTool: f.callTool, owner: "o", repo: "r", keep: 30, backupRepo: "o/backup",
    now: new Date("2026-12-11T07:40:00Z"), sleep: async () => {}, maxBytes: 20000 });
  assert.equal(r.error, undefined);
  assert.equal(r.records, 220);
  assert.ok(r.files >= 2);
  assert.equal(f.calls.filter((c) => c.name === "github_api").length, 4); // 1 retry + 3 pages
  const w = f.calls.filter((c) => c.name === "commit_files");
  assert.equal(w[0].a.owner, "o"); assert.equal(w[0].a.repo, "backup");
  assert.equal(w[0].a.files[0].path, "actions-runs/o/r/2026-12-11T0740Z-p1.jsonl");
  const lines = w.map((c) => c.a.files[0].text).join("").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 220);
  assert.equal(lines[0].id, 220);
  assert.equal(lines[0].actor, "me");
});

test("backupRuns: nothing to delete = nothing written; a failed write is an error", async () => {
  const few = fakeTool([mkRun(1), mkRun(2)]);
  assert.deepEqual(await backupRuns({ callTool: few.callTool, owner: "o", repo: "r", keep: 5, backupRepo: "o/b" }), { records: 0, files: 0, paths: [] });
  assert.ok(!few.calls.some((c) => c.name === "commit_files"));
  const bad = fakeTool(Array.from({ length: 10 }, (_, i) => mkRun(i + 1)), { failWrite: true });
  const r = await backupRuns({ callTool: bad.callTool, owner: "o", repo: "r", keep: 2, backupRepo: "o/b" });
  assert.match(r.error, /writing backup part 1: no access/);
  assert.match((await backupRuns({ callTool: bad.callTool, owner: "o", repo: "r", keep: 2, backupRepo: "nope" })).error, /owner\/repo/);
});

test("backupRuns lists one workflow's runs when workflow is given", async () => {
  const f = fakeTool([mkRun(1)]);
  await backupRuns({ callTool: f.callTool, owner: "o", repo: "r", keep: 0, workflow: "ci.yml", backupRepo: "o/b" });
  assert.match(f.calls[0].a.path, /^\/repos\/o\/r\/actions\/workflows\/ci\.yml\/runs\?per_page=100&page=1$/);
});
