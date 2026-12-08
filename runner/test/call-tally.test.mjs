// #172 (a) (2026-12-08): per-tool call counts for the runner's /status and run.sh's stop summary.
import test from "node:test";
import assert from "node:assert/strict";
import { makeCallTally, withAudit } from "../audit.mjs";

test("tally: errors, refusals, test calls apart, internal ignored, top list sorted", () => {
  const t = makeCallTally();
  const a = (tool, extra = {}) => t.add({ tool, decision: "allow", outcome: "ok", ...extra });
  a("get_me"); a("get_me");
  a("git_session_close", { outcome: "error" }); a("git_session_close", { outcome: "error" }); a("git_session_close");
  a("delete_file", { decision: "deny" });
  a("actions_get", { outcome: "error", test: "1" });
  a("(internal)", { outcome: "error" });
  t.add(null);
  const s = t.summary();
  assert.equal(s.calls, 6); assert.equal(s.errors, 2); assert.equal(s.refused, 1); assert.equal(s.tools, 3);
  assert.deepEqual(s.test_calls, { calls: 1, errors: 1 });
  assert.deepEqual(s.top_errors, [["git_session_close", 2, 0, 3], ["delete_file", 0, 1, 1]]);
});

test("tally: at most 300 tools, top list at most 15", () => {
  const t = makeCallTally();
  for (let i = 0; i < 400; i++) t.add({ tool: `t${i}`, decision: "allow", outcome: "error" });
  const s = t.summary();
  assert.equal(s.tools, 300); assert.equal(s.top_errors.length, 15);
});

function fakeRes() {
  const res = { status: 0, body: "", writeHead(s) { res.status = s; }, write() { return true; }, end(b) { res.body = b || ""; } };
  return res;
}
const hdr = (events) => Buffer.from(JSON.stringify(events)).toString("base64url");

test("withAudit counts calls into the tally even when the audit log is off", async () => {
  const tally = makeCallTally();
  const audit = { enabled: false, add() { throw new Error("must not be called when off"); } };
  const inner = async (req, res) => { res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [] } })); };
  const h = withAudit(inner, audit, () => true, tally);
  await h({ url: "/mcp", method: "POST", headers: { "x-audit": hdr([{ at: new Date().toISOString(), tool: "list_files", decision: "allow" }]) } }, fakeRes());
  const s = tally.summary();
  assert.equal(s.calls, 1);
  assert.equal(s.errors, 1, "outcome from the reply is counted");
  const noTally = withAudit(inner, audit, () => true);
  await noTally({ url: "/mcp", method: "POST", headers: { "x-audit": hdr([{ tool: "x", decision: "allow" }]) } }, fakeRes());
});
