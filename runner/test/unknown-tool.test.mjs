import test from "node:test";
import assert from "node:assert/strict";

const A = await import("../aggregator.mjs");

// Bug hunt 2026-12-09: a misspelt tool name came back as GitHub's bare `unknown tool "x"`. The runner now adds the
// closest real names to that message (the JSON-RPC error and its code are unchanged).
test("closestNames: typos, missing/extra words, nothing for nonsense", () => {
  const names = ["read_file_any_size", "read_file_padded", "list_files", "search_job_log", "get_job_logs", "list_commits", "create_pull_request"];
  assert.deepEqual(A.closestNames("read_file_any_szie", names), ["read_file_any_size"]);
  assert.deepEqual(A.closestNames("list_file", names).slice(0, 1), ["list_files"]);
  assert.ok(A.closestNames("job_log", names).includes("search_job_log"));
  assert.ok(A.closestNames("create-pull-request", names).includes("create_pull_request"), "dashes count as underscores");
  assert.deepEqual(A.closestNames("no_such_tool_xyz", names), []);
  assert.deepEqual(A.closestNames("", names), []);
  assert.ok(A.closestNames("list", names).length <= 3);
});

test("handler: GitHub's unknown-tool error gets the closest names; code unchanged; other errors untouched", async () => {
  const official = [{ name: "get_me" }, { name: "list_commits" }];
  const h = A.createHandler({
    runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x", tools: {},
    callOfficialImpl: async (_u, _t, msg) => {
      if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools: official } };
      if (msg.params.name === "boom") return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "owner is required" } };
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool "${msg.params.name}"` } };
    },
  });
  const call = async (body) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify(body)); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out);
  };
  await call({ jsonrpc: "2.0", id: 1, method: "tools/list" }); // loads the official list (as every client does first)
  let r = await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_comits", arguments: {} } });
  assert.equal(r.error.code, -32602);
  assert.match(r.error.message, /^unknown tool "list_comits"; did you mean list_commits[,?]/);
  assert.match(r.error.message, /github \{find: "words"\} searches every tool/);
  r = await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_file_any_szie", arguments: {} } });
  assert.match(r.error.message, /did you mean read_file_any_size/, "custom tools are suggested too");
  r = await call({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "zzzzqqqq", arguments: {} } });
  assert.equal(r.error.message, 'unknown tool "zzzzqqqq" (github {find: "words"} searches every tool)');
  r = await call({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "boom", arguments: {} } });
  assert.equal(r.error.message, "owner is required", "other -32602 errors are not touched");
});
