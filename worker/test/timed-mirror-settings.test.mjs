// Timed access 3d, review item 1 (gaOA01 2026-12-17): the settings API with the mirror NOT "on" is the API of main
// 63d99057 - same GET body, same runner refusal, exact unknown-setting error extended by the three quota keys, same POST answer and stored
// document. TIMED_SHADOW_RECONCILE_BATCH exists only while the mirror is on, and then its validated value goes
// save -> KV settings -> the scheduled (cron) reconcile.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { RUNNER_SETTINGS, RUNNER_SETTING_NAMES, WORKER_SCOPED_SETTINGS } from "../src/runner-settings.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
const BATCH = "TIMED_SHADOW_RECONCILE_BATCH";

// ---- what main 63d99057 answers (taken from that commit, not from the code under test) ----
const BASE_NAMES = ["UPLOAD_IDLE_MS", "UPLOAD_MAX_OPEN", "UPLOAD_MAX_TOTAL_MB", "UPLOAD_MIN_FREE_MB", "MEM_REFUSE_PCT", "MAX_MINUTES", "HANDOVER_MINUTES", "TOKEN_RESERVE_SWITCH_AT",
  "MCP_MAX_BODY_MB", "RUNNER_STUCK_MIN", "MEM_RESTART_PCT", "AUDIT_FLUSH_MS", "AUDIT_FLUSH_AT", "AUDIT_MAX_BUFFER", "HEARTBEAT_MIN", "LIVE_LOG_EVERY_MIN", "LIVE_LOG_MAX_KB", "LOG_KEEP_EVERY_MIN",
  "LOG_KEEP_RECENT", "LOG_KEEP_MAX_PER_SWEEP", "STORAGE_EVERY_MIN", "STORAGE_WARN_MB", "STORAGE_FULL_MB", "HEALTH_CHECK_DAYS", "QUEUE_SHARE_MAX"];
const BASE_RULE_NAMES = ["DEFAULT_TIER", "PROFILES", "AUDIT", "TOOL_LISTING", "RUNNER_LAYOUT", "MCP_ALLOWED_ORIGINS", "LISTED_TOOLS", "MCP_MAX_BODY_MB", "RUNNER_STUCK_MIN", "OAUTH",
  "cf_quota_saver", "cf_quota_saver_percent", "cf_quota_alert_percents",
  "admin_stop_commands", "admin_stop_code", "admin_session_minutes", "QUEUE_SHARE_MAX", "ADMIN_UI"];
// sha256 of the GET /admin/api/runner-settings body of 63d99057 with no repo variable set (computed from that commit's
// runner-settings.js with the route's own expression)
// Verify the one appended row separately; keep the historic digest for every preceding byte.
function beforeQueueShare(text) {
  const row = {name:'QUEUE_SHARE_MAX',value:'',default:50,lo:1,hi:100,unit:'%',
    help:'With QUEUE on, the maximum percentage of waiting places one connection can use (rounded up). Changes affect new admissions only.',
    scope:'worker',off_ok:false,group:''};
  const suffix = ',' + JSON.stringify(row) + ']}';
  assert.ok(text.endsWith(suffix));
  return text.slice(0,-suffix.length) + ']}';
}
const BASE_GET_SHA256 = "cea0b321da0e8167eae5065010aaa096aec5202fe36a2df0b19f837cef36eeb6";
const BASE_UNKNOWN_RUNNER = `${BATCH}: not a runner setting (known: ${BASE_NAMES.join(", ")})`;
const BASE_UNKNOWN_SETTING = `unknown setting ${BATCH} (allowed: ${BASE_RULE_NAMES.join(", ")})`;
const BASE_POST_NOTE = "runner settings: the runner reads these when it starts (a running runner keeps its old values until it stops or is restarted); Worker settings (scope worker) apply at once";

function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); },
    async list({ prefix = "" } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
}
const setup = (extra = {}) => { _resetMemory(); _resetSettings(); repoVars = {}; calls = []; return { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", STATE: kv(), ...extra }; };
let calls = [];
let repoVars = {};
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), method = init.method || "GET";
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ url: u, method, body });
  if (u.includes("/actions/variables")) {
    if (method === "GET") return new Response(JSON.stringify({ total_count: Object.keys(repoVars).length, variables: Object.entries(repoVars).map(([name, value]) => ({ name, value })) }), { status: 200 });
    const name = u.split("/actions/variables")[1].replace(/^\//, "") || (body && body.name);
    if (method === "DELETE") { if (!(name in repoVars)) return new Response(null, { status: 404 }); delete repoVars[name]; return new Response(null, { status: 204 }); }
    if (method === "PATCH") { if (!(name in repoVars)) return new Response(null, { status: 404 }); repoVars[name] = body.value; return new Response(null, { status: 204 }); }
    if (method === "POST") { repoVars[body.name] = body.value; return new Response(null, { status: 201 }); }
  }
  return new Response(null, { status: 204 });
};
const writes = () => calls.filter((c) => c.url.includes("/actions/variables") && c.method !== "GET");
const ctxOf = () => { const jobs = []; return { jobs, waitUntil: (p) => { jobs.push(Promise.resolve(p)); } }; };
async function call(env, ctx, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await r.text();
  let d = null; try { d = JSON.parse(text); } catch {}
  return { status: r.status, type: r.headers.get("content-type"), cache: r.headers.get("cache-control"), text, d };
}
async function loggedIn(env, ctx) {
  await call(env, ctx, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  const r = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  return (r.headers.get("set-cookie") || "").split(";")[0];
}
// the TIMED_SHADOW namespace: every read of it is recorded; seeds / listings are logged
function shadow() {
  const log = [], touched = [];
  const stub = { async command(c) { log.push(c); return c.type === "active_connections" ? { ok: true, ids: [] } : { ok: true }; } };
  const ns = new Proxy({ idFromName: (n) => "id:" + n, get: () => stub }, { get(t, k, r) { touched.push(String(k)); return Reflect.get(t, k, r); } });
  return { ns, log, touched };
}
const norm = (s) => String(s).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<iso>");

// the settings routes, in one fixed order; returns every answer plus what was stored / written
async function settingsFlow(env) {
  const ctx = ctxOf();
  const cookie = await loggedIn(env, ctx);
  const out = {};
  out.get = await call(env, ctx, "/admin/api/runner-settings", { method: "GET", cookie });
  out.postUnknown = await call(env, ctx, "/admin/api/runner-settings", { body: { values: { [BATCH]: "120" } }, cookie });
  out.writesAfterUnknown = writes().length;
  out.controlUnknown = await call(env, ctx, "/admin/control", { body: { action: "settings", values: { [BATCH]: "120" } }, headers: { "x-runner-key": RUNNER_KEY } });
  out.settingsAfterUnknown = env.STATE.m.get("settings");
  out.post = await call(env, ctx, "/admin/api/runner-settings", { body: { values: { MCP_MAX_BODY_MB: "12", UPLOAD_MAX_OPEN: "500" } }, cookie });
  out.stored = norm(env.STATE.m.get("settings"));
  out.vars = JSON.stringify(repoVars);
  out.control = await call(env, ctx, "/admin/control", { body: { action: "settings", values: { DEFAULT_TIER: "read-only" }, source: "workflow" }, headers: { "x-runner-key": RUNNER_KEY } });
  out.stored2 = norm(env.STATE.m.get("settings"));
  await Promise.allSettled(ctx.jobs);
  return out;
}

test("item 1: the code under test still has exactly main's runner settings and rules (no timed row in the shared tables)", () => {
  assert.deepEqual(RUNNER_SETTING_NAMES, BASE_NAMES);
  assert.equal(Object.hasOwn(RUNNER_SETTINGS, BATCH), false);
  assert.deepEqual(WORKER_SCOPED_SETTINGS, ["MCP_MAX_BODY_MB", "RUNNER_STUCK_MIN", "QUEUE_SHARE_MAX"]);
});

test("item 1: mirror NOT on (missing / 'off' / '1' / 'ON' / 'on' without a binding) = 63d99057 settings routes with the three quota keys appended to the exact allowed list", async () => {
  const runs = [];
  for (const [label, extra] of [["missing", {}], ["off", { TIMED_SHADOW_MIRROR: "off" }], ["1", { TIMED_SHADOW_MIRROR: "1" }], ["ON", { TIMED_SHADOW_MIRROR: "ON" }], ["on, no binding", { TIMED_SHADOW_MIRROR: "on", noBinding: true }]]) {
    const s = shadow();
    const { noBinding, ...vars } = extra;
    const env = setup({ ...(noBinding ? {} : { TIMED_SHADOW: s.ns }), ...vars });
    const f = await settingsFlow(env);
    // GET: main's list and main's exact body
    assert.equal(f.get.status, 200, label);
    assert.deepEqual(f.get.d.settings.map((x) => x.name), BASE_NAMES, label);
    assert.equal(createHash("sha256").update(beforeQueueShare(f.get.text)).digest("hex"), BASE_GET_SHA256, label + ": GET body is main's body");
    assert.equal(f.get.text.includes("TIMED_SHADOW"), false, label);
    // POST of the timed row: main's refusal, nothing written anywhere
    assert.equal(f.postUnknown.status, 400, label);
    assert.equal(f.postUnknown.text, JSON.stringify({ error: BASE_UNKNOWN_RUNNER }), label);
    assert.equal(f.writesAfterUnknown, 0, label + ": no repo variable written");
    // /admin/control settings: main's "unknown setting" text, nothing stored
    assert.equal(f.controlUnknown.d.error, BASE_UNKNOWN_SETTING, label + ": " + f.controlUnknown.text);
    assert.equal(f.settingsAfterUnknown, undefined, label + ": KV settings untouched");
    // a normal save: main's answer and main's stored document
    assert.equal(f.post.status, 200, label + ": " + f.post.text);
    assert.equal(f.post.text, JSON.stringify({ ok: true, values: { MCP_MAX_BODY_MB: "12", UPLOAD_MAX_OPEN: "500" }, variables: { MCP_MAX_BODY_MB: "created", UPLOAD_MAX_OPEN: "created" }, applied_now: ["MCP_MAX_BODY_MB"], note: BASE_POST_NOTE }), label);
    assert.equal(f.stored, JSON.stringify({ values: { MCP_MAX_BODY_MB: "12" }, updated_at: "<iso>", source: "admin page" }), label);
    assert.equal(f.vars, JSON.stringify({ MCP_MAX_BODY_MB: "12", UPLOAD_MAX_OPEN: "500" }), label);
    assert.equal(f.stored2, JSON.stringify({ values: { DEFAULT_TIER: "read-only", MCP_MAX_BODY_MB: "12" }, updated_at: "<iso>", source: "workflow" }), label);
    assert.deepEqual(s.touched, [], label + ": the binding was not even read");
    runs.push(JSON.stringify([f.get, f.postUnknown, f.controlUnknown, { ...f.post, text: norm(f.post.text), d: null }, f.stored, f.vars, { ...f.control, text: norm(f.control.text), d: null }, f.stored2]));
  }
  for (const r of runs) assert.equal(r, runs[0], "every not-on variant answers the same bytes");
});

test("item 1: an old KV value of the timed row is ignored and not carried while the mirror is off", async () => {
  const env = setup({ TIMED_SHADOW: shadow().ns });
  env.STATE.m.set("settings", JSON.stringify({ values: { [BATCH]: "120", AUDIT: "off" }, updated_at: "2026-12-17T00:00:00.000Z", source: "admin page" }));
  const ctx = ctxOf();
  const r = await call(env, ctx, "/admin/control", { body: { action: "settings", values: { DEFAULT_TIER: "read-only" }, source: "workflow" }, headers: { "x-runner-key": RUNNER_KEY } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(JSON.parse(env.STATE.m.get("settings")).values, { DEFAULT_TIER: "read-only", AUDIT: "off" }, "as main: only main's keys are kept");
});

test("item 1: mirror on - the row is listed, validated, saved (variable + KV) and the saved value reaches the scheduled reconcile", async () => {
  const s = shadow();
  const env = setup({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" });
  const ctx = ctxOf();
  const cookie = await loggedIn(env, ctx);
  // 130 classic connections: the default batch (50) and the saved one (120) select visibly different windows
  const connections = Object.fromEntries(Array.from({ length: 130 }, (_, i) => [(0x1000 + i).toString(16).padStart(16, "e"), { tier: "read-only" }]));
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, connections }));
  const g = await call(env, ctx, "/admin/api/runner-settings", { method: "GET", cookie });
  assert.deepEqual(g.d.settings.map((x) => x.name), [...BASE_NAMES, BATCH]);
  assert.equal(createHash("sha256").update(beforeQueueShare(JSON.stringify({ settings: g.d.settings.filter((x) => x.name !== BATCH) }))).digest("hex"), BASE_GET_SHA256, "main's rows are unchanged; the timed row is only appended");
  const row = g.d.settings.find((x) => x.name === BATCH);
  assert.deepEqual([row.default, row.lo, row.hi, row.scope, row.off_ok, row.value], [50, 1, 1000, "worker", false, ""]);
  // invalid values: refused as a whole, nothing written
  for (const bad of ["0", "1001", "off", "12.5", "abc"]) {
    const r = await call(env, ctx, "/admin/api/runner-settings", { body: { values: { [BATCH]: bad, UPLOAD_MAX_OPEN: "9" } }, cookie });
    assert.equal(r.status, 400, bad + ": " + r.text);
    assert.match(r.d.error, new RegExp("^" + BATCH + ": "));
  }
  assert.equal(writes().length, 0);
  assert.equal(env.STATE.m.get("settings"), undefined);
  // before any save: the cron reconcile uses the default (50)
  const rowsSeeded = () => s.log.filter((c) => c.type === "seed").reduce((n, c) => n + c.rows.length, 0);
  const cron = async () => { const c = ctxOf(); await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, env, c); await Promise.allSettled(c.jobs); };
  await cron();
  assert.equal(rowsSeeded(), 50, "default batch");
  // save 120
  s.log.length = 0;
  const p = await call(env, ctx, "/admin/api/runner-settings", { body: { values: { [BATCH]: "120" } }, cookie });
  assert.equal(p.status, 200, p.text);
  assert.deepEqual([p.d.ok, p.d.values, p.d.variables, p.d.applied_now], [true, { [BATCH]: "120" }, { [BATCH]: "created" }, [BATCH]]);
  assert.equal(repoVars[BATCH], "120", "the repo variable (source of truth for the next settings run)");
  assert.equal(JSON.parse(env.STATE.m.get("settings")).values[BATCH], "120", "KV settings (what the Worker reads)");
  await Promise.allSettled(ctx.jobs);
  s.log.length = 0;
  await cron(); // scheduled() -> withSettings -> timedReconcile: no test hook in between
  assert.equal(rowsSeeded(), 120, "the saved batch reached the scheduled reconcile");
  // a later save of another setting keeps it; /admin/control accepts and validates it too
  const c1 = await call(env, ctx, "/admin/control", { body: { action: "settings", values: { DEFAULT_TIER: "read-only" }, source: "workflow" }, headers: { "x-runner-key": RUNNER_KEY } });
  assert.equal(c1.status, 200, c1.text);
  assert.equal(JSON.parse(env.STATE.m.get("settings")).values[BATCH], "120");
  const c2 = await call(env, ctx, "/admin/control", { body: { action: "settings", values: { [BATCH]: "5000" }, source: "workflow" }, headers: { "x-runner-key": RUNNER_KEY } });
  assert.match(String(c2.d.error), /outside 1\.\.1000/);
  assert.equal(JSON.parse(env.STATE.m.get("settings")).values[BATCH], "120", "a refused value changes nothing");
  // cleared ("" = default, variable deleted) -> the default again
  const p2 = await call(env, ctx, "/admin/api/runner-settings", { body: { values: { [BATCH]: "" } }, cookie });
  assert.equal(p2.status, 200, p2.text);
  assert.equal(BATCH in repoVars, false);
  await Promise.allSettled(ctx.jobs);
  s.log.length = 0;
  await cron();
  assert.equal(rowsSeeded(), 50);
  // the same saved value with the mirror switched off: not applied, not listed, and the binding is not read
  env.STATE.m.set("settings", JSON.stringify({ values: { [BATCH]: "120" }, updated_at: "2026-12-17T00:00:00.000Z", source: "admin page" }));
  _resetSettings();
  env.TIMED_SHADOW_MIRROR = "off"; s.log.length = 0; s.touched.length = 0;
  await cron();
  assert.deepEqual([s.log.length, s.touched.length], [0, 0]);
});
