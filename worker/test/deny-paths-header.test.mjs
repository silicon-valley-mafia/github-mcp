// TODO 376b (hardening step 1, 2026-12-14): the Worker sends the connection's protected paths to the runner in
// x-mcp-deny-paths so the runner checks the paths its tools really write (second check). Built from the profile only,
// never copied from the client. Also: gh repo sync (files it doesn't name) is refused with protected paths.
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeProfile, checkCall, denyPathsHeader, keyId } from "../src/profiles.js";
import { parseDenyPaths } from "../../runner/deny-paths.mjs";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";

test("denyPathsHeader: empty -> no header; list -> encoded JSON the runner reads back exactly", () => {
  assert.equal(denyPathsHeader(null), "");
  assert.equal(denyPathsHeader(normalizeProfile({ tier: "full" })), "");
  const p = normalizeProfile({ tier: "full", deny_paths: [".github/**", "secrets/*", "ünï cödé/*"] });
  const h = denyPathsHeader(p);
  assert.match(h, /^[\x21-\x7e]+$/, "plain ASCII, safe as a header value");
  assert.deepEqual(parseDenyPaths(h), [".github/**", "secrets/*", "ünï cödé/*"]);
});

test("gh repo sync is refused for a connection with protected paths (it changes files it does not name)", () => {
  const p = normalizeProfile({ tier: "full", deny_paths: ["secrets/*"] });
  const v = checkCall(p, "gh_run", { owner: "me", repo: "app", args: ["repo", "sync", "me/app"] });
  assert.equal(v.code, "path_denied");
  const open = normalizeProfile({ tier: "full" });
  assert.equal(checkCall(open, "gh_run", { owner: "me", repo: "app", args: ["repo", "sync", "me/app"] }).ok, true, "no protected paths: unchanged");
});

test("review baOC02: GraphQL mutations, forks and template copies are refused with protected paths", () => {
  const p = normalizeProfile({ tier: "full", deny_paths: ["secrets/*"] });
  const open = normalizeProfile({ tier: "full" });
  const mut = { graphql: "mutation { createCommitOnBranch(input: {}) { commit { oid } } }" };
  assert.equal(checkCall(p, "github_api", mut).code, "path_denied");
  assert.equal(checkCall(open, "github_api", mut).ok, true);
  assert.equal(checkCall(p, "github_api", { graphql: "query { viewer { login } }" }).ok, true, "reads pass");
  for (const [tool, args] of [["fork_repository", { owner: "me", repo: "app" }], ["create_repository_from_template", { template_owner: "me", template_repo: "tpl", name: "n" }],
    ["github_api", { method: "POST", path: "/repos/me/tpl/generate", body: { name: "n" } }], ["github_api", { method: "POST", path: "/repos/me/app/forks", body: {} }]]) {
    assert.equal(checkCall(p, tool, args).code, "path_denied", tool + " " + (args.path || ""));
    assert.equal(checkCall(open, tool, args).ok, true, tool + " without protected paths");
  }
});

// ---------- Worker -> runner ----------
const MCP_KEY = "client-key-dpdpdpdpdpdpdpdp";
const TUNNEL = "https://dp-test-tunnel.trycloudflare.com";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
let forwarded = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url) === `${TUNNEL}/mcp`) {
    forwarded.push({ body: init.body, headers: init.headers });
    const m = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran" }], isError: false } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(null, { status: 204 });
};
async function setup(profile) {
  _resetMemory(); _resetSettings();
  const env = { MCP_KEY, RUNNER_KEY: "runner-key-zzzzzzzzzzzzzzzz", MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "off" };
  env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now(), caps: ["unwrap"] }));
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "x", connections: { [await keyId(MCP_KEY)]: profile } }));
  return env;
}
const call = (env, name, args, extraHeaders = {}) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18", ...extraHeaders },
  body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } }),
}), env, { waitUntil() {} });

test("Worker: protected paths -> x-mcp-deny-paths on every call (reads too: harmless, the runner checks writes only)", async () => {
  const env = await setup({ tier: "read-write", deny_paths: ["secrets/*"] }); forwarded = [];
  let j = await (await call(env, "commit_files", { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: "docs/a.md", text: "x" }] })).json();
  assert.equal(j.result.content[0].text, "ran");
  assert.deepEqual(parseDenyPaths(forwarded[0].headers["x-mcp-deny-paths"]), ["secrets/*"]);
  j = await (await call(env, "github", { tool: "push_files", arguments: { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: "a.md", content: "x" }] } })).json();
  assert.equal(j.result.content[0].text, "ran");
  assert.deepEqual(parseDenyPaths(forwarded[1].headers["x-mcp-deny-paths"]), ["secrets/*"], "through the github prefix tool too");
  // the Worker's own check still refuses first
  j = await (await call(env, "commit_files", { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: "secrets/k", text: "x" }] })).json();
  assert.match(j.result.content[0].text, /PERMISSION_DENIED \(path_denied/);
  assert.equal(forwarded.length, 2);
});

test("Worker: no protected paths -> no header; a client's own x-mcp-deny-paths is never forwarded", async () => {
  const env = await setup({ tier: "read-write" }); forwarded = [];
  await call(env, "commit_files", { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: "a.md", text: "x" }] }, { "x-mcp-deny-paths": "%5B%5D" });
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].headers["x-mcp-deny-paths"], undefined);
  const env2 = await setup({ tier: "read-write", deny_paths: ["secrets/*"] }); forwarded = [];
  await call(env2, "commit_files", { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: "a.md", text: "x" }] }, { "x-mcp-deny-paths": "%5B%5D" });
  assert.deepEqual(parseDenyPaths(forwarded[0].headers["x-mcp-deny-paths"]), ["secrets/*"], "the client can't empty the list");
});
