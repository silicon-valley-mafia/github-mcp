// Regression tests for the 2026-12-01 review findings (each one failed on Worker 0.5.0).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { checkCall, normalizeProfile, effectOf, filterTools, glob, pathsOf, keyId, loadProfiles } from "../src/profiles.js";

const P = (o) => normalizeProfile(o);
const ok = (v) => assert.equal(v.ok, true, JSON.stringify(v));
const denied = (v, code) => { assert.equal(v.ok, false, "expected a refusal"); if (code) assert.equal(v.code, code); };

// ---------- permission profiles ----------
test("copy_path: items[].to and items[].from are checked against protected paths", () => {
  const p = P({ tier: "read-write", deny_paths: ["secrets/*"] });
  denied(checkCall(p, "copy_path", { owner: "o", repo: "r", branch: "b", message: "m", items: [{ from: "a.txt", to: "secrets/x" }] }), "path_denied");
  denied(checkCall(p, "copy_path", { owner: "o", repo: "r", branch: "b", message: "m", items: [{ from: "secrets/x", to: "a.txt" }] }), "path_denied");
  ok(checkCall(p, "copy_path", { owner: "o", repo: "r", branch: "b", message: "m", items: [{ from: "a", to: "b" }] }));
});

test("concat_parts: target is checked", () => {
  const p = P({ tier: "read-write", deny_paths: [".github/*"] });
  denied(checkCall(p, "concat_parts", { owner: "o", repo: "r", branch: "b", message: "m", parts: ["p1"], target: ".github/x" }), "path_denied");
});

test("paths are canonicalised before matching (./, leading /, //, newline)", () => {
  const p = P({ tier: "read-write", deny_paths: [".github/workflows/*"] });
  for (const path of ["./.github/workflows/ci.yml", "/.github/workflows/ci.yml", ".github//workflows/ci.yml", ".github/workflows/ci.yml\n"]) {
    denied(checkCall(p, "create_or_update_file", { owner: "o", repo: "r", branch: "b", path }), "path_denied");
  }
  assert.deepEqual(pathsOf({ path: "././a//b/" }), ["a/b"]);
  assert.equal(glob("secrets/*", "secrets/a\nb"), true);
});

test("copy_path with delete_source is destructive (not allowed for read-write)", () => {
  assert.equal(effectOf("copy_path", { delete_source: true }), "destructive");
  denied(checkCall(P({ tier: "read-write" }), "copy_path", { owner: "o", repo: "r", branch: "b", items: [{ from: "a", to: "b" }], delete_source: true }), "tier_too_low");
});

test("method/action delete|remove is destructive for every tool", () => {
  assert.equal(effectOf("sub_issues", { method: "remove" }), "destructive");
  assert.equal(effectOf("actions_run_trigger", { method: "delete_workflow_run_logs" }), "destructive");
  assert.equal(effectOf("issue_write", { method: "create" }), "write");
});

test("repos list covers copy sources and new repository names", () => {
  const p = P({ tier: "read-write", repos: ["acme/app"] });
  denied(checkCall(p, "copy_path", { owner: "acme", repo: "app", branch: "b", items: [{ from: "a", to: "b" }], source_owner: "other", source_repo: "secret" }), "repo_not_allowed");
  ok(checkCall(p, "copy_path", { owner: "acme", repo: "app", branch: "b", items: [{ from: "a", to: "b" }] }));
  denied(checkCall(P({ tier: "full", repos: ["acme/app"] }), "create_repository", { name: "new-one", organization: "acme" }), "repo_not_allowed");
  denied(checkCall(P({ tier: "read-only", repos: ["acme/app-*"] }), "get_file_contents", { owner: "acme", repo: "app-1/../../victim" }), "repo_not_allowed");
});

test("write_branches: every branch field is checked; branch writers must name one; merge is refused", () => {
  const p = P({ tier: "full", write_branches: ["agent/*"] });
  denied(checkCall(p, "update_ref", { owner: "o", repo: "r", branch: "agent/x", ref: "refs/heads/main" }), "branch_not_allowed");
  denied(checkCall(p, "create_or_update_file", { owner: "o", repo: "r", path: "a" }), "branch_not_allowed");
  denied(checkCall(p, "merge_pull_request", { owner: "o", repo: "r", pullNumber: 1 }), "branch_not_allowed");
  ok(checkCall(p, "commit_files", { owner: "o", repo: "r", branch: "agent/x", files: [{ path: "a", text: "x" }] }));
  denied(checkCall(p, 'update_ref', {owner:'o', repo:'r', ref:'heads/agent/y'}), 'branch_not_allowed');
  ok(checkCall(p, 'update_ref', {owner:'o', repo:'r', ref:'agent/y'}));
  ok(checkCall(p, "issue_write", { owner: "o", repo: "r", method: "create", title: "t" }), "issues are not branch writes");
});

test("odd stored values fail closed: string lists, 'false', bad dates", () => {
  const p = P({ tier: "read-write", repos: "acme/app", deny_paths: ".github/*", enabled: "true" });
  assert.deepEqual(p.repos, ["acme/app"]);
  denied(checkCall(p, "get_file_contents", { owner: "x", repo: "y" }), "repo_not_allowed");
  for (const e of [false, "false", "FALSE", 0]) assert.equal(P({ enabled: e }).enabled, false, String(e));
  assert.equal(P({}).enabled, true);
  denied(checkCall(P({ tier: "full", expires_at: "garbage" }), "get_me", {}), "connection_expired");
});

test("a switched-off or expired connection sees no tools", () => {
  const tools = [{ name: "get_me" }];
  assert.deepEqual(filterTools(P({ enabled: false }), tools), []);
  assert.deepEqual(filterTools(P({ expires_at: "2000-01-01T00:00:00Z" }), tools), []);
  assert.equal(filterTools(P({}), tools).length, 1);
});

// ---------- Worker request path ----------
const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function setup(over = {}) {
  _resetMemory();
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "off", PROFILES: "off", TOOL_LISTING: "full", ...over };
  const waits = [];
  return { env, ctx: { waitUntil: (p) => waits.push(p) }, waits };
}
const calls = [];
function mockFetch(handler) { calls.length = 0; globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init); }; }
const rpc = (method, params, id = 1) => new Request("https://w.example.workers.dev/mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}` }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
});
const up = (env) => env.STATE.put("runner", JSON.stringify({ url: TUNNEL, run_id: "1", at: Date.now() }));
const text = async (r) => (await r.json()).result.content[0].text;

test("timeout on a write: OUTCOME_UNKNOWN (never 'nothing changed'); live runner is kept", async () => {
  const { env, ctx } = setup();
  await up(env);
  mockFetch((url) => {
    if (url.endsWith("/mcp")) { const e = new Error("t"); e.name = "TimeoutError"; throw e; }
    if (url.endsWith("/status")) return new Response("{}", { status: 200 });
    return new Response(null, { status: 204 });
  });
  const t = await text(await worker.fetch(rpc("tools/call", { name: "append_text", arguments: { owner: "o", repo: "r" } }), env, ctx));
  assert.match(t, /^OUTCOME_UNKNOWN/);
  assert.doesNotMatch(t, /Nothing was/);
  assert.ok(env.STATE.m.has("runner"), "runner kept");
  assert.equal(calls.filter((c) => c.url.includes("dispatches")).length, 0, "no second runner");
});

test("504 from the tunnel on a read: TIMEOUT (retryable); dead runner is forgotten", async () => {
  const { env, ctx, waits } = setup();
  await up(env);
  mockFetch((url) => {
    if (url.endsWith("/mcp")) return new Response("gateway timeout", { status: 504 });
    if (url.endsWith("/status")) throw new Error("down");
    return new Response(null, { status: 204 });
  });
  const t = await text(await worker.fetch(rpc("tools/call", { name: "get_me", arguments: {} }), env, ctx));
  assert.match(t, /^TIMEOUT \(retryable\)/);
  await Promise.all(waits);
  assert.ok(!env.STATE.m.has("runner"), "runner forgotten");
});

test("tunnel unreachable (530) still says RUNNER_STARTING", async () => {
  const { env, ctx } = setup();
  await up(env);
  mockFetch((url) => (url.endsWith("/mcp") ? new Response("", { status: 530 }) : new Response(null, { status: 204 })));
  assert.match(await text(await worker.fetch(rpc("tools/call", { name: "get_me", arguments: {} }), env, ctx)), /RUNNER_STARTING/);
});

test("wake: network error is a clear error (not 500) and does not block the next wake", async () => {
  const { env, ctx } = setup();
  mockFetch(() => { throw new Error("network down"); });
  let r = await worker.fetch(rpc("tools/call", { name: "get_me", arguments: {} }), env, ctx);
  assert.equal(r.status, 200);
  assert.match(await text(r), /could not reach GitHub/);
  mockFetch(() => new Response(null, { status: 204 }));
  r = await worker.fetch(rpc("tools/call", { name: "get_me", arguments: {} }), env, ctx);
  assert.equal(calls.filter((c) => c.url.includes("dispatches")).length, 1, "second attempt dispatches");
});

test("register refuses api.trycloudflare.com and non-quick-tunnel names", async () => {
  const { env, ctx } = setup();
  for (const url of ["https://api.trycloudflare.com", "https://single.trycloudflare.com"]) {
    const r = await worker.fetch(new Request('https://w.example.workers.dev/runner/register', {method:'POST', headers:{'x-runner-key':RUNNER_KEY,'content-type':'application/json'},body:JSON.stringify({url,run_id:'7'})}),env,ctx);
    assert.equal(r.status, 400, url);
  }
  const r = await worker.fetch(new Request('https://w.example.workers.dev/runner/register', {method:'POST', headers:{'x-runner-key':RUNNER_KEY,'content-type':'application/json'},body:JSON.stringify({url:TUNNEL,run_id:'7'})}),env,ctx);
  assert.equal(r.status, 200);
});

test("null id is rejected; a missing id is a notification", async () => {
  const { env, ctx } = setup();
  const mk = (body) => new Request("https://w.example.workers.dev/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}` }, body });
  let r = await worker.fetch(mk('{"jsonrpc":"2.0","id":null,"method":"tools/list"}'), env, ctx);
  assert.equal(r.status, 400);
  r = await worker.fetch(mk('{"jsonrpc":"2.0","method":"notifications/initialized"}'), env, ctx);
  assert.equal(r.status, 202);
});

test("tools/list is sorted by name", async () => {
  const { env, ctx } = setup();
  await env.STATE.put("tools", JSON.stringify({ hash: "x", tools: [{ name: "zeta" }, { name: "alpha" }] }));
  const j = await (await worker.fetch(rpc("tools/list"), env, ctx)).json();
  assert.deepEqual(j.result.tools.map((t) => t.name), ["alpha", "wake_runner", "zeta"]);
});

test("/health: anonymous and clients get runner state; runner gets configuration", async () => {
  const { env, ctx } = setup();
  let j = await (await worker.fetch(new Request("https://w.example.workers.dev/health"), env, ctx)).json();
  // runner_b (#95): run.sh of a layer-B runner checks it before starting; it is only up / starting / sleeping.
  assert.deepEqual(Object.keys(j).sort(), ["name", "ok", "runner", "runner_b", "version"]);
  j = await (await worker.fetch(new Request("https://w.example.workers.dev/health", { headers: { "x-runner-key": RUNNER_KEY } }), env, ctx)).json();
  assert.equal(j.configured.kv, true);
  const basic = await (await worker.fetch(new Request("https://w.example.workers.dev/health", {headers:{authorization:`Bearer ${MCP_KEY}`}}),env,ctx)).json();
  assert.deepEqual(Object.keys(basic).sort(), ["name","ok","runner","runner_b","version"]);
});

test("import before the first call: unlisted existing keys are seeded once, listed ones keep the imported tier", async () => {
  const other = "other-key-cccccccccccccccc";
  const { env, ctx } = setup({ MCP_KEY: `${MCP_KEY},${other}`, PROFILES: "on" });
  const id = await keyId(MCP_KEY);
  const r = await worker.fetch(new Request("https://w.example.workers.dev/admin/control", { method: "POST", headers: { "x-runner-key": RUNNER_KEY, "content-type": "application/json" }, body: JSON.stringify({ action: "import_profiles", config: { connections: { [id]: { tier: "read-only" } } } }) }), env, ctx);
  assert.equal((await r.json()).ok, true);
  const data = await loadProfiles(env);
  assert.ok(data.seeded, "seeded during import");
  assert.equal(data.connections[id].tier, "read-only", "import wins for the listed key");
  assert.equal(data.connections[await keyId(other)].tier, "full", "unlisted existing key seeded");
  // the first tools/call must not re-seed / raise the imported key
  await worker.fetch(rpc("tools/list"), env, ctx);
  assert.equal((await loadProfiles(env)).connections[id].tier, "read-only");
});
