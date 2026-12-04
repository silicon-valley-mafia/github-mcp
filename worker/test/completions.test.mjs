// #83 P2: completion/complete for prompt + resource-template arguments owner / repo (src/completions.js).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { keyId, _resetRate } from "../src/profiles.js";
import { completionPlan, parseList, suggest, _resetCompletions, cachedList, storeList, CACHE_MS, MAX_VALUES, LIST_CALL, EMPTY } from "../src/completions.js";
import { discoverResult, MODERN_METHODS } from "../src/protocol.js";

const MCP_KEY = "client-key-cccccccccccccccc";
const AUTH = ["Bear", "er ", MCP_KEY].join("");
const TUNNEL = "https://brave-silver-heron.trycloudflare.com";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const REPOS = ["me/github-mcp", "me/agent-webchat", "me/artifacts-1", "other/github-thing", "me/Expenses"];
let sentToRunner = [];
let runnerReply = null;
globalThis.fetch = async (url, init = {}) => {
  if (String(url) === `${TUNNEL}/mcp`) {
    const msg = JSON.parse(init.body);
    sentToRunner.push(msg);
    return Response.json({ jsonrpc: "2.0", id: msg.id, result: runnerReply });
  }
  return new Response(null, { status: 204 });
};
const listReply = (names = REPOS) => ({ content: [{ type: "text", text: JSON.stringify({ status: 200, method: "GET", path: "/user/repos", data: names.map((full_name) => ({ full_name })) }) }], isError: false });
async function env(extra = {}, runner = true) {
  _resetMemory(); _resetCompletions(); _resetRate(); sentToRunner = []; runnerReply = listReply();
  const e = { MCP_KEY, RUNNER_KEY: "runner-key-ssssssssssssssss", MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), PROFILES: "off", AUDIT: "off", WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", ...extra };
  if (runner) await e.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "1", at: Date.now() }));
  return e;
}
const ctx = { waitUntil() {} };
const rpc = (e, method, params) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: AUTH, "mcp-protocol-version": "2025-06-18" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
}), e, ctx);
const P = (name, value, ctxArgs) => ({ ref: { type: "ref/prompt", name: "repo_tour" }, argument: { name, value }, ...(ctxArgs ? { context: { arguments: ctxArgs } } : {}) });
const values = async (res) => (await res.json()).result.completion.values;

test("completionPlan: what is completed, and invalid params", () => {
  assert.deepEqual(completionPlan(P("owner", "m")), { kind: "owner", value: "m", owner: null });
  assert.deepEqual(completionPlan(P("repo", "gi", { owner: "me" })), { kind: "repo", value: "gi", owner: "me" });
  assert.deepEqual(completionPlan({ ref: { type: "ref/resource", uri: "github://{owner}/{repo}/{+path}" }, argument: { name: "repo" } }), { kind: "repo", value: "", owner: null });
  assert.deepEqual(completionPlan({ ref: { type: "ref/prompt", name: "repo_tour" }, argument: { name: "question", value: "x" } }), { empty: true });
  assert.deepEqual(completionPlan({ ref: { type: "ref/resource", uri: "github://{owner}/{repo}/{+path}" }, argument: { name: "path", value: "d" } }), { empty: true });
  assert.deepEqual(completionPlan(P("repo", "bad name")), { empty: true });
  const err = (p) => completionPlan(p).error;
  assert.equal(err({}).code, -32602);
  assert.match(err({ ref: { type: "ref/prompt", name: "nope" }, argument: { name: "owner" } }).message, /unknown prompt "nope"/);
  assert.match(err({ ref: { type: "ref/resource", uri: "file:///{x}" }, argument: { name: "owner" } }).message, /unknown resource template/);
  assert.match(err({ ref: { type: "ref/other" }, argument: { name: "owner" } }).message, /unknown ref type/);
  assert.match(err({ ref: { type: "ref/prompt", name: "review_pr" }, argument: { name: "branch" } }).message, /not an argument of this prompt/);
  assert.match(err({ ref: { type: "ref/resource", uri: "github://{owner}/{repo}/{+path}" }, argument: { name: "ref" } }).message, /not an argument of this template/);
});

test("parseList + suggest: order, owner filter, permission filter, cap", () => {
  assert.deepEqual(parseList(listReply()), REPOS);
  assert.equal(parseList({ ...listReply(), isError: true }), null, "an error result is never used, even if its text parses");
  assert.equal(parseList({ content: [{ type: "text", text: "not json" }] }), null);
  assert.equal(parseList({ content: [{ type: "text", text: JSON.stringify({ status: 404, data: [] }) }] }), null);
  assert.deepEqual(parseList(listReply(["ok/x", "bad", "a/b/c", "x y/z"])), ["ok/x"]);
  assert.deepEqual(suggest({ kind: "owner", value: "" }, REPOS).completion, { values: ["me", "other"], total: 2, hasMore: false });
  assert.deepEqual(suggest({ kind: "repo", value: "git", owner: "me" }, REPOS).completion.values, ["github-mcp"]);
  assert.deepEqual(suggest({ kind: "repo", value: "git", owner: null }, REPOS).completion.values, ["github-mcp", "github-thing"]);
  // starts-with first (list order), then contains; case-insensitive
  assert.deepEqual(suggest({ kind: "repo", value: "E", owner: "ME" }, REPOS).completion.values, ["Expenses", "agent-webchat"]);
  assert.deepEqual(suggest({ kind: "repo", value: "", owner: "me" }, REPOS, (o, r) => r !== "Expenses").completion.values, ["github-mcp", "agent-webchat", "artifacts-1"]);
  const many = Array.from({ length: 130 }, (_, i) => `me/r${i}`);
  const c = suggest({ kind: "repo", value: "r", owner: "me" }, many).completion;
  assert.equal(c.values.length, MAX_VALUES); assert.equal(c.total, 130); assert.equal(c.hasMore, true);
});

test("cache: 10 minutes", () => {
  _resetCompletions();
  assert.equal(cachedList(), null);
  storeList(["a/b"], 1000);
  assert.deepEqual(cachedList(1000 + CACHE_MS - 1), ["a/b"]);
  assert.equal(cachedList(1000 + CACHE_MS), null);
});

test("Worker: capability advertised, modern method listed", async () => {
  const e = await env();
  const init = await (await rpc(e, "initialize", { protocolVersion: "2025-06-18" })).json();
  assert.deepEqual(init.result.capabilities.completions, {});
  assert.deepEqual(discoverResult({ name: "x" }, "").capabilities.completions, {});
  assert.ok(MODERN_METHODS.has("completion/complete"));
});

test("Worker: one github_api call through the tool path, then served from cache", async () => {
  const e = await env();
  let res = await rpc(e, "completion/complete", P("repo", "a", { owner: "me" }));
  assert.deepEqual(await values(res), ["agent-webchat", "artifacts-1"]);
  assert.equal(sentToRunner.length, 1);
  assert.equal(sentToRunner[0].method, "tools/call");
  assert.deepEqual(sentToRunner[0].params, LIST_CALL);
  res = await rpc(e, "completion/complete", P("owner", ""));
  assert.deepEqual(await values(res), ["me", "other"]);
  assert.equal(sentToRunner.length, 1, "second request answered from cache");
  // not owner/repo: answered without the runner
  res = await rpc(e, "completion/complete", { ref: { type: "ref/prompt", name: "repo_tour" }, argument: { name: "question", value: "x" } });
  assert.deepEqual((await res.json()).result, EMPTY);
  // invalid params -> JSON-RPC error
  const bad = await (await rpc(e, "completion/complete", { ref: { type: "ref/prompt", name: "nope" }, argument: { name: "owner" } })).json();
  assert.equal(bad.error.code, -32602);
});

test("Worker: failures answer an empty list, never an error; nothing cached", async () => {
  let e = await env();
  runnerReply = { content: [{ type: "text", text: "github_api failed: GitHub API 403" }], isError: true };
  let r = await (await rpc(e, "completion/complete", P("owner", ""))).json();
  assert.deepEqual(r.result, EMPTY);
  assert.equal(cachedList(), null);
  // no runner: empty at once (runner woken in the background), never the normal wait for a start
  e = await env({ WAKE_WAIT_MS: "1500", WAKE_POLL_MS: "50" }, false);
  const t0 = Date.now();
  r = await (await rpc(e, "completion/complete", P("owner", ""))).json();
  assert.ok(Date.now() - t0 < 1000, `answered in ${Date.now() - t0} ms`);
  assert.deepEqual(r.result, EMPTY);
  assert.equal(sentToRunner.length, 0);
});

test("Worker: profiles - only repos this connection may read; refused connections get nothing", async () => {
  const e = await env({ PROFILES: "on" });
  const id = await keyId(MCP_KEY);
  await e.STATE.put("profiles", JSON.stringify({ version: 1, seeded: true, connections: { [id]: { tier: "full", repos: ["me/github-*", "me/agent-*"] } } }));
  let r = await (await rpc(e, "completion/complete", P("repo", "", { owner: "me" }))).json();
  assert.deepEqual(r.result.completion.values, ["github-mcp", "agent-webchat"]);
  r = await (await rpc(e, "completion/complete", P("owner", ""))).json();
  assert.deepEqual(r.result.completion.values, ["me"], "owner 'other' hidden: no readable repo there");
  // the cached list is filtered per connection too (cache hit path)
  assert.equal(sentToRunner.length, 1);
  // a connection that may not call github_api: no runner call, empty list
  _resetCompletions(); sentToRunner = [];
  await e.STATE.put("profiles", JSON.stringify({ version: 1, seeded: true, connections: { [id]: { tier: "full", deny_tools: ["github_api"] } } }));
  r = await (await rpc(e, "completion/complete", P("owner", ""))).json();
  assert.deepEqual(r.result, EMPTY);
  assert.equal(sentToRunner.length, 0);
});
