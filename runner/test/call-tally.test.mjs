// #172 (a) (2026-12-08): per-tool call counts for the runner's /status and run.sh's stop summary.
import test from "node:test";
import assert from "node:assert/strict";
import { makeCallTally, withAudit } from "../audit.mjs";

test("tally: errors, refusals, test calls apart, internal ignored, top list sorted", () => {
  const t = makeCallTally();
  const a = (tool, extra = {}) => t.add({ tool, decision: "allow", outcome: "ok", ...extra });
  a("get_me"); a("get_me");
  a("git_session_close", { outcome: "error", err: "gone_session" }); a("git_session_close", { outcome: "error" }); a("git_session_close");
  a("delete_file", { decision: "deny" });
  a("actions_get", { outcome: "error", test: "1" });
  a("(internal)", { outcome: "error" });
  t.add(null);
  const s = t.summary();
  assert.equal(s.calls, 6); assert.equal(s.errors, 2); assert.equal(s.refused, 1); assert.equal(s.tools, 3);
  assert.deepEqual(s.test_calls, { calls: 1, errors: 1 });
  assert.deepEqual(s.top_errors, [["git_session_close", 2, 0, 3, "gone_session 1, unknown 1"], ["delete_file", 0, 1, 1, ""]]);
});

test("#171 errKindOf: one word from a fixed list, never message text; ok replies have none", async () => {
  const { errKindOf, cleanEvent } = await import("../audit.mjs");
  const tool = (text) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text }] } });
  const cases = [
    ["patch_text failed: edit 2: old text not found; closest line 14: secret stuff here", "no_match"],
    ["edit 1: old found 3 times; give count or nth", "ambiguous"],
    ["branch main is at abc, not the expected def; nothing written", "stale_head"],
    ["refused path \".github/workflows/x.yml\" (workflow files are off limits for this connection)", "refused"],
    ["git session 1a2b... was opened on an earlier runner (hand-over)", "gone_session"],
    ["folder docs/nope not found at main", "not_found"],
    ["limit / offset must be numbers", "bad_args"],
    ["GitHub API 502: Bad Gateway", "upstream"],
    // 2026-12-10 bug hunt wordings
    ["GitHub API 503: no healthy upstream (tried 3 times; GitHub's servers are having trouble - try again in a minute)", "upstream"],
    ["GitHub API 503: down (a 5xx answer to a write: GitHub may still have done it - check before repeating)", "upstream"],
    ["edit 1: lines 3-2 is backwards (the first line comes after the last; did you mean 2-3?); nothing written", "bad_args"],
    ["edit 1: lines start at 1 (got 0); nothing written", "bad_args"],
    ["t/dup.txt is given twice; give each path once; nothing written", "bad_args"],
    ["t/zz is written as a file and is also the folder of t/zz/y.txt in the same call; a path can't be both; nothing written", "bad_args"],
    ["numbers contains a repeat: 7, 8 - give each pull request once", "bad_args"],
    ["milestone #99999 not found in o/r (see the numbers with action: list, state: all); nothing changed", "not_found"],
    ["API rate limit exceeded for user", "rate_limit"],
    ["bad repo \"me/r\": repo must be just the repository name (e.g. \"TDrive\"), not owner/name", "bad_args"],
    ["bad owner", "bad_args"],
    ["id: bad repository name", "bad_args"],
    ["download_folder failed: repository archive is 1036942019 bytes, over 524288000", "too_large"],
    ["repository is about 989 MB, too large to download whole (archive limit 500 MB)", "too_large"],
    ["docs/a.md is a file, not a folder; use read_file_any_size", "bad_args"],
    ["docs is a folder, not a file; use list_files (or download_folder)", "bad_args"],
    ["docs is a folder, not a file; use list_files (or download_folder)", "bad_args"],
    ["missing required parameter for method list_workflow_jobs: resource_id", "bad_args"],
    ["failed to list alerts: GET https://api.github.com/repos/o/r/secret-scanning/alerts: 403 Resource not accessible by integration []", "no_access"],
    ["failed to create repository ruleset: 403 Upgrade to GitHub Pro or make this repository public to enable this feature.", "no_access"],
    ["You have exceeded a secondary rate limit (403)", "rate_limit"],
    ["unknown tool \"list_comits\"; did you mean list_commits? (github {find: \"words\"} searches every tool)", "bad_args"],
    ["lines start at 5000 but the file has 65 line(s)", "bad_args"],
    ["start a new upload with seq 0 and no upload_id", "bad_args"],
    ["length -5: give 0 or more bytes (to read the end of a file use a negative offset, e.g. offset -2000)", "bad_args"],
    ["unknown action", "bad_args"],
    ["create needs a title", "bad_args"],
    ["search needs a query", "bad_args"],
    ["Copilot write: needs a Copilot user token", "other"],
    ["delete_branch failed: main is the default branch; make another branch the default first (update_repository default_branch)", "refused"],
    ["Repository does not have GitHub Advanced Security enabled.", "no_access"],
    ["Failed to get team members: Could not resolve to an Organization with the login of 'x'.", "not_found"],
    ["Could not find a Copilot space named 'a' owned by 'b'. Use the list_copilot_spaces tool to see available spaces.", "not_found"],
    ["failed to update pull request branch: PUT ...: 422 There are no new commits on the base branch. []", "conflict"],
    ["create_repository_from_template failed: o/r is not marked as a template repository (Settings > Template repository)", "bad_args"],
    ["git_session_write failed: git_session_write: .review/REVIEW.md: nothing to do (give text, content_base64, delete or executable)", "bad_args"],
    ["The session events service rejected the session or pagination parameters.", "bad_args"],
    ["getaddrinfo: Could not resolve host api.github.com", "other"],
    ["patch_text failed: o/r: edit 1: old text found 2 time(s), expected 1 (at lines 2582, 2656; add surrounding text", "ambiguous"],
    ["patch_text failed: these changes differ from the plan (other arguments, message or upload content); nothing written - run dry_run again", "stale_head"],
    ["append_text failed: branch feature/url-import moved while writing (GitHub 422)", "stale_head"],
    ["something odd", "other"],
  ];
  for (const [text, kind] of cases) assert.equal(errKindOf(tool(text)), kind, text);
  assert.equal(errKindOf(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "owner is required" } })), "bad_args");
  assert.equal(errKindOf(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } })), undefined, "ok reply");
  assert.equal(errKindOf("not json"), undefined);
  assert.equal(cleanEvent({ tool: "t", decision: "allow", err: "no_match" }).err, "no_match", "the audit line keeps err");
});

test("#171 withAudit: a failed call's audit event carries err (the kind, not the text)", async () => {
  const { withAudit: wa } = await import("../audit.mjs");
  const seen = [];
  const audit = { enabled: true, add: (evs) => seen.push(...evs) };
  const hdr = Buffer.from(JSON.stringify([{ at: new Date().toISOString(), tool: "patch_text", decision: "allow" }])).toString("base64url");
  const inner = (req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "old found 2 times" }] } })); };
  const h = wa(inner, audit, () => true);
  await h({ url: "/mcp", method: "POST", headers: { "x-audit": hdr } }, fakeRes());
  const e = seen.find((x) => x.tool === "patch_text");
  assert.ok(e, "event recorded");
  assert.equal(e.outcome, "error");
  assert.equal(e.err, "ambiguous");
  assert.ok(!JSON.stringify(e).includes("2 times"), "no message text in the audit line");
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
