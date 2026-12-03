import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeAuditLog } from "../audit.mjs";
import { auditSink, makeFileAppend } from "../audit-sink.mjs";

// #82 step 1: the real audit log, written to local files instead of a GitHub repo.
const ev = (tool, at) => ({ at, conn: "abcd", tool, decision: "allow", repo: "o/r" });

test("file sink: events land as JSON lines in <dir>/<AUDIT_LOG_DIR>/<month>/<day>.jsonl, appended across flushes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "audit-e2e-"));
  try {
    const sink = auditSink({ AUDIT_SINK: "file", AUDIT_FILE_DIR: root });
    assert.equal(sink.mode, "file");
    const a = makeAuditLog({ local: true, appendText: makeFileAppend(sink.dir), dir: "github-mcp-audit", branch: "" });
    assert.equal(a.enabled, true);
    assert.equal(a.stats().sink, "file");
    a.add([ev("get_me", "2026-12-03T02:00:00.000Z"), ev("list_files", "2026-12-04T00:00:01.000Z")]);
    assert.deepEqual(await a.flush(), { written: 2 });
    a.add([ev("read_blob", "2026-12-03T02:00:05.000Z")]);
    await a.flush();
    const d3 = fs.readFileSync(path.join(root, "github-mcp-audit", "2026-12", "2026-12-03.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).tool);
    const d4 = fs.readFileSync(path.join(root, "github-mcp-audit", "2026-12", "2026-12-04.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).tool);
    assert.deepEqual(d3, ["get_me", "read_blob"]);
    assert.deepEqual(d4, ["list_files"]);
    assert.equal(a.stats().written, 3);
    assert.equal(a.stats().failures, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("file sink: a write failure keeps the events for the next flush and reports it (no repo-name redaction needed)", async () => {
  let fail = true;
  const writes = [];
  const append = async (x) => { if (fail) throw new Error("disk full"); writes.push(x); };
  const a = makeAuditLog({ local: true, appendText: append, dir: "d", branch: "" });
  a.add([ev("get_me", "2026-12-03T02:00:00.000Z")]);
  await a.flush();
  assert.equal(a.stats().failures, 1);
  assert.equal(a.stats().last_error, "disk full");
  assert.equal(a.size(), 1, "kept");
  fail = false;
  await a.flush();
  assert.equal(writes.length, 1);
  assert.equal(a.size(), 0);
});

test("off sink / no repo: the log is disabled and add() keeps nothing", () => {
  const a = makeAuditLog({ repoSpec: "", appendText: async () => { throw new Error("must not write"); } });
  assert.equal(a.enabled, false);
  assert.equal(a.add([ev("get_me", "2026-12-03T02:00:00.000Z")]), 0);
  assert.equal(a.stats().sink, "off");
});

test("repo sink still works exactly as before (stats say repo)", async () => {
  const calls = [];
  const a = makeAuditLog({ repoSpec: "me/logs", appendText: async (x) => { calls.push(x); }, dir: "github-mcp-audit", branch: "main" });
  assert.equal(a.stats().sink, "repo");
  a.add([ev("get_me", "2026-12-03T02:00:00.000Z")]);
  await a.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].owner, "me");
  assert.equal(calls[0].repo, "logs");
  assert.equal(calls[0].branch, "main");
  assert.equal(calls[0].path, "github-mcp-audit/2026-12/2026-12-03.jsonl");
});
