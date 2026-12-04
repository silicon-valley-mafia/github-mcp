// #83 P2: MCP prompts served by the Worker alone (src/prompts.js).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { PROMPTS, listPrompts, getPrompt } from "../src/prompts.js";
import { discoverResult, MODERN_METHODS } from "../src/protocol.js";

const MCP_KEY = "client-key-pppppppppppppppp";
const AUTH = ["Bear", "er ", MCP_KEY].join("");
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const fetched = [];
globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response(null, { status: 204 }); };
function env() {
  _resetMemory();
  return { MCP_KEY, RUNNER_KEY: "runner-key-qqqqqqqqqqqqqqqq", MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), PROFILES: "off", AUDIT: "off", WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1" };
}
const ctx = { waitUntil() {} };
const rpc = (e, method, params, headers = {}) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: AUTH, "mcp-protocol-version": "2025-06-18", ...headers },
  body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
}), e, ctx);

test("listPrompts: names, titles, argument lists; no text builders leak", () => {
  const l = listPrompts();
  assert.deepEqual(l.map((p) => p.name), ["review_pr", "triage_ci", "repo_tour", "safe_edit"]);
  for (const p of l) {
    assert.ok(p.title && p.description);
    assert.equal(p.text, undefined);
    assert.ok(p.arguments.every((a) => typeof a.name === "string" && typeof a.required === "boolean"));
    assert.deepEqual(p.arguments.slice(0, 2).map((a) => a.name), ["owner", "repo"]);
  }
});

test("getPrompt: builds text with the given values and the right tool calls", () => {
  const r = getPrompt({ name: "review_pr", arguments: { owner: "o", repo: "r", pull_number: "12", focus: "tests" } }).result;
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].role, "user");
  const t = r.messages[0].content.text;
  assert.match(t, /Review pull request #12 in o\/r\./);
  assert.match(t, /read_pull_requests \{owner:"o", repo:"r", numbers:\[12\], include:\["files","reviews","checks"\]\}/);
  assert.match(t, /Focus most on: tests\./);
  assert.match(t, /Do NOT submit/);
  assert.doesNotMatch(getPrompt({ name: "review_pr", arguments: { owner: "o", repo: "r", pull_number: 3 } }).result.messages[0].content.text, /Focus most/);
  // triage_ci: "#12" or "12" means a PR, anything else is a ref
  assert.match(getPrompt({ name: "triage_ci", arguments: { owner: "o", repo: "r", ref: "#12" } }).result.messages[0].content.text, /pull_number:12\}/);
  assert.match(getPrompt({ name: "triage_ci", arguments: { owner: "o", repo: "r", ref: "main" } }).result.messages[0].content.text, /ref:"main"\}/);
  assert.match(getPrompt({ name: "repo_tour", arguments: { owner: "o", repo: "r", question: "where is auth?" } }).result.messages[0].content.text, /where is auth\?/);
  assert.match(getPrompt({ name: "safe_edit", arguments: { owner: "o", repo: "r", branch: "b", change: "fix typo" } }).result.messages[0].content.text, /dry_run:true[\s\S]*STOP/);
});

test("getPrompt: refusals (unknown prompt / argument, missing, bad owner, bad number, too long)", () => {
  const err = (p) => getPrompt(p).error;
  assert.match(err({ name: "nope" }).message, /Unknown prompt: nope\. Prompts: review_pr, triage_ci, repo_tour, safe_edit/);
  assert.equal(err({ name: "nope" }).code, -32602);
  assert.match(err({}).message, /Unknown prompt/);
  assert.match(err({ name: "review_pr", arguments: { owner: "o", repo: "r", pull_number: "1", extra: 1 } }).message, /unknown argument\(s\) extra/);
  assert.match(err({ name: "review_pr", arguments: { owner: "o", repo: "r" } }).message, /"pull_number" is required/);
  assert.match(err({ name: "review_pr", arguments: { owner: "o", repo: "r", pull_number: "  " } }).message, /"pull_number" is required/);
  assert.match(err({ name: "review_pr", arguments: { owner: "o\"}", repo: "r", pull_number: "1" } }).message, /owner \/ repo/);
  assert.match(err({ name: "review_pr", arguments: { owner: "o", repo: "r", pull_number: "1; x" } }).message, /must be a number/);
  assert.match(err({ name: "repo_tour", arguments: { owner: "o", repo: "r", question: "x".repeat(2001) } }).message, /longer than 2000/);
  assert.match(err({ name: "repo_tour", arguments: ["o"] }).message, /"owner" is required/);
});

test("getPrompt: free text cannot break out of the quoted tool-call examples", () => {
  const t = getPrompt({ name: "triage_ci", arguments: { owner: "o", repo: "r", ref: 'x"} ; delete\nnext' } }).result.messages[0].content.text;
  assert.match(t, /ref:"x\\"\} ; delete next"\}/);
  assert.equal(t.split("\n").length, 4, "newlines in values do not add lines");
});

test("Worker: initialize advertises prompts; prompts/list + prompts/get answered without the runner", async () => {
  const e = env(); fetched.length = 0;
  let j = await (await rpc(e, "initialize", { protocolVersion: "2025-06-18" })).json();
  assert.deepEqual(j.result.capabilities.prompts, { listChanged: false });
  fetched.length = 0;
  j = await (await rpc(e, "prompts/list", {})).json();
  assert.deepEqual(j.result.prompts.map((p) => p.name), PROMPTS.map((p) => p.name));
  j = await (await rpc(e, "prompts/get", { name: "repo_tour", arguments: { owner: "a", repo: "b" } })).json();
  assert.match(j.result.messages[0].content.text, /repo_overview \{owner:"a", repo:"b"\}/);
  j = await (await rpc(e, "prompts/get", { name: "x" })).json();
  assert.equal(j.error.code, -32602);
  assert.equal(fetched.filter((u) => !u.includes("api.github.com")).length, 0, "no runner involved");
  assert.equal(e.STATE.m.has("runner"), false);
});

test("Worker: modern prompts/list + prompts/get (discover lists prompts; mcp-name required for get)", async () => {
  assert.ok(MODERN_METHODS.has("prompts/list") && MODERN_METHODS.has("prompts/get"));
  assert.deepEqual(discoverResult({ name: "s", version: "1" }, "i").capabilities, { tools: {}, prompts: {}, resources: {}, completions: {} });
  const e = env();
  const H = (m, name) => ({ "mcp-protocol-version": "2026-07-28", "mcp-method": m, ...(name ? { "mcp-name": name } : {}) });
  let r = await rpc(e, "prompts/list", { _meta: META }, H("prompts/list"));
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.equal(j.result.resultType, "complete");
  assert.equal(j.result.cacheScope, "public");
  assert.equal(j.result.prompts.length, 4);
  r = await rpc(e, "prompts/get", { name: "safe_edit", arguments: { owner: "o", repo: "r", branch: "b", change: "c" }, _meta: META }, H("prompts/get", "safe_edit"));
  j = await r.json();
  assert.equal(j.result.resultType, "complete");
  assert.match(j.result.messages[0].content.text, /on branch b: c/);
  r = await rpc(e, "prompts/get", { name: "safe_edit", arguments: {}, _meta: META }, H("prompts/get"));
  assert.equal(r.status, 400, "mcp-name header missing");
});
