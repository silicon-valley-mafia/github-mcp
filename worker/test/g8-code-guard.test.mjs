// G8 (owner yes 2026-12-14 + "swift control over the access in the event of an urgency"): runner/, scripts/, worker/
// of the server repository are guarded like workflow files for every tool (official ones too), and the admin page
// has a one-click "Lock code" that refuses workflow files and guarded code for EVERY connection.
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeProfile, checkCall, keyId, normCodeGuardSpec, parseCodeGuard, codeGuardOf, defaultCodeGuardSpec } from "../src/profiles.js";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { sha256hex } from "../src/admin.js";

const prof = (x = {}) => normalizeProfile({ tier: "read-write", ...x });
const push = (repo, path) => ({ owner: "o", repo, branch: "main", message: "m", files: [{ path, content: "x" }] });
const G = parseCodeGuard("o/github-mcp:runner,scripts,worker");

test("G8 spec: strict for saves, default from GH_REPO / CODE_GUARD, stored setting wins", () => {
  assert.equal(normCodeGuardSpec("o/github-mcp:runner, scripts/\nme/x"), "o/github-mcp:runner,scripts;me/x:runner,scripts,worker");
  assert.equal(normCodeGuardSpec("off"), "off");
  for (const bad of ["nope", "o/r:../x", "o/r:a b", "o/r:"]) assert.equal(normCodeGuardSpec(bad), undefined, bad);
  assert.equal(defaultCodeGuardSpec({ GH_REPO: "o/github-mcp" }), "o/github-mcp:runner,scripts,worker");
  assert.equal(defaultCodeGuardSpec({ GH_REPO: "o/github-mcp", CODE_GUARD: "off" }), "off");
  assert.deepEqual(codeGuardOf({ code_guard: { spec: "a/b:x", lock: true, since: "t" } }, { GH_REPO: "o/r" }), { spec: "a/b:x", lock: true, since: "t", custom: true });
  assert.equal(codeGuardOf(null, { GH_REPO: "o/r" }).lock, false);
});

test("G8 checkCall: guarded code needs workflow permission (official + own tools, github_api contents); others untouched", () => {
  for (const [tool, args] of [
    ["push_files", push("github-mcp", "runner/run.sh")],
    ["create_or_update_file", { owner: "o", repo: "github-mcp", branch: "main", path: "scripts/a.sh", content: "x", message: "m" }],
    ["commit_files", { owner: "o", repo: "github-mcp", branch: "main", message: "m", files: [{ path: "worker/src/x.js", text: "x" }] }],
    ["github_api", { method: "PUT", path: "/repos/o/github-mcp/contents/runner/run.sh", body: { message: "m", content: "eA==" } }],
  ]) {
    const v = checkCall(prof({ tier: "full" }), tool, args, Date.now(), { codeGuard: G });
    assert.deepEqual([v.ok, v.code], [false, "workflow_not_allowed"], tool);
    assert.match(v.reason, /server code, guarded like workflow files/, tool);
    assert.equal(checkCall(prof({ tier: "full", workflow_writes: "on" }), tool, args, Date.now(), { codeGuard: G }).ok, true, tool + " with workflows on");
  }
  assert.equal(checkCall(prof(), "push_files", push("other", "runner/run.sh"), Date.now(), { codeGuard: G }).ok, true, "other repository");
  assert.equal(checkCall(prof(), "push_files", push("github-mcp", "docs/a.md"), Date.now(), { codeGuard: G }).ok, true, "other folder");
  assert.equal(checkCall(prof(), "push_files", push("github-mcp", "runner/run.sh")).ok, true, "no guard given = old behaviour");
  const locked = checkCall(prof({ workflow_writes: "off" }), "push_files", push("github-mcp", ".github/workflows/a.yml"), Date.now(), { codeGuard: G, codeLocked: true });
  assert.deepEqual([locked.ok, locked.code], [false, "code_locked"]);
});

// ---------- through the Worker ----------
const KEY = "client-key-g8g8g8g8g8g8g8g8";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const TUNNEL = "https://g8-tunnel.trycloudflare.com";
const PASSCODE = "one-time-passcode-123456", SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
let forwarded = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url) === `${TUNNEL}/mcp`) {
    forwarded.push({ headers: init.headers });
    const m = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran" }], isError: false } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(null, { status: 204 });
};
async function setup(profile, codeGuard) {
  _resetMemory(); _resetSettings();
  const env = { MCP_KEY: KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "off", PROFILE_SNAPSHOTS: "off", ADMIN_MASTER_PASSWORD: MASTER };
  env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now(), caps: ["unwrap"] }));
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "x", connections: { [await keyId(KEY)]: profile }, ...(codeGuard ? { code_guard: codeGuard } : {}) }));
  return env;
}
const mcp = (env, name, args) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, "mcp-protocol-version": "2025-06-18", "x-mcp-code-guard": "off" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } }),
}), env, { waitUntil() {} });
async function admin(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://w.example.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil() {} });
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
async function loggedIn(env) {
  await admin(env, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  const lg = await admin(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  return (lg.r.headers.get("set-cookie") || "").split(";")[0];
}

test("G8 Worker: official write to runner/ refused before the runner; the runner gets the guard (never the client's header)", async () => {
  let env = await setup({ tier: "full" }); forwarded = [];
  let j = await (await mcp(env, "push_files", push("github-mcp", "runner/run.sh"))).json();
  assert.match(j.result.content[0].text, /^PERMISSION_DENIED \(workflow_not_allowed/);
  assert.equal(forwarded.length, 0);
  await mcp(env, "git_push", { session_id: "s", owner: "o", repo: "github-mcp", branch: "main" });
  assert.equal(forwarded[0].headers["x-mcp-code-guard"], "o/github-mcp:runner,scripts,worker", "default from GH_REPO, not the client's 'off'");
  env = await setup({ tier: "full", workflow_writes: "on" }); forwarded = [];
  j = await (await mcp(env, "push_files", push("github-mcp", "runner/run.sh"))).json();
  assert.equal(j.result.content[0].text, "ran", "allowed with workflow permission");
  assert.equal(forwarded[0].headers["x-mcp-workflows"], "1");
});

test("G8 Lock code: refuses workflows + guarded code even for a workflows-on connection; the runner gets no workflow flag", async () => {
  const env = await setup({ tier: "full", workflow_writes: "on" }, { lock: true, since: "t" }); forwarded = [];
  for (const path of ["runner/run.sh", ".github/workflows/a.yml"]) {
    const j = await (await mcp(env, "push_files", push("github-mcp", path))).json();
    assert.match(j.result.content[0].text, /^PERMISSION_DENIED \(code_locked.*Unlock code/s, path);
  }
  await mcp(env, "git_push", { session_id: "s", owner: "o", repo: "github-mcp", branch: "main" });
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].headers["x-mcp-workflows"], undefined, "locked: the runner's own guards refuse too");
  const ok = await (await mcp(env, "push_files", push("github-mcp", "docs/a.md"))).json();
  assert.equal(ok.result.content[0].text, "ran", "other files still work while locked");
});

test("G8 admin API: one click lock / unlock, set + default, off needs confirm, status shows it, page parses", async () => {
  const env = await setup({ tier: "full", workflow_writes: "on" });
  const cookie = await loggedIn(env);
  assert.equal((await admin(env, "/admin/api/codeguard", { body: { action: "lock" } })).r.status, 401, "needs a session");
  let { r, d } = await admin(env, "/admin/api/codeguard", { body: { action: "lock" }, cookie });
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(d.code_guard.lock, true);
  assert.equal((await admin(env, "/admin/api/codeguard", { body: { action: "lock" }, cookie })).r.status, 409);
  forwarded = [];
  let j = await (await mcp(env, "push_files", push("github-mcp", "scripts/x.sh"))).json();
  assert.match(j.result.content[0].text, /code_locked/, "applies to the next call");
  const st = (await admin(env, "/admin/api/status", { method: "GET", cookie })).d;
  assert.deepEqual([st.code_guard.lock, st.code_guard.default_spec], [true, "o/github-mcp:runner,scripts,worker"]);
  ({ r } = await admin(env, "/admin/api/codeguard", { body: { action: "unlock" }, cookie }));
  assert.equal(r.status, 200);
  j = await (await mcp(env, "push_files", push("github-mcp", "scripts/x.sh"))).json();
  assert.equal(j.result.content[0].text, "ran", "unlocked: workflows-on connection may write again");
  assert.equal((await admin(env, "/admin/api/codeguard", { body: { action: "set", spec: "o/r:../x" }, cookie })).r.status, 400);
  ({ r, d } = await admin(env, "/admin/api/codeguard", { body: { action: "set", spec: "o/github-mcp:runner;o/other:src" }, cookie }));
  assert.deepEqual([r.status, d.code_guard.spec, d.code_guard.custom], [200, "o/github-mcp:runner;o/other:src", true]);
  ({ r, d } = await admin(env, "/admin/api/codeguard", { body: { action: "set", spec: "off" }, cookie }));
  assert.deepEqual([r.status, d.code], [409, "confirm_off"]);
  ({ r, d } = await admin(env, "/admin/api/codeguard", { body: { action: "set", spec: null }, cookie }));
  assert.deepEqual([d.code_guard.spec, d.code_guard.custom], ["o/github-mcp:runner,scripts,worker", false]);
  const html = await (await worker.fetch(new Request("https://w.example.workers.dev/admin"), env, { waitUntil() {} })).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(js));
  for (const id of ["clock", "cgspec", "cgsave", "cgdef", "cgnote", "cgmsg"]) assert.ok(html.includes(`id="${id}"`), id);
});
