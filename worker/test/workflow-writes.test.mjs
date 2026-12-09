// TODO #122: per-connection workflow writes (.github/workflows/). Off by default for every connection - our tools AND
// the official ones called through this server; "on" or a list of owner/repo turns it on (admin page -> workflows).
// The Worker tells the runner per call with x-mcp-workflows: 1 so the runner's own guards follow the same rule.
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeProfile, checkCall, parseWorkflowWrites, workflowPathsOf, workflowsAllowedFor, keyId } from "../src/profiles.js";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";

const prof = (x = {}) => normalizeProfile({ tier: "read-write", ...x });
const wf = { owner: "me", repo: "app", branch: "main", path: ".github/workflows/ci.yml", content: "on: push", message: "m" };

test("dry-run previews of workflow files carry the flag when allowed (live 2026-12-09), and stay unflagged when off", () => {
  const prev = { owner: "me", repo: "app", branch: "main", path: ".github/workflows/ci.yml", message: "m", dry_run: true, edits: [{ old: "a", new: "b" }] };
  for (const tool of ["patch_text", "append_text", "commit_files"]) {
    const a = tool === "commit_files" ? { ...prev, files: [{ path: prev.path, text: "x" }] } : prev;
    const on = checkCall(prof({ workflow_writes: "on" }), tool, a);
    assert.deepEqual([on.ok, on.effect, on.workflows], [true, "read", true], tool + " on");
    const listed = checkCall(prof({ workflow_writes: ["me/app"] }), tool, a);
    assert.equal(listed.workflows, true, tool + " listed");
    const off = checkCall(prof(), tool, a);
    assert.equal(off.ok, true, tool + " a preview is still a read");
    assert.equal(!!off.workflows, false, tool + " off: no flag, the runner refuses the preview");
  }
  const other = checkCall(prof({ workflow_writes: "on" }), "read_file_any_size", { owner: "me", repo: "app", path: ".github/workflows/ci.yml", dry_run: true });
  assert.equal(!!other.workflows, false, "plain reads never get the flag");
});

test("parseWorkflowWrites: off by default, on, repo lists, invalid input", () => {
  for (const v of [undefined, null, false, "", " ", "off", "OFF", "none", []]) assert.equal(parseWorkflowWrites(v), "off", String(v));
  for (const v of [true, "on", "ON", "all", "*", "*/*", ["on"]]) assert.equal(parseWorkflowWrites(v), "on", String(v));
  assert.deepEqual(parseWorkflowWrites("me/app, me/site-*"), ["me/app", "me/site-*"]);
  assert.deepEqual(parseWorkflowWrites(["me/app"]), ["me/app"]);
  for (const v of ["app", "me/app/x", "me/../x", "https://github.com/me/app", "me/a b"]) assert.equal(parseWorkflowWrites(v), undefined, v);
  assert.equal(normalizeProfile({}).workflow_writes, "off");
  assert.equal(normalizeProfile({ workflow_writes: "bogus" }).workflow_writes, "off", "invalid stays off");
  assert.deepEqual(normalizeProfile({ workflow_writes: "me/app" }).workflow_writes, ["me/app"]);
});

test("default: workflow writes refused for official and custom tools, even at full", () => {
  for (const tier of ["read-write", "full"]) {
    const p = prof({ tier });
    let v = checkCall(p, "create_or_update_file", wf);
    assert.equal(v.ok, false); assert.equal(v.code, "workflow_not_allowed");
    assert.match(v.reason, /refused: workflow files are off limits for this connection/);
    assert.match(v.reason, /admin page → workflows/);
    v = checkCall(p, "push_files", { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: "README.md", content: "x" }, { path: "./.github/workflows/x.yml", content: "y" }] });
    assert.equal(v.code, "workflow_not_allowed", "one workflow file among others");
    assert.equal(checkCall(p, "commit_files", { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: ".GITHUB/Workflows/a.yml", text: "x" }] }).code, "workflow_not_allowed", "case-insensitive");
    assert.equal(checkCall(p, "delete_file", { ...wf, content: undefined }).code, tier === "full" ? "workflow_not_allowed" : "tier_too_low");
    assert.equal(checkCall(p, "copy_path", { owner: "me", repo: "app", branch: "main", message: "m", items: [{ from: "a.yml", to: ".github/workflows/a.yml" }] }).code, "workflow_not_allowed");
    assert.equal(checkCall(p, "github_api", { method: "PUT", path: "/repos/me/app/contents/.github/workflows/ci.yml", body: {} }).code, "workflow_not_allowed");
    assert.equal(checkCall(p, "download_folder", { owner: "me", repo: "app", path: "x", save_to: { owner: "me", repo: "app", branch: "main", path: ".github/workflows/x.zip" } }).code, "workflow_not_allowed");
  }
});

test("default: reads and other writes are unaffected; the call is not marked for workflows", () => {
  const p = prof();
  assert.deepEqual(checkCall(p, "get_file_contents", { owner: "me", repo: "app", path: ".github/workflows/ci.yml" }), { ok: true, effect: "read", workflows: false });
  assert.deepEqual(checkCall(p, "github_api", { method: "GET", path: "/repos/me/app/contents/.github/workflows/ci.yml" }), { ok: true, effect: "read", workflows: false });
  assert.deepEqual(checkCall(p, "create_or_update_file", { ...wf, path: "docs/.github/workflows/x.yml" }), { ok: true, effect: "write", workflows: false }, "only the top-level folder counts");
  assert.deepEqual(checkCall(p, "create_or_update_file", { ...wf, path: ".github/workflows-notes.md" }), { ok: true, effect: "write", workflows: false });
  assert.deepEqual(checkCall(p, "git_push", { session_id: "s", owner: "me", repo: "app", branch: "main" }), { ok: true, effect: "write", workflows: false }, "the runner checks pushed commits");
});

test("on: any repository the connection may write; the verdict carries workflows:true", () => {
  const p = prof({ workflow_writes: "on" });
  assert.deepEqual(checkCall(p, "create_or_update_file", wf), { ok: true, effect: "write", workflows: true });
  assert.deepEqual(checkCall(p, "git_push", { session_id: "s", owner: "me", repo: "app", branch: "main" }), { ok: true, effect: "write", workflows: true });
  assert.equal(checkCall(p, "github_api", { method: "PUT", path: "/repos/me/app/contents/.github/workflows/ci.yml", body: {} }).ok, true);
  assert.equal(checkCall(p, "get_file_contents", { owner: "me", repo: "app", path: "x" }).workflows, false, "reads never carry it");
});

test("on never widens the other limits: tier, repos, branches, protected paths", () => {
  assert.equal(checkCall(normalizeProfile({ tier: "read-only", workflow_writes: "on" }), "create_or_update_file", wf).code, "tier_too_low");
  assert.equal(checkCall(prof({ workflow_writes: "on", repos: ["me/other"] }), "create_or_update_file", wf).code, "repo_not_allowed");
  assert.equal(checkCall(prof({ workflow_writes: "on", write_branches: ["dev"] }), "create_or_update_file", wf).code, "branch_not_allowed");
  assert.equal(checkCall(prof({ workflow_writes: "on", deny_paths: [".github/*"] }), "create_or_update_file", wf).code, "path_denied");
});

test("repo list: only the listed repositories (wildcards), every repository of the call must match", () => {
  const p = prof({ workflow_writes: "me/app, me/site-*" });
  assert.equal(checkCall(p, "create_or_update_file", wf).workflows, true);
  assert.equal(checkCall(p, "create_or_update_file", { ...wf, repo: "site-blog" }).workflows, true);
  const v = checkCall(p, "create_or_update_file", { ...wf, repo: "other" });
  assert.equal(v.code, "workflow_not_allowed");
  assert.match(v.reason, /only in me\/app, me\/site-\*/);
  assert.equal(checkCall(p, "create_or_update_file", { ...wf, owner: "ME", repo: "APP" }).ok, true, "GitHub names are case-insensitive");
  // copy from another repository into a listed one: the source repository counts too
  assert.equal(checkCall(p, "copy_path", { owner: "me", repo: "app", source_owner: "me", source_repo: "other", branch: "main", message: "m", items: [{ from: "a", to: ".github/workflows/a.yml" }] }).code, "workflow_not_allowed");
  // download_folder: what counts is where the zip is saved
  assert.equal(checkCall(p, "download_folder", { owner: "me", repo: "other", path: "x", save_to: { owner: "me", repo: "app", branch: "main", path: ".github/workflows/x.zip" } }).ok, true);
  assert.equal(workflowsAllowedFor(p, "git_push", { owner: "me", repo: "other" }), false);
  assert.equal(workflowsAllowedFor(p, "git_push", {}), false, "no repository named: never");
});

test("parse: inclusions and exclusions, 'on' inside a list, contradictions refused", () => {
  assert.deepEqual(parseWorkflowWrites("on, !me/prod"), ["!me/prod"]);
  assert.deepEqual(parseWorkflowWrites("*/*, -me/prod"), ["!me/prod"], "- works like !");
  assert.deepEqual(parseWorkflowWrites("me/*, !me/prod, !me/infra-*"), ["me/*", "!me/prod", "!me/infra-*"]);
  assert.deepEqual(parseWorkflowWrites(["!me/prod"]), ["!me/prod"], "exclusions only = every repository except");
  assert.equal(parseWorkflowWrites("on, me/app"), undefined, "on + an inclusion is contradictory");
  assert.equal(parseWorkflowWrites("!me/../x"), undefined);
  assert.equal(parseWorkflowWrites("!"), undefined);
  assert.deepEqual(normalizeProfile({ workflow_writes: "on, !me/prod" }).workflow_writes, ["!me/prod"]);
});

test("exclusive: 'on, !me/prod' = everything except the excluded repositories", () => {
  const p = prof({ workflow_writes: "on, !me/prod, !other/*" });
  assert.equal(checkCall(p, "create_or_update_file", wf).workflows, true);
  assert.equal(checkCall(p, "create_or_update_file", { ...wf, owner: "x", repo: "y" }).workflows, true);
  let v = checkCall(p, "create_or_update_file", { ...wf, repo: "prod" });
  assert.equal(v.code, "workflow_not_allowed");
  assert.match(v.reason, /workflow writes: every repository except me\/prod, other\/\*/);
  assert.equal(checkCall(p, "create_or_update_file", { ...wf, owner: "Other", repo: "Z" }).code, "workflow_not_allowed", "case-insensitive");
  assert.equal(workflowsAllowedFor(p, "git_push", { owner: "me", repo: "prod" }), false);
  assert.equal(workflowsAllowedFor(p, "git_push", { owner: "me", repo: "app" }), true);
  // a copy whose source is excluded is refused too (every repository of the call counts)
  assert.equal(checkCall(p, "copy_path", { owner: "me", repo: "app", source_owner: "me", source_repo: "prod", branch: "main", message: "m", items: [{ from: "a", to: ".github/workflows/a.yml" }] }).code, "workflow_not_allowed");
});

test("inclusive + exclusive: 'me/*, !me/prod' - an exclusion always wins", () => {
  const p = prof({ workflow_writes: "me/*, !me/prod" });
  assert.equal(checkCall(p, "create_or_update_file", wf).workflows, true);
  const v = checkCall(p, "create_or_update_file", { ...wf, repo: "prod" });
  assert.equal(v.code, "workflow_not_allowed");
  assert.match(v.reason, /only in me\/\* except me\/prod/);
  assert.equal(checkCall(p, "create_or_update_file", { ...wf, owner: "you" }).code, "workflow_not_allowed", "not included");
});

test("workflowPathsOf: names only the workflow paths a call writes", () => {
  assert.deepEqual(workflowPathsOf("push_files", { files: [{ path: "a" }, { path: ".github/workflows/b.yml" }] }), [".github/workflows/b.yml"]);
  assert.deepEqual(workflowPathsOf("github_api", { method: "PUT", path: "/repos/me/app/contents/.github/workflows/b.yml" }), [".github/workflows/b.yml"]);
  assert.deepEqual(workflowPathsOf("github_api", { method: "PUT", path: "/repos/me/app/contents/README.md" }), []);
  assert.deepEqual(workflowPathsOf("create_or_update_file", { path: ".github/workflows" }), [".github/workflows"], "the folder itself");
});

// ---------- Worker -> runner: x-mcp-workflows only when this connection may, never from the client ----------
const MCP_KEY = "client-key-wwwwwwwwwwwwwwww";
const TUNNEL = "https://wf-test-tunnel.trycloudflare.com";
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

test("Worker: off -> official workflow write refused before the runner; a client's own header changes nothing", async () => {
  const env = await setup({ tier: "full" }); forwarded = [];
  const j = await (await call(env, "create_or_update_file", wf, { "x-mcp-workflows": "1" })).json();
  assert.equal(j.result.isError, true);
  assert.match(j.result.content[0].text, /^PERMISSION_DENIED \(workflow_not_allowed/);
  assert.equal(forwarded.length, 0);
  await call(env, "git_push", { session_id: "s", owner: "me", repo: "app", branch: "main" }, { "x-mcp-workflows": "1" });
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].headers["x-mcp-workflows"], undefined, "never copied from the client");
});

test("Worker: on -> forwarded with x-mcp-workflows: 1, also through the github prefix tool", async () => {
  const env = await setup({ tier: "read-write", workflow_writes: "on" }); forwarded = [];
  let j = await (await call(env, "create_or_update_file", wf)).json();
  assert.equal(j.result.content[0].text, "ran");
  assert.equal(forwarded[0].headers["x-mcp-workflows"], "1");
  j = await (await call(env, "github", { tool: "push_files", arguments: { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: ".github/workflows/a.yml", content: "x" }] } })).json();
  assert.equal(j.result.content[0].text, "ran");
  assert.equal(forwarded[1].headers["x-mcp-workflows"], "1");
  await call(env, "get_file_contents", { owner: "me", repo: "app", path: "x" });
  assert.equal(forwarded[2].headers["x-mcp-workflows"], undefined, "reads are never marked");
});

test("Worker: repo list -> header only for listed repositories", async () => {
  const env = await setup({ tier: "read-write", workflow_writes: ["me/app"] }); forwarded = [];
  await call(env, "git_push", { session_id: "s", owner: "me", repo: "app", branch: "main" });
  await call(env, "git_push", { session_id: "s", owner: "me", repo: "other", branch: "main" });
  assert.equal(forwarded[0].headers["x-mcp-workflows"], "1");
  assert.equal(forwarded[1].headers["x-mcp-workflows"], undefined);
});

test("Worker: a test call (x-mcp-test: 1) never gets workflow writes, even on a connection with workflows on", async () => {
  const env = await setup({ tier: "read-write", workflow_writes: "on" }); forwarded = [];
  await call(env, "commit_files", { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: ".github/workflows/a.yml", text: "x" }] }, { "x-mcp-test": "1" });
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].headers["x-mcp-workflows"], undefined, "test call: runner guards refuse as if off");
  await call(env, "commit_files", { owner: "me", repo: "app", branch: "main", message: "m", files: [{ path: ".github/workflows/a.yml", text: "x" }] });
  assert.equal(forwarded[1].headers["x-mcp-workflows"], "1", "the same call without the test header still may");
});
