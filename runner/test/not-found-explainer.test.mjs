import test from "node:test";
import assert from "node:assert/strict";

const A = await import("../aggregator.mjs");

// Bug hunt 2026-12-09: repo_overview / grep_repo / download_folder / repo_overview on a misspelt repository answered
// the bare "GitHub API 404: Not Found". The handler now names the missing repository or ref for every own tool.
const notFound = () => Object.assign(new Error("GitHub API 404: Not Found"), { status: 404 });
const fakeGh = (repos, refs = ["main"]) => async (method, url, body, opts = {}) => {
  const m = /^\/repos\/([^/]+\/[^/]+)(\/commits\/(.+))?$/.exec(url);
  if (!m || !repos.includes(m[1])) return { status: 404, data: {} };
  if (m[3] !== undefined) return refs.includes(decodeURIComponent(m[3])) ? { status: 200, data: {} } : { status: 422, data: {} };
  return { status: 200, data: {} };
};

test("makeNotFoundExplainer: repository, then ref; null when both exist or no repo given", async () => {
  const x = A.makeNotFoundExplainer(fakeGh(["me/r"]));
  assert.equal((await x({ owner: "me", repo: "gone" })).message, "repository me/gone not found (or the token cannot see it)");
  assert.equal((await x({ owner: "me", repo: "r", ref: "nope" })).message, 'branch, tag or commit "nope" not found in me/r');
  assert.equal((await x({ owner: "me", repo: "r", branch: "nope" })).message, 'branch, tag or commit "nope" not found in me/r');
  assert.equal(await x({ owner: "me", repo: "r", ref: "main" }), null);
  assert.equal(await x({ owner: "me", repo: "r" }), null);
  assert.equal(await x({ query: "x" }), null);
});

test("handler: an own tool's bare 404 is explained; other errors and a 404 with its own words are untouched", async () => {
  const h = A.createHandler({
    runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x",
    tools: {
      read_file_any_size: async (a) => { if (a.ref === "gone422") throw new Error(`GitHub API 422: No commit found for SHA: ${a.ref}`); throw notFound(); },
      list_files: async (a) => { throw new Error(a.repo === "bad" ? "GitHub API 502: Bad Gateway" : "folder docs not found at main"); },
    },
    callOfficialImpl: async (_u, _t, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }),
    explainNotFound: A.makeNotFoundExplainer(fakeGh(["me/r"])),
  });
  const call = async (name, args) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out).result.content[0].text;
  };
  assert.equal(await call("read_file_any_size", { owner: "me", repo: "gone", path: "a" }), "read_file_any_size failed: repository me/gone not found (or the token cannot see it)");
  assert.equal(await call("read_file_any_size", { owner: "me", repo: "r", path: "a", ref: "nope" }), 'read_file_any_size failed: branch, tag or commit "nope" not found in me/r');
  assert.equal(await call("read_file_any_size", { owner: "me", repo: "r", path: "a" }), "read_file_any_size failed: GitHub API 404: Not Found", "both exist: unchanged");
  assert.equal(await call("read_file_any_size", { owner: "me", repo: "r", path: "a", ref: "gone422" }), 'read_file_any_size failed: branch, tag or commit "gone422" not found in me/r', "422 No commit found explained too");
  assert.equal(await call("list_files", { owner: "me", repo: "gone" }), "list_files failed: folder docs not found at main", "own wording kept");
  assert.equal(await call("list_files", { owner: "me", repo: "bad" }), "list_files failed: GitHub API 502: Bad Gateway");
});
