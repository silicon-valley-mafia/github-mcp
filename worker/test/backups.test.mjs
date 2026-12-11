// Owner request 2026-12-11: named saves + restore from the private config repo (backups.js, profiles-backups.yml).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId } from "../src/profiles.js";
import { parseFrom, parseParts, validSaveName, BACKUPS_KV } from "../src/backups.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const setup = (extra = {}) => { _resetMemory(); return { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, ...extra }; };
let calls = [];
function mockFetch(status = 204) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", body: init.body });
    if (String(url).includes("/actions/variables/") && init.method === "PATCH") return new Response(null, { status: 204 });
    return new Response(null, { status });
  };
}
const ctx = { waitUntil() {} };
async function call(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
const control = (env, body, key = RUNNER_KEY) => call(env, "/admin/control", { body, headers: { "x-runner-key": key } });
async function login(env) {
  await control(env, { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT });
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  return (lg.r.headers.get("set-cookie") || "").split(";")[0];
}
const backupDispatches = () => calls.filter((c) => /profiles-backups\.yml\/dispatches$/.test(c.url));

test("parsers: save names, restore sources, parts", () => {
  assert.ok(validSaveName("before-cleanup_2026.12"));
  for (const bad of ["", ".hidden", "a/b", "a..b", "x".repeat(41), "a b", "-x"]) assert.equal(validSaveName(bad), false, bad);
  assert.equal(parseFrom("latest"), "latest");
  assert.equal(parseFrom("save:mine"), "save:mine");
  assert.equal(parseFrom("save:../x"), null);
  assert.equal(parseFrom("commit:" + "a".repeat(40)), "commit:" + "a".repeat(40));
  assert.equal(parseFrom("commit:abc"), null);
  assert.deepEqual(parseParts("tokens, profiles"), { parts: ["profiles", "tokens"], bad: [] });
  assert.deepEqual(parseParts(["x"]).bad, ["x"]);
});

test("admin API: save / delete / restore / refresh start profiles-backups.yml with no data", async () => {
  const env = setup(); mockFetch();
  const cookie = await login(env);
  const g = await call(env, "/admin/api/backups", { method: "GET", cookie });
  assert.equal(g.r.status, 200);
  assert.deepEqual(g.d.saves, []);
  const s = await call(env, "/admin/api/backups", { body: { action: "save", name: "before-cleanup" }, cookie });
  assert.equal(s.r.status, 200, JSON.stringify(s.d));
  assert.equal(s.d.pending.op, "save");
  const d1 = backupDispatches();
  assert.equal(d1.length, 1);
  assert.deepEqual(JSON.parse(d1[0].body), { ref: "main", inputs: { op: "save", arg: "before-cleanup", parts: "profiles,settings,tokens,connect" } });
  const bad = await call(env, "/admin/api/backups", { body: { action: "save", name: "../x" }, cookie });
  assert.equal(bad.r.status, 400);
  const r = await call(env, "/admin/api/backups", { body: { action: "restore", from: "commit:" + "b".repeat(40), parts: ["tokens"] }, cookie });
  assert.equal(r.r.status, 200, JSON.stringify(r.d));
  assert.deepEqual(JSON.parse(backupDispatches()[1].body).inputs, { op: "restore", arg: "commit:" + "b".repeat(40), parts: "tokens" });
  const none = await call(env, "/admin/api/backups", { body: { action: "restore", from: "latest", parts: [] }, cookie });
  assert.equal(none.r.status, 400);
  const del = await call(env, "/admin/api/backups", { body: { action: "delete", name: "nope" }, cookie });
  assert.equal(del.r.status, 404);
  const f = await call(env, "/admin/api/backups", { body: { action: "refresh" }, cookie });
  assert.equal(f.r.status, 200);
  assert.equal(JSON.parse(backupDispatches()[2].body).inputs.op, "catalog");
  // not logged in -> refused
  const anon = await call(env, "/admin/api/backups", { body: { action: "refresh" } });
  assert.equal(anon.r.status, 401);
});

test("catalog from the workflow is stored and shown; an existing name needs overwrite", async () => {
  const env = setup(); mockFetch();
  const cookie = await login(env);
  const sha = "c".repeat(40);
  const c = await control(env, { action: "backups_catalog", saves: [{ name: "one", at: "2026-12-11T10:00:00Z", connections: 3 }, { name: "../bad" }],
    versions: [{ sha, at: "2026-12-11T09:00:00Z", message: "profiles snapshot" }, { sha: "zz" }], result: { op: "save", arg: "one", ok: true, detail: "saved as one" } });
  assert.equal(c.r.status, 200);
  const g = await call(env, "/admin/api/backups", { method: "GET", cookie });
  assert.deepEqual(g.d.saves, [{ name: "one", at: "2026-12-11T10:00:00Z", connections: 3 }]);
  assert.deepEqual(g.d.versions.map((v) => v.sha), [sha]);
  assert.equal(g.d.last.detail, "saved as one");
  const dup = await call(env, "/admin/api/backups", { body: { action: "save", name: "one" }, cookie });
  assert.equal(dup.r.status, 409);
  const ow = await call(env, "/admin/api/backups", { body: { action: "save", name: "one", overwrite: true }, cookie });
  assert.equal(ow.r.status, 200);
  const del = await call(env, "/admin/api/backups", { body: { action: "delete", name: "one" }, cookie });
  assert.equal(del.r.status, 200);
  // runner key required
  assert.equal((await control(env, { action: "backups_catalog", saves: [] }, "wrong-key-wrong-key-xx")).r.status, 401);
});

test("restore_state applies profiles, settings (+ repo variable), tokens and connect approvals", async () => {
  const env = setup(); mockFetch();
  const id = await keyId(KEY);
  await env.STATE.put("extra_tokens", JSON.stringify({ version: 1, prefer_default: "mine", tokens: [{ name: "friend", enc: "E", iv: "I", hint: "h", prefer: "default", account: "pal" }] }));
  await env.STATE.put("connect_app", JSON.stringify({ approved: { "1": { account: "old", at: "x" } } }));
  const body = { action: "restore_state", from: "save:one", parts: "profiles,settings,tokens,connect",
    profiles: { connections: { [id]: { tier: "read-write", label: "restored" } }, presets: { mine: { tier: "read-only" } } },
    settings: { DEFAULT_TIER: "read-write", NOT_A_SETTING: "x" },
    tokens: { prefer_default: "this", internal_token: "logs=user", repo_rules_text: "me/app = reserve", tokens: [{ name: "friend", prefer: "mine" }, { name: "gone", prefer: "this" }] },
    connect: { approved: [{ id: "42", account: "pal", at: "2026-12-10T00:00:00Z" }, { id: "bad", account: "x" }] } };
  const r = await control(env, body);
  assert.equal(r.r.status, 200, JSON.stringify(r.d));
  assert.equal(r.d.ok, true);
  assert.deepEqual(r.d.parts, ["profiles", "settings", "tokens", "connect"]);
  const prof = await env.STATE.get("profiles", "json");
  assert.equal(prof.connections[id].tier, "read-write");
  assert.equal(prof.connections[id].label, "restored");
  assert.deepEqual(Object.keys(prof.presets), ["mine"]);
  assert.ok(Array.isArray(prof.history[id]) && /before restore/.test(prof.history[id][0].reason), "undo entry kept");
  const st = await env.STATE.get("settings", "json");
  assert.equal(st.values.DEFAULT_TIER, "read-write");
  assert.ok(calls.some((c) => c.method === "PATCH" && /\/actions\/variables\/DEFAULT_TIER$/.test(c.url)), "repo variable written");
  const ex = await env.STATE.get("extra_tokens", "json");
  assert.equal(ex.prefer_default, "this");
  assert.match(ex.internal_token, /logs=user/);
  assert.equal(ex.repo_rules.length, 1);
  assert.equal(ex.tokens[0].prefer, "mine");
  assert.equal(ex.tokens[0].enc, "E", "the sealed token is untouched");
  assert.ok(r.d.problems.some((p) => p.includes("gone")), "missing token reported");
  const ca = await env.STATE.get("connect_app", "json");
  assert.deepEqual(Object.keys(ca.approved), ["42"]);
  const bk = await env.STATE.get(BACKUPS_KV, "json");
  assert.equal(bk.last.op, "restore");
  assert.equal(bk.last.arg, "save:one");
  // a snapshot of the restored state is requested
  assert.ok(calls.some((c) => /profiles-snapshot\.yml\/dispatches$/.test(c.url)));
});

test("restore_state with only some parts leaves the others alone; bad input refused", async () => {
  const env = setup(); mockFetch();
  await env.STATE.put("connect_app", JSON.stringify({ approved: { "7": { account: "keep", at: "x" } } }));
  const r = await control(env, { action: "restore_state", from: "latest", parts: "tokens", tokens: { prefer_default: "this" }, connect: { approved: [] } });
  assert.equal(r.r.status, 200, JSON.stringify(r.d));
  assert.deepEqual(Object.keys((await env.STATE.get("connect_app", "json")).approved), ["7"]);
  assert.equal((await control(env, { action: "restore_state", from: "nope", parts: "tokens" })).r.status, 400);
  assert.equal((await control(env, { action: "restore_state", from: "latest", parts: "" })).r.status, 400);
  assert.equal((await control(env, { action: "restore_state", from: "latest" }, "wrong-key-wrong-key-xx")).r.status, 401);
});
