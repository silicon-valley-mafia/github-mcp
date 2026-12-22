// Agent review G15b (owner yes 2026-12-14): "Preview" before Restore = a dry run of restore_state that shows the
// per-connection diff and changes NOTHING (only the preview itself is stored for the admin page).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId } from "../src/profiles.js";
import { BACKUPS_KV, profileDiff } from "../src/backups.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const setup = () => { _resetMemory(); return { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER }; };
let calls = [];
function mockFetch() { calls = []; globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), method: init.method || "GET", body: init.body }); return new Response(null, { status: 204 }); }; }
const ctx = { waitUntil() {} };
async function call(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
const control = (env, body) => call(env, "/admin/control", { body, headers: { "x-runner-key": RUNNER_KEY } });
async function login(env) {
  await control(env, { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT });
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  return (lg.r.headers.get("set-cookie") || "").split(";")[0];
}
const fullBody = (id, dry) => ({ action: "restore_state", from: "save:one", parts: "profiles,settings,tokens,connect", dry_run: dry,
  profiles: { connections: { [id]: { tier: "read-write", label: "restored" }, ["b".repeat(16)]: { tier: "read-only", label: "newone" } }, presets: { mine: { tier: "read-only" } } },
  settings: { DEFAULT_TIER: "read-write" },
  tokens: { prefer_default: "this", tokens: [{ name: "friend", prefer: "mine" }, { name: "gone", prefer: "this" }] },
  connect: { approved: [{ id: "42", account: "pal" }] } });

test("G15b: dry_run restore changes nothing, returns + stores a per-connection diff", async () => {
  const env = setup(); mockFetch();
  const id = await keyId(KEY);
  await env.STATE.put("profiles", JSON.stringify({ connections: { [id]: { tier: "read-only", label: "live" } }, presets: {} }));
  await env.STATE.put("extra_tokens", JSON.stringify({ version: 1, prefer_default: "mine", tokens: [{ name: "friend", enc: "E", iv: "I", hint: "h", prefer: "default" }] }));
  await env.STATE.put("connect_app", JSON.stringify({ approved: { "1": { account: "old" } } }));
  await env.STATE.put('connect_app_status',JSON.stringify({installations:[{id:'42',account:'pal'}]}));
  const before = new Map(env.STATE.m);
  const r = await control(env, fullBody(id, true));
  assert.equal(r.r.status, 200, JSON.stringify(r.d));
  assert.equal(r.d.dry_run, true);
  // nothing live changed (only the backups KV with the preview)
  for (const [k, v] of before) if (k !== BACKUPS_KV) assert.equal(env.STATE.m.get(k), v, "unchanged: " + k);
  assert.equal(env.STATE.m.get("settings"), undefined, "settings not written");
  assert.equal(calls.filter((c) => c.method === "PATCH").length, 0, "no repo variable written");
  assert.equal(calls.filter((c) => /profiles-snapshot\.yml/.test(c.url)).length, 0, "no snapshot");
  const P = r.d.diff.profiles;
  assert.equal(P.in_backup, 2);
  assert.equal(P.changed, 2);
  assert.ok(P.connections[id].changes.some((x) => x.startsWith("tier: \"read-only\" -> \"read-write\"")), JSON.stringify(P.connections[id]));
  assert.ok(P.connections[id].widens && P.connections[id].widens.length, "widening marked");
  assert.equal(P.connections["b".repeat(16)].new, true);
  assert.ok(r.d.diff.settings.changes.some((x) => x.startsWith("DEFAULT_TIER")));
  assert.deepEqual(r.d.diff.tokens.missing, ["gone"]);
  assert.deepEqual(r.d.diff.connect, { added: ["pal"], removed: ["old"] });
  const bk = await env.STATE.get(BACKUPS_KV, "json");
  assert.equal(bk.preview.from, "save:one");
  assert.equal(bk.last, null, "a preview is not a restore result");
  // the real restore afterwards still works
  const real = await control(env, fullBody(id, false));
  assert.equal(real.r.status, 200);
  assert.equal((await env.STATE.get("profiles", "json")).connections[id].tier, "read-write");
});

test("G15b: unchanged connections are not listed; emergency stop shown", async () => {
  const env = setup(); mockFetch();
  const id = await keyId(KEY);
  const r0 = await control(env, { action: "restore_state", from: "latest", parts: "profiles", profiles: { connections: { [id]: { tier: "read-only", label: "same" } } } });
  assert.equal(r0.r.status, 200);
  const same = await control(env, { action: "restore_state", from: "latest", parts: "profiles", dry_run: true, profiles: { connections: { [id]: { tier: "read-only", label: "same" } } } });
  assert.equal(same.d.diff.profiles.changed, 0, JSON.stringify(same.d.diff.profiles));
  assert.deepEqual(same.d.diff.profiles.connections, {});
  const data = await env.STATE.get("profiles", "json");
  data.paused = { ids: [], at: "x" };
  await env.STATE.put("profiles", JSON.stringify(data));
  const r = await control(env, { action: "restore_state", from: "latest", parts: "profiles", dry_run: true, profiles: { connections: { [id]: { tier: "read-only", label: "same" } } } });
  // during a stop the restored connection would be held off: the preview says so
  assert.deepEqual(r.d.diff.profiles.connections[id].changes, ["enabled: true -> false"]);
  assert.match(r.d.diff.profiles.note, /emergency stop/);
});

test("G15b: admin API action preview dispatches op=preview; page has the Preview button + box", async () => {
  const env = setup(); mockFetch();
  const cookie = await login(env);
  const r = await call(env, "/admin/api/backups", { body: { action: "preview", from: "latest", parts: ["profiles"] }, cookie });
  assert.equal(r.r.status, 200, JSON.stringify(r.d));
  const d = calls.filter((c) => /profiles-backups\.yml\/dispatches$/.test(c.url));
  assert.deepEqual(JSON.parse(d[0].body).inputs, { op: "preview", arg: "latest", parts: "profiles" });
  assert.equal((await call(env, "/admin/api/backups", { body: { action: "preview", from: "bad" }, cookie })).r.status, 400);
  const page = await call(env, "/admin", { method: "GET", cookie });
  const html = await page.r.text();
  assert.match(html, /data-ba="preview"/);
  assert.match(html, /id="bprev"/);
  assert.match(html, /Restore exactly this/);
});

test("G15b: profileDiff lists only changed keys", () => {
  assert.deepEqual(profileDiff({ a: 1, b: 2 }, { a: 1, b: 3, c: 4 }), ["b: 2 -> 3", "c: (none) -> 4"]);
  assert.deepEqual(profileDiff({ a: 1 }, { a: 1 }), []);
});
