// Usage audit 2026-12-11: merge_pull_request after a GitHub 5xx reads the pull request and reports what really happened.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "../aggregator.mjs";

function handler(official, pr) {
  const reads = [];
  const gh = async (m, p) => { reads.push(p); return pr === null ? { status: 404, data: {} } : { status: 200, data: pr }; };
  const h = A.createHandler({
    runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x", tools: {}, mergeCheckDelayMs: 0,
    callOfficialImpl: async (_u, _t, msg) => (msg.method === "tools/list" ? { jsonrpc: "2.0", id: msg.id, result: { tools: [] } }
      : { jsonrpc: "2.0", id: msg.id, result: official }),
    checkMerge: A.makeMergeChecker(gh),
  });
  const call = async (name, args) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out).result;
  };
  return { call, reads };
}
const E500 = { content: [{ type: "text", text: "failed to merge pull request: PUT https://api.github.com/repos/o/r/pulls/7/merge: 500 []" }], isError: true };
const ARGS = { owner: "o", repo: "r", pullNumber: 7, merge_method: "squash" };

test("5xx but the pull request is merged -> success with a note (no second merge)", async () => {
  const { call, reads } = handler(E500, { merged: true, merge_commit_sha: "abc123", state: "closed", head: { sha: "h1" } });
  const r = await call("merge_pull_request", ARGS);
  assert.equal(r.isError, undefined);
  const j = JSON.parse(r.content[0].text);
  assert.equal(j.merged, true); assert.equal(j.sha, "abc123"); assert.match(j.note, /GitHub answered 500.*IS merged/);
  assert.deepEqual(reads, ["/repos/o/r/pulls/7"]);
});

test("5xx and not merged -> GitHub's text plus 'NOT merged, repeat with expectedHeadSha'", async () => {
  const { call } = handler(E500, { merged: false, state: "open", head: { sha: "h1" } });
  const r = await call("merge_pull_request", { ...ARGS, pullNumber: undefined, pull_number: 7 });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /500 \[\] - checked afterwards: #7 is NOT merged \(state open\).*expectedHeadSha h1/);
});

test("other errors, other tools, unreadable pull request: GitHub's text unchanged", async () => {
  const e405 = { content: [{ type: "text", text: "failed to merge pull request: PUT https://x: 405 Pull Request is not mergeable" }], isError: true };
  let h = handler(e405, { merged: true });
  assert.equal((await h.call("merge_pull_request", ARGS)).content[0].text, e405.content[0].text);
  assert.deepEqual(h.reads, []);
  h = handler(E500, { merged: true });
  assert.equal((await h.call("create_pull_request", { owner: "o", repo: "r" })).content[0].text, E500.content[0].text);
  h = handler(E500, null);
  assert.equal((await h.call("merge_pull_request", ARGS)).content[0].text, E500.content[0].text);
});
