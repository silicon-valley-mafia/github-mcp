// Admin rebuild Phase 0 (2026-12-16): the contract of every /admin/api route, pinned before the page is rebuilt.
// Pins status codes and response KEYS (never wording) so the new page (/admin/next) and the classic page can share the
// same API, and a server change that would break either page fails here first. GitHub is stubbed (every call 404).
import test from "node:test";
import { connectionRequest } from "./connection-request.mjs";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const ctx = { waitUntil() {} };
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
async function raw(env, path, { method = "POST", body, cookie, hdr = true } = {}) {
  const h = {};
  if (body !== undefined) { h["content-type"] = "application/json"; if (hdr) h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { s: r.status, d };
}
async function setup() {
  _resetMemory();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off" };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  return { env, cookie: (lg.headers.get("set-cookie") || "").split(";")[0] };
}
const realFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });

// GET routes: 200 for the owner and at least these keys (more keys may be added - additive only).
const GET = {
  state: ["code_guard", "default_tier", "enabled_at", "expires_at", "listed", "log", "master_password_set", "mode", "mode_source", "paused", "presets", "profiles_enforced", "rows", "tiers"],
  suggest: ["api", "branches", "paths", "repos", "tokens", "tools", "workflows"],
  "runner-settings": ["settings"],
  repos: ["choices", "settings"],
  fullapp: ["apps", "cfg", "connections", "count", "permissions", "risks"],
  tokens: ["groups", "max", "prefer_default", "repo_rules", "runner", "tokens"],
  backups: ["last", "max_saves", "saves", "versions"],
  connect: ["installations"],
  tests: ["suites"],
  status: ["alerts", "at", "code_guard", "paused", "rerun_dropped", "status"],
  events: ["cfg", "identities", "last", "outbox", "weeks"],
};
const POST = ["listed", "runner-settings", "repos", "connection", "fullapp", "tokens", "backups", "connect", "timer", "mode", "tests", "test", "presets", "wake", "handover", "codeguard", "stop", "events"];

test("contract: every /admin/api route answers 401 without a session (never 200, never 404 while the page is on)", async () => {
  const { env } = await setup();
  for (const g of [...Object.keys(GET), "usage?days=7"]) assert.equal((await raw(env, "/admin/api/" + g, { method: "GET" })).s, 401, "GET " + g);
  for (const p of POST) assert.equal((await raw(env, "/admin/api/" + p, { body: {} })).s, 401, "POST " + p);
});

test("contract: every POST needs x-admin: 1 + JSON (CSRF guard) -> 400 without it, even with a valid session", async () => {
  const { env, cookie } = await setup();
  for (const p of POST) assert.equal((await raw(env, "/admin/api/" + p, { body: {}, cookie, hdr: false })).s, 400, "POST " + p);
});

test("contract: GET routes - 200 + their keys", async () => {
  const { env, cookie } = await setup();
  for (const [g, keys] of Object.entries(GET)) {
    const { s, d } = await raw(env, "/admin/api/" + g, { method: "GET", cookie });
    assert.equal(s, 200, "GET " + g);
    for (const k of keys) assert.ok(d && k in d, `GET ${g}: key ${k} (got ${Object.keys(d || {}).join(",")})`);
  }
  const u = await raw(env, "/admin/api/usage?days=7", { method: "GET", cookie });
  assert.equal(u.s, 200);
  assert.ok("asleep" in u.d || "enabled" in u.d, "usage: asleep (no runner) or enabled");
});

test("contract: GET routes never change stored profiles or settings", async () => {
  const { env, cookie } = await setup();
  const snap = () => JSON.stringify([...env.STATE.m.entries()].filter(([k]) => k !== "admin" && !k.startsWith("suggest") && !k.startsWith("cache")).sort());
  await raw(env, "/admin/api/state", { method: "GET", cookie }); // the first read seeds existing keys once (by design)
  const before = snap();
  for (const g of Object.keys(GET)) await raw(env, "/admin/api/" + g, { method: "GET", cookie });
  assert.equal(snap(), before);
});

test("contract: an unknown action / empty body is a 400 {error}, never a silent change", async () => {
  const { env, cookie } = await setup();
  await raw(env, "/admin/api/state", { method: "GET", cookie }); // one-time seed
  const before = JSON.stringify([...env.STATE.m.entries()].filter(([k]) => k !== "admin").sort());
  for (const p of POST.filter((x) => x !== "wake")) {
    const { s, d } = await raw(env, "/admin/api/" + p, { body: { action: "__nope__" }, cookie });
    assert.equal(s, 400, `POST ${p}: ${JSON.stringify(d)}`);
    assert.equal(typeof d.error, "string", "POST " + p + ": error key");
  }
  assert.equal(JSON.stringify([...env.STATE.m.entries()].filter(([k]) => k !== "admin").sort()), before, "nothing stored changed");
});

test("Phase 0 fix: listed without value and timer without minutes are refused (they used to reset / clear)", async () => {
  const { env, cookie } = await setup();
  await raw(env, "/admin/api/timer", { body: { minutes: 60 }, cookie });
  const t = await raw(env, "/admin/api/timer", { body: {}, cookie });
  assert.equal(t.s, 400);
  assert.ok((await raw(env, "/admin/api/state", { method: "GET", cookie })).d.expires_at, "timer kept");
  assert.equal((await raw(env, "/admin/api/listed", { body: {}, cookie })).s, 400);
  // the page's real calls still work
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: null }, cookie })).s, 200);
  assert.equal((await raw(env, "/admin/api/listed", { body: { value: "" }, cookie })).s, 200);
});

// Owner 2026-12-16 (Q2): admin-page changes must never interrupt live work. Everyday saves must not touch the runner
// record, start / cancel any workflow, end the owner's session or change another connection.
test("no-interrupt: everyday admin saves leave the runner, workflows, sessions and other connections alone", async () => {
  const { env, cookie } = await setup();
  const calls = [];
  globalThis.fetch = async (u, init = {}) => { calls.push((init.method || "GET") + " " + String(u)); return new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); };
  const runner = JSON.stringify({ url: "https://runner.example", gen: 7, since: new Date().toISOString() });
  env.STATE.m.set("runner", runner); env.STATE.m.set("runner_b", runner);
  const st = (await raw(env, "/admin/api/state", { method: "GET", cookie })).d;
  const id = st.rows[0].id;
  const other = "fedcba9876543210";
  const prof = JSON.parse(env.STATE.m.get("profiles"));
  prof.connections[other] = { ...prof.connections[id], label: "another agent, busy" };
  env.STATE.m.set("profiles", JSON.stringify(prof));
  const otherBefore = JSON.stringify(prof.connections[other]);
  const base = (await raw(env, "/admin/api/state", { method: "GET", cookie })).d.rows.find((r) => r.id === id).profile;
  const saves = [
    ["connection", await connectionRequest(env, { id, profile: { ...base, tier: "read-only" }, base })],
    ["connection", await connectionRequest(env, { id, profile: { ...base, tier: "read-only", enabled: false }, base: { ...base, tier: "read-only" } })],
    ["timer", { minutes: 120 }],
    ["timer", { minutes: null }],
    ["fullapp", { action: "set", on: false }],
  ];
  for (const [p, b] of saves) { const r = await raw(env, "/admin/api/" + p, { body: b, cookie }); assert.equal(r.s, 200, `${p}: ${JSON.stringify(r.d)}`); }
  assert.equal(env.STATE.m.get("runner"), runner, "runner A record untouched");
  assert.equal(env.STATE.m.get("runner_b"), runner, "runner B record untouched");
  assert.deepEqual(calls.filter((c) => /dispatches|\/cancel|force-cancel|\/rerun/.test(c)), [], "no workflow started or cancelled");
  assert.equal(JSON.stringify(JSON.parse(env.STATE.m.get("profiles")).connections[other]), otherBefore, "other connection unchanged");
  assert.equal((await raw(env, "/admin/api/state", { method: "GET", cookie })).s, 200, "owner still logged in");
});

test("Phase 0b fix (gaOA01 R8): repos without value and connection without profile are refused, stored values kept", async () => {
  const { env, cookie } = await setup();
  const st = (await raw(env, "/admin/api/state", { method: "GET", cookie })).d;
  const id = st.rows[0].id;
  const base = st.rows[0].profile;
  assert.equal((await raw(env, "/admin/api/connection", { body: await connectionRequest(env, { id, profile: { ...base, tier: "read-only", calls_per_minute: 7 }, base }), cookie })).s, 200);
  const before = env.STATE.m.get("profiles");
  const r = await raw(env, "/admin/api/connection", { body: await connectionRequest(env, { id }), cookie });
  assert.equal(r.s, 400);
  assert.match(r.d.error, /reset: true/);
  assert.equal(env.STATE.m.get("profiles"), before, "stored profile unchanged");
  assert.equal((await raw(env, "/admin/api/repos", { body: { name: "AUDIT_LOG_REPO" }, cookie })).s, 400);
});

test("contract: an events config save without action, on or repo is refused, the stored settings are kept", async () => {
  const { env, cookie } = await setup();
  const ok = await raw(env, "/admin/api/events", { body: { action: "config", on: false, repo: "o/config" }, cookie });
  assert.equal(ok.s, 200);
  assert.deepEqual(Object.keys(ok.d).sort(), ["cfg", "ok"]);
  assert.deepEqual(Object.keys(ok.d.cfg).sort(), ["branch", "identity", "on", "repo", "rev"]);
  const before = env.STATE.m.get("events_cfg");
  for (const b of [{}, { on: true, repo: "o/config" }, { action: "config", repo: "o/config" }, { action: "config", on: true }, { action: "config", on: true, repo: "" }]) {
    const r = await raw(env, "/admin/api/events", { body: b, cookie });
    assert.equal(r.s, 400, JSON.stringify(b));
    assert.equal(typeof r.d.error, "string");
  }
  assert.equal(env.STATE.m.get("events_cfg"), before, "stored settings unchanged");
  assert.equal((await raw(env, "/admin/api/events?path=nope", { method: "GET", cookie })).s, 400);
});

test("contract: wake is idempotent and always 200 {ok}", async () => {
  const { env, cookie } = await setup();
  for (let i = 0; i < 2; i++) { const { s, d } = await raw(env, "/admin/api/wake", { body: {}, cookie }); assert.equal(s, 200); assert.equal(d.ok, true); }
});

test("contract: page off -> every admin route looks missing (404)", async () => {
  _resetMemory();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", STATE: kv() };
  for (const g of Object.keys(GET)) assert.equal((await raw(env, "/admin/api/" + g, { method: "GET" })).s, 404);
  assert.equal((await raw(env, "/admin", { method: "GET" })).s, 404);
});
