// Timed access step 1 (gaOA01 2026-12-16-timed-bulk-design.md sections 1 and 8.1): PIN TODAY'S BEHAVIOUR before any
// storage / grant change. Contract + golden tests only: no source change. Where an older test already pins a point it
// is named here and not repeated (admin-status.test.mjs, oauth-restore.test.mjs, review-gc.test.mjs, state-lock.test.mjs).
// The known gap (an unknown profile field is lost on a classic save) is a test.todo: reported, never fails CI.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import worker, { _resetMemory, connectionOff } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId, normalizeProfile, profileFor, checkCall, filterTools, loadProfilesForCall, _resetProfilesMemo, _profilesMemo, TIERS, DEFAULT_TIER } from "../src/profiles.js";
import { pushHistory, historyFor, HISTORY_MAX, HISTORY_IDS_MAX, HISTORY_TOTAL_MAX, HISTORY_SHOWN } from "../src/admin-status.js";
import { restoreFor, applyRestore, dismissRestore, resetRow, isRaised, OAUTH_LABEL } from "../src/oauth.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", KEY2 = "client-key-bbbbbbbbbbbbbbbb";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const ctx = { waitUntil() {} };
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
async function raw(env, path, { method = "POST", body, cookie } = {}) {
  const h = {};
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { s: r.status, d };
}
async function setup(extraEnv = {}) {
  _resetMemory();
  const env = { MCP_KEY: [KEY, KEY2].join(","), RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", ...extraEnv };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  return { env, cookie: (lg.headers.get("set-cookie") || "").split(";")[0] };
}
const stored = (env) => JSON.parse(env.STATE.m.get("profiles") || "{}");
const realFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });

// ---------- golden: the fixed field set normalizeProfile writes (a new field must be added here on purpose) ----------
const PROFILE_KEYS = ["tier", "enabled", "label", "expires_at", "allow_tools", "deny_tools", "repos", "write_branches", "deny_paths", "api_rules",
  "listing", "calls_per_minute", "oauth_idle_days", "workflow_writes", "extra_tokens", "token_choice", "token_access", "full_app", "copy_needs_workflows"];

test("pin: normalizeProfile returns a NEW object with exactly the fixed field set, in this order, and these defaults", () => {
  assert.deepEqual(TIERS, ["read-only", "read-write", "full"]);
  assert.equal(DEFAULT_TIER, "read-only");
  const input = { tier: "full" };
  const p = normalizeProfile(input);
  assert.notEqual(p, input);
  assert.deepEqual(Object.keys(p), PROFILE_KEYS);
  assert.deepEqual(normalizeProfile({}), {
    tier: "read-only", enabled: true, label: "", expires_at: null, allow_tools: [], deny_tools: [], repos: [], write_branches: [], deny_paths: [], api_rules: [],
    listing: "", calls_per_minute: null, oauth_idle_days: null, workflow_writes: "off", extra_tokens: "default", token_choice: "auto", token_access: "default",
    full_app: "off", copy_needs_workflows: false,
  });
  // off = false, numeric 0, any-case string "false"; anything else is on
  for (const v of [false, 0, "false", "FALSE", "False"]) assert.equal(normalizeProfile({ enabled: v }).enabled, false, String(v));
  for (const v of [true, 1, "true", "no", undefined, null, ""]) assert.equal(normalizeProfile({ enabled: v }).enabled, true, String(v));
  assert.equal(normalizeProfile({ tier: "bogus" }, "full").tier, "full", "invalid tier -> fallback");
  assert.deepEqual(normalizeProfile({ repos: " a/b , ,c/d" }).repos, ["a/b", "c/d"], "string = comma list");
  assert.equal("unknown_field" in normalizeProfile({ unknown_field: 1 }), false, "fields it does not know are dropped");
  // profileFor: a missing stored row = the default tier (env DEFAULT_TIER when valid)
  assert.equal(profileFor({ connections: {} }, "x").tier, "read-only");
  assert.equal(profileFor({ connections: {} }, "x", { DEFAULT_TIER: "read-write" }).tier, "read-write");
  assert.equal(profileFor({ connections: {} }, "x", { DEFAULT_TIER: "nope" }).tier, "read-only");
});

// ---------- classic connection save ----------
test("pin: classic save REPLACES the whole stored row with normalizeProfile(profile) (no merge with what was stored)", async () => {
  const { env, cookie } = await setup();
  const id = await keyId(KEY);
  let { s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: { tier: "read-write", label: "first", repos: ["o/a"], deny_tools: ["x"] } }, cookie });
  assert.equal(s, 200, JSON.stringify(d));
  // second save omits repos/deny_tools -> they are gone (whole-profile replace)
  ({ s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: { label: "second" } }, cookie }));
  assert.equal(s, 200, JSON.stringify(d));
  const row = stored(env).connections[id];
  assert.deepEqual(Object.keys(row), PROFILE_KEYS);
  // a missing tier keeps the CURRENT effective tier (fallback = profileFor(...).tier), everything else is the default
  assert.deepEqual(row, normalizeProfile({ label: "second" }, "read-write"));
  assert.equal(d.ok, true);
  assert.ok("profile" in d || "snapshot" in d, "keys: " + Object.keys(d).join(","));
});

test("pin: classic save validates before writing (400s leave KV unchanged); a profile-less save is a 400", async () => {
  const { env, cookie } = await setup();
  const id = await keyId(KEY);
  await raw(env, "/admin/api/state", { method: "GET", cookie }); // seeds once
  const before = env.STATE.m.get("profiles");
  for (const body of [
    { id: "nothex", profile: {} }, { id }, { id, profile: [] }, { id, profile: { tier: "admin" } }, { id, profile: { expires_at: "not a date" } },
  ]) {
    const { s, d } = await raw(env, "/admin/api/connection", { body, cookie });
    assert.equal(s, 400, JSON.stringify(body));
    assert.ok(d && typeof d.error === "string");
  }
  assert.equal(env.STATE.m.get("profiles"), before);
});

test("pin: base -> 409 {code:'stale', current} and nothing written; matching base saves; base is compared NORMALIZED; no base = legacy contract", async () => {
  const { env, cookie } = await setup();
  const id = await keyId(KEY);
  const cur = (await raw(env, "/admin/api/state", { method: "GET", cookie })).d.rows.find((x) => x.id === id).profile;
  // base with extra junk / string forms still matches once normalized
  let { s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: { ...cur, label: "a" }, base: { ...cur, junk: 1, repos: cur.repos.join(",") } }, cookie });
  assert.equal(s, 200, JSON.stringify(d));
  const beforeStale = env.STATE.m.get("profiles");
  ({ s, d } = await raw(env, "/admin/api/connection", { body: { id, profile: { ...cur, label: "b" }, base: cur }, cookie }));
  assert.equal(s, 409);
  assert.equal(d.code, "stale");
  assert.deepEqual(d.current, profileFor(stored(env), id));
  assert.equal(env.STATE.m.get("profiles"), beforeStale, "a stale refusal writes nothing (no history either)");
  // reset is guarded by base too
  assert.equal((await raw(env, "/admin/api/connection", { body: { id, reset: true, base: cur }, cookie })).s, 409);
  // legacy caller: no base -> saves over whatever is there
  ({ s } = await raw(env, "/admin/api/connection", { body: { id, profile: { ...cur, label: "legacy" } }, cookie }));
  assert.equal(s, 200);
  assert.equal(stored(env).connections[id].label, "legacy");
  // see also admin-status.test.mjs "edit-conflict guard" (page wiring: base:profs[id])
});

// KNOWN GAP (design section 1 + 8.1): a field the classic form does not know is lost by reassignment. Step 1 of the
// plan fixes storage merge; until then this is a todo (node --test reports it, CI does not fail).
test.todo("gap: an unknown stored field survives a classic save (today it is lost: normalizeProfile reassigns the row)", async () => {
  const { env, cookie } = await setup();
  const id = await keyId(KEY);
  await raw(env, "/admin/api/state", { method: "GET", cookie });
  const data = stored(env);
  data.connections[id] = { ...data.connections[id], grant: { until: "2027-01-01T00:00:00Z" } };
  env.STATE.m.set("profiles", JSON.stringify(data));
  const cur = profileFor(data, id);
  assert.equal((await raw(env, "/admin/api/connection", { body: { id, profile: { ...cur, label: "x" }, base: cur }, cookie })).s, 200);
  assert.deepEqual(stored(env).connections[id].grant, { until: "2027-01-01T00:00:00Z" });
});

// ---------- history push / load ----------
test("pin: history caps 500 / 200 ids / 3000 total, 5 shown; entry shape {at, reason<=80, stored, profile}; equal profiles skipped", () => {
  assert.deepEqual([HISTORY_MAX, HISTORY_IDS_MAX, HISTORY_TOTAL_MAX, HISTORY_SHOWN], [500, 200, 3000, 5]);
  const d = {};
  assert.equal(pushHistory(d, "a", { tier: "full" }, { tier: "full" }), false);
  assert.equal(d.history, undefined, "no entry and no history object for an equal profile");
  assert.equal(pushHistory(d, "a", { tier: "full" }, { tier: "read-only" }, { reason: "r".repeat(100), stored: 0, at: "2026-12-16T00:00:00.000Z" }), true);
  assert.deepEqual(d.history.a, [{ at: "2026-12-16T00:00:00.000Z", reason: "r".repeat(80), stored: false, profile: { tier: "full" } }]);
  assert.deepEqual(Object.keys(d.history.a[0]), ["at", "reason", "stored", "profile"]);
  // equality is JSON.stringify (key order matters) - pinned as-is
  assert.equal(pushHistory(d, "a", { a: 1, b: 2 }, { b: 2, a: 1 }), true);
  assert.equal(historyFor({ history: { a: [null, { at: "x" }, { at: "y", profile: { tier: "full" } }] } }, "a").length, 1, "entries without a profile are hidden");
  // caps themselves: admin-status.test.mjs "pushHistory: ..." (two tests) - not repeated here
});

test("pin: save / reset / from_history push the replaced EFFECTIVE profile with their reason; an unchanged save adds nothing; Load (GET) writes nothing", async () => {
  const { env, cookie } = await setup();
  const id = await keyId(KEY);
  await raw(env, "/admin/api/state", { method: "GET", cookie });
  const seeded = profileFor(stored(env), id);
  assert.equal(seeded.tier, "full", "existing keys are seeded once at full");
  await raw(env, "/admin/api/connection", { body: { id, profile: { ...seeded, label: "one" } }, cookie });
  let h = stored(env).history[id];
  assert.equal(h.length, 1);
  assert.equal(h[0].reason, "before save");
  assert.equal(h[0].stored, true);
  assert.deepEqual(h[0].profile, seeded);
  assert.ok(Number.isFinite(Date.parse(h[0].at)));
  // same profile again: no new entry
  await raw(env, "/admin/api/connection", { body: { id, profile: profileFor(stored(env), id) }, cookie });
  assert.equal(stored(env).history[id].length, 1);
  // from_history reason (24 chars of the version id)
  await raw(env, "/admin/api/connection", { body: { id, profile: { ...seeded }, from_history: "2026-12-16T00:00:00.000Z-extra" }, cookie });
  h = stored(env).history[id];
  assert.equal(h[0].reason, "before loading the version of 2026-12-16T00:00:00.000Z");
  // reset of a non-OAuth row deletes the stored override; the entry records the replaced profile
  await raw(env, "/admin/api/connection", { body: { id, profile: { ...seeded, label: "before reset" } }, cookie });
  await raw(env, "/admin/api/connection", { body: { id, reset: true }, cookie });
  const after = stored(env);
  assert.equal(after.connections[id], undefined, "reset removes the stored row");
  assert.equal(after.history[id][0].reason, "before reset");
  assert.equal(after.history[id][0].profile.label, "before reset");
  // a later save of a row that was NOT stored records stored:false
  await raw(env, "/admin/api/connection", { body: { id, profile: { tier: "read-write" } }, cookie });
  assert.equal(stored(env).history[id][0].stored, false);
  // GET state shows history and never writes
  const snap = env.STATE.m.get("profiles");
  const row = (await raw(env, "/admin/api/state", { method: "GET", cookie })).d.rows.find((x) => x.id === id);
  assert.equal(row.history.length, stored(env).history[id].length);
  assert.equal(env.STATE.m.get("profiles"), snap);
});

// ---------- OAuth restore / reset ----------
const oauthData = () => ({
  version: 1, seeded: "x",
  connections: {
    aaaaaaaaaaaaaaaa: normalizeProfile({ tier: "full", label: OAUTH_LABEL + "Claude", repos: ["o/r"] }),
    bbbbbbbbbbbbbbbb: normalizeProfile({ tier: "read-only", label: OAUTH_LABEL + "claude" }),
  },
  oauth: { aaaaaaaaaaaaaaaa: { name: "Claude", at: "2026-12-01T00:00:00Z", via: "claude.ai" }, bbbbbbbbbbbbbbbb: { name: "claude", at: "2026-12-02T00:00:00Z", via: "claude.ai" } },
});

test("pin: restoreFor offers a same-app raised LIVE row first, else oauth_prev[app]; applyRestore copies permissions and keeps the row's own label", () => {
  const d = oauthData();
  assert.equal(isRaised(d.connections.aaaaaaaaaaaaaaaa), true);
  assert.equal(isRaised(d.connections.bbbbbbbbbbbbbbbb), false);
  assert.equal(restoreFor(d, "aaaaaaaaaaaaaaaa"), null, "a raised row is never offered anything");
  const r = restoreFor(d, "bbbbbbbbbbbbbbbb");
  assert.deepEqual(Object.keys(r).sort(), ["from", "from_label", "live", "profile", "via"]);
  assert.equal(r.live, true);
  assert.equal(r.from, "aaaaaaaaaaaaaaaa");
  assert.equal("label" in r.profile, false, "the offer carries permissions, not a label");
  const a = applyRestore(d, "bbbbbbbbbbbbbbbb");
  assert.equal(a.restored.from, "aaaaaaaaaaaaaaaa");
  assert.deepEqual(d.connections.bbbbbbbbbbbbbbbb, { ...d.connections.aaaaaaaaaaaaaaaa, label: OAUTH_LABEL + "claude" });
  assert.equal(restoreFor(d, "bbbbbbbbbbbbbbbb"), null, "after restore it is raised -> no offer");
  // ended sign-in: offered from oauth_prev, live:false, with ended
  const e = oauthData();
  delete e.connections.aaaaaaaaaaaaaaaa; delete e.oauth.aaaaaaaaaaaaaaaa;
  e.oauth_prev = { claude: { profile: { tier: "read-write" }, from: "aaaaaaaaaaaaaaaa", name: "Claude", via: "claude.ai", ended: "2026-12-03T00:00:00Z" } };
  assert.deepEqual(restoreFor(e, "bbbbbbbbbbbbbbbb"), { profile: { tier: "read-write" }, from: "aaaaaaaaaaaaaaaa", from_label: OAUTH_LABEL + "Claude", via: "claude.ai", ended: "2026-12-03T00:00:00Z", live: false });
  // dismiss stops the offer; non-OAuth rows never get one; nothing -> error object
  assert.deepEqual(dismissRestore(e, "bbbbbbbbbbbbbbbb"), { dismissed: true });
  assert.equal(restoreFor(e, "bbbbbbbbbbbbbbbb"), null);
  assert.deepEqual(applyRestore(e, "bbbbbbbbbbbbbbbb"), { error: "nothing to restore for this connection" });
  assert.deepEqual(dismissRestore(e, "cccccccccccccccc"), { error: "unknown connection" });
  assert.equal(restoreFor({ connections: { x: normalizeProfile({ label: "plain" }) } }, "x"), null);
  // more cases: oauth-restore.test.mjs (8 tests)
});

test("pin: resetRow -> null (delete) for non-OAuth or ended sign-ins; a live OAuth row keeps its label at the default tier", async () => {
  const d = oauthData();
  assert.equal(await resetRow({}, { connections: { x: normalizeProfile({ label: "plain" }) } }, "x"), null);
  assert.deepEqual(await resetRow({}, d, "aaaaaaaaaaaaaaaa"), normalizeProfile({ tier: "read-only", label: OAUTH_LABEL + "Claude" }));
  assert.deepEqual(await resetRow({ DEFAULT_TIER: "read-write" }, d, "aaaaaaaaaaaaaaaa"), normalizeProfile({ tier: "read-write", label: OAUTH_LABEL + "Claude" }));
  // indexed grant that no longer exists in KV = ended -> delete
  d.oauth.aaaaaaaaaaaaaaaa.g = "gone";
  assert.equal(await resetRow({ STATE: kv() }, d, "aaaaaaaaaaaaaaaa"), null);
  const live = kv(); live.m.set("oauth_grant:gone", "{}");
  assert.equal((await resetRow({ STATE: live }, d, "aaaaaaaaaaaaaaaa")).label, OAUTH_LABEL + "Claude");
});

test("pin: POST connection {restore} runs BEFORE the base check (a stale base does not block it); nothing to restore = 409", async () => {
  const { env, cookie } = await setup();
  env.STATE.m.set("profiles", JSON.stringify(oauthData()));
  const stale = normalizeProfile({ tier: "full", label: "something else" });
  let { s, d } = await raw(env, "/admin/api/connection", { body: { id: "bbbbbbbbbbbbbbbb", restore: true, base: stale }, cookie });
  assert.equal(s, 200, JSON.stringify(d));
  assert.equal(d.profile.tier, "full");
  assert.equal(d.profile.label, OAUTH_LABEL + "claude");
  const h = stored(env).history.bbbbbbbbbbbbbbbb;
  assert.equal(h[0].reason, "before restore");
  assert.equal(h[0].profile.tier, "read-only");
  ({ s, d } = await raw(env, "/admin/api/connection", { body: { id: "bbbbbbbbbbbbbbbb", restore: true }, cookie }));
  assert.equal(s, 409);
  assert.equal(d.error, "nothing to restore for this connection");
});

// ---------- Stop / Resume ----------
test("pin: stop writes paused = {at, ids} only (no tier/profile/timer); repeat stop 409; resume skips ids no longer stored and deletes paused; resume without stop 409", async () => {
  const { env, cookie } = await setup();
  const [a, b] = [await keyId(KEY), await keyId(KEY2)];
  assert.equal((await raw(env, "/admin/api/stop", { body: { action: "resume" }, cookie })).s, 409, "resume without a stop");
  // an expired but enabled row is still stopped (stop filters on .enabled, not on expiry)
  await raw(env, "/admin/api/connection", { body: { id: b, profile: { tier: "full", expires_at: "2020-01-01T00:00:00Z" } }, cookie });
  const t0 = Date.now();
  let { s, d } = await raw(env, "/admin/api/stop", { body: { action: "stop", confirm: "stop" }, cookie });
  assert.equal(s, 200, JSON.stringify(d));
  const p = stored(env).paused;
  assert.deepEqual(Object.keys(p), ["at", "ids"]);
  assert.deepEqual(p.ids.sort(), [a, b].sort());
  assert.ok(Date.parse(p.at) >= t0 - 1000 && Date.parse(p.at) <= Date.now() + 1000);
  assert.equal(stored(env).connections[b].expires_at, "2020-01-01T00:00:00Z", "stop only flips enabled");
  ({ s, d } = await raw(env, "/admin/api/stop", { body: { action: "stop", confirm: "stop" }, cookie }));
  assert.equal(s, 409);
  assert.match(d.error, /already stopped since /);
  // a paused row that is reset (stored row deleted) is not switched back on by resume
  await raw(env, "/admin/api/connection", { body: { id: b, reset: true }, cookie });
  ({ s, d } = await raw(env, "/admin/api/stop", { body: { action: "resume" }, cookie }));
  assert.equal(s, 200);
  assert.deepEqual(d.resumed, [a]);
  assert.equal(stored(env).paused, undefined);
  assert.equal(stored(env).connections[a].enabled, true);
  assert.equal((await raw(env, "/admin/api/stop", { body: { action: "resume" }, cookie })).s, 409);
  // stop without confirm: 400 (admin-status.test.mjs "emergency stop ..." pins one-write, page off/on, default rows)
  assert.equal((await raw(env, "/admin/api/stop", { body: { action: "stop" }, cookie })).s, 400);
});

// ---------- profiles KV parse memo ----------
test("pin: loadProfilesForCall reuses the parse only for the same KV binding AND identical text; strips history without touching the stored value", async () => {
  _resetProfilesMemo();
  const text = JSON.stringify({ version: 1, connections: { abc: { tier: "full" } }, history: { abc: [{ at: "t", profile: {} }] } });
  const k1 = kv(); k1.m.set("profiles", text);
  const k2 = kv(); k2.m.set("profiles", text);
  const a = await loadProfilesForCall({ STATE: k1 });
  assert.equal(a.history, undefined);
  assert.equal(await loadProfilesForCall({ STATE: k1 }), a, "same binding + same text = same object");
  assert.equal(_profilesMemo().text, text);
  assert.ok(JSON.parse(k1.m.get("profiles")).history, "the stored value keeps its history");
  const b = await loadProfilesForCall({ STATE: k2 });
  assert.notEqual(b, a, "another binding with identical text is parsed again");
  k2.m.set("profiles", text + " ");
  assert.notEqual(await loadProfilesForCall({ STATE: k2 }), b, "any text change = new parse");
  k2.m.set("profiles", "{not json");
  assert.deepEqual(await loadProfilesForCall({ STATE: k2 }), { version: 1, connections: {} });
  // parse counting / change seen on the next call: review-gc.test.mjs "G17: ..." (2 tests)
});

// ---------- expiry boundary ----------
test("pin: expires_at == now is EXPIRED (checkCall, filterTools, connectionOff); 1 ms before is not; unparseable = expired", () => {
  const at = "2026-12-16T12:00:00.000Z", now = Date.parse(at);
  const p = normalizeProfile({ tier: "full", expires_at: at });
  const tools = [{ name: "get_me" }];
  assert.equal(checkCall(p, "get_me", {}, now).code, "connection_expired");
  assert.deepEqual(filterTools(p, tools, now), []);
  assert.equal(connectionOff(p, now), true);
  assert.equal(checkCall(p, "get_me", {}, now - 1).ok, true);
  assert.equal(filterTools(p, tools, now - 1).length, 1);
  assert.equal(connectionOff(p, now - 1), false);
  const bad = normalizeProfile({ tier: "full", expires_at: "garbage" });
  assert.equal(checkCall(bad, "get_me", {}, now).code, "connection_expired");
  assert.equal(connectionOff(bad, now), true);
  // off wins over expired
  assert.equal(checkCall(normalizeProfile({ tier: "full", enabled: false, expires_at: at }), "get_me", {}, now).code, "connection_disabled");
  assert.equal(connectionOff(null), false);
});

// ---------- #432 lock-free boundary (already pinned: reference only) ----------
test("pin: #432 lock-free boundary stays pinned in state-lock.test.mjs (sign-in < 1000 ms while GitHub stalls; closed table; snapshot after release)", () => {
  const src = fs.readFileSync(new URL("./state-lock.test.mjs", import.meta.url), "utf8");
  for (const name of [
    "Phase 0b (gaOA01 R2): an admin repo save stalled on GitHub does not hold the lock an agent sign-in needs",
    "Phase 0b (gaAA01 S1/S5): which requests may skip the state lock - a closed table",
    "Phase 0b (gaAA01 S4): a locked save queues its snapshot start until AFTER the lock is released",
    "wiring: every profile/admin save path takes the lock",
  ]) assert.ok(src.includes(`test("${name}"`), "missing pinned test: " + name);
  assert.match(src, /< ?1000/, "the sign-in latency bound");
});
