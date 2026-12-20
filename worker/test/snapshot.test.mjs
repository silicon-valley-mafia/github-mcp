// TODO-6 #91: every profile / settings change is versioned in the private config repo. The Worker only starts the
// workflow "profiles - snapshot" (it does not know that repo); the workflow reads the state back via export_profiles.
import test from "node:test";
import { connectionRequest } from "./connection-request.mjs";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex, snapshotTick, requestSnapshot, SNAPSHOT_KEY } from "../src/admin.js";
import { keyId } from "../src/profiles.js";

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
let dispatched = [];
function mockFetch(status = 204) {
  dispatched = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/dispatches")) dispatched.push({ url: String(url), auth: init.headers.authorization, body: init.body });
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
const snapUrls = () => dispatched.filter((d) => /profiles-snapshot\.yml\/dispatches$/.test(d.url));

test("admin page save and reset each start profiles-snapshot.yml", async () => {
  const env = setup(); mockFetch();
  await control(env, { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT });
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  const cookie = (lg.r.headers.get("set-cookie") || "").split(";")[0];
  const id = await keyId(KEY);
  const s1 = await call(env, "/admin/api/connection", { body: await connectionRequest(env, { id, profile: { tier: "read-only" } }), cookie });
  assert.equal(s1.d.snapshot, "dispatched");
  const s2 = await call(env, "/admin/api/connection", { body: await connectionRequest(env, { id, reset: true }), cookie });
  assert.equal(s2.d.snapshot, "dispatched");
  assert.equal(snapUrls().length, 2);
  assert.match(snapUrls()[0].url, /\/repos\/o\/github-mcp\/actions\/workflows\/profiles-snapshot\.yml\/dispatches$/);
  assert.equal(snapUrls()[0].auth, "Bearer pat");
  assert.deepEqual(JSON.parse(snapUrls()[0].body), { ref: "main" }, "no profile data in the (public) dispatch");
  assert.equal(env.STATE.m.has(SNAPSHOT_KEY), false);
});

test("PROFILES_CONFIG import starts a snapshot", async () => {
  const env = setup(); mockFetch();
  const r = await control(env, { action: "import_profiles", config: { connections: { [await keyId(KEY)]: { tier: "read-write" } } } });
  assert.equal(r.d.snapshot, "dispatched");
  assert.equal(snapUrls().length, 1);
});

test("settings: only a real change is snapshotted (redeploys re-send the same values)", async () => {
  const env = setup(); mockFetch();
  assert.equal((await control(env, { action: "settings", values: { TOOL_LISTING: "compact" } })).d.snapshot, "dispatched");
  assert.equal((await control(env, { action: "settings", values: { TOOL_LISTING: "compact" } })).d.snapshot, "unchanged");
  assert.equal((await control(env, { action: "settings", values: { DEFAULT_TIER: "read-only", PROFILES: "", AUDIT: "", MCP_ALLOWED_ORIGINS: "" } })).d.snapshot, "dispatched");
  assert.equal((await control(env, { action: "settings", values: { AUDIT: "" } })).d.snapshot, "unchanged");
  assert.equal(snapUrls().length, 2);
});

test("export_profiles needs the runner key and returns profiles + settings values only", async () => {
  const env = setup(); mockFetch();
  await control(env, { action: "import_profiles", config: { connections: { [await keyId(KEY)]: { tier: "read-write", label: "copilot" } } } });
  await control(env, { action: "settings", values: { TOOL_LISTING: "prefix" } });
  assert.equal((await control(env, { action: "export_profiles" }, "wrong-key-wrong-key")).r.status, 401);
  const x = (await control(env, { action: "export_profiles" })).d;
  assert.equal(x.ok, true);
  assert.equal(x.profiles.connections[await keyId(KEY)].label, "copilot");
  assert.deepEqual(x.settings, { TOOL_LISTING: "prefix" });
  assert.ok(!JSON.stringify(x).includes(KEY), "never the client key itself");
});

test("dispatch refused: mark kept, retried by the cron, gives up after 288 tries", async () => {
  const env = setup(); mockFetch(500);
  assert.match(await requestSnapshot(env, "t"), /500/);
  assert.equal(JSON.parse(env.STATE.m.get(SNAPSHOT_KEY)).tries, 1);
  mockFetch(204);
  const c = { p: [], waitUntil(x) { this.p.push(x); } };
  await worker.scheduled({ cron: "*/5 * * * *" }, env, c);
  await Promise.all(c.p);
  assert.equal(snapUrls().length, 1);
  assert.equal(env.STATE.m.has(SNAPSHOT_KEY), false);
  assert.equal(await snapshotTick(env), "none");
  mockFetch(500);
  env.STATE.m.set(SNAPSHOT_KEY, JSON.stringify({ tries: 287 }));
  assert.match(await snapshotTick(env), /gave up/);
  assert.equal(env.STATE.m.has(SNAPSHOT_KEY), false);
});

test("PROFILE_SNAPSHOTS=off: nothing dispatched, stale mark dropped", async () => {
  const env = setup({ PROFILE_SNAPSHOTS: "off" }); mockFetch();
  assert.equal(await requestSnapshot(env, "t"), "off");
  env.STATE.m.set(SNAPSHOT_KEY, JSON.stringify({ tries: 0 }));
  assert.equal(await snapshotTick(env), "off");
  assert.equal(dispatched.length, 0);
  assert.equal(env.STATE.m.has(SNAPSHOT_KEY), false);
});

// 2026-12-11: token page + connect approvals are exported too, without any secret, and their saves start a snapshot.
test("export_profiles includes tokens (no token / sealed blob / hint) and connect approvals", async () => {
  const env = setup(); mockFetch();
  await env.STATE.put("extra_tokens", JSON.stringify({ version: 3, prefer_default: "mine", internal_token: "logs=reserve",
    repo_rules: [{ repo: "me/app", token: "reserve", only: false }], repo_rules_raw: "# note\nme/app = reserve",
    tokens: [{ name: "friend", enc: "SEALED-BLOB", iv: "IV-VALUE", hint: "ghp_\u2026wxyz", prefer: "this", account: "pal", expires: "never", added_at: "2026-12-01T00:00:00Z" }] }));
  await env.STATE.put("connect_app", JSON.stringify({ approved: { "191451492": { account: "account-xt", at: "2026-12-10T22:40:00Z" } } }));
  const x = (await control(env, { action: "export_profiles" })).d;
  assert.equal(x.ok, true);
  assert.deepEqual(x.tokens.tokens, [{ name: "friend", account: "pal", prefer: "this", expires: "never", added_at: "2026-12-01T00:00:00Z", use: "full", scope: [] }]);
  assert.equal(x.tokens.groups_text, "");
  assert.equal(x.tokens.repo_rules_text, "# note\nme/app = reserve");
  assert.equal(x.tokens.prefer_default, "mine");
  assert.deepEqual(x.connect.approved, [{ id: "191451492", account: "account-xt", at: "2026-12-10T22:40:00Z" }]);
  const all = JSON.stringify(x);
  for (const bad of ["SEALED-BLOB", "IV-VALUE", "wxyz", "\"enc\"", "\"hint\""]) assert.ok(!all.includes(bad), `leaked ${bad}`);
});

test("token-page and connect-App saves start profiles-snapshot.yml", async () => {
  const env = setup(); mockFetch();
  await control(env, { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT });
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  const cookie = (lg.r.headers.get("set-cookie") || "").split(";")[0];
  const before = snapUrls().length;
  const t = await call(env, "/admin/api/tokens", { body: { action: "default", prefer: "this" }, cookie });
  assert.equal(t.r.status, 200);
  assert.ok(t.d.snapshot, "token save reports a snapshot state");
  await env.STATE.put("connect_app_status", JSON.stringify({ at: "x", installations: [{ id: "42", account: "pal", type: "User" }] }));
  const c = await call(env, "/admin/api/connect", { body: { action: "approve", id: "42" }, cookie });
  assert.equal(c.r.status, 200);
  assert.ok(c.d.snapshot, "approval reports a snapshot state");
  assert.ok(snapUrls().length + (await env.STATE.get(SNAPSHOT_KEY, "json") ? 1 : 0) > before, "a snapshot was requested");
});
