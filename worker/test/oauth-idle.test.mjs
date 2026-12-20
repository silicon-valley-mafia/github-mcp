// OAuth sign-in idle limit (owner 2026-12-05): a sign-in ends after N days without a token refresh.
// Default 30 days; per connection on the admin page: 1..3650 days, or off (never ends for inactivity).
import test from "node:test";
import { connectionRequest } from "./connection-request.mjs";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { _resetOAuth } from "../src/oauth.js";
import { sha256hex } from "../src/admin.js";
import { keyId, _resetRate, parseIdleDays, normalizeProfile, loadProfiles } from "../src/profiles.js";

const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const PW = "owner-master-password-1";
const PASSCODE = "pass-code-123456";
const HOST = "https://github-mcp.example.workers.dev";
const CB = "https://claude.ai/api/mcp/auth_callback";
const DAY = 86400;

function kv() {
  const m = new Map();
  const ttl = new Map(); // key -> expirationTtl given on the LAST put (undefined = no expiry)
  return {
    m, ttl,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v, o = {}) { m.set(k, v); ttl.set(k, o.expirationTtl); },
    async delete(k) { m.delete(k); ttl.delete(k); },
    async list({ prefix = "" } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
  };
}
function setup() {
  _resetMemory(); _resetOAuth(); _resetRate();
  const STATE = kv();
  STATE.m.set("tools", JSON.stringify({ tools: [{ name: "get_file_contents", inputSchema: {} }] }));
  STATE.m.set("runner", JSON.stringify({ url: "https://quiet-marble-otter.trycloudflare.com", at: Date.now(), run_id: "1" }));
  const env = { MCP_KEY, RUNNER_KEY: "runner-key-bbbbbbbbbbbbbbbb", MCP_GH_PAT: "pat", GH_REPO: "example-owner/github-mcp", STATE, OAUTH: "on",
    ADMIN_MASTER_PASSWORD: PW, TOOL_LISTING: "full", WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1" };
  return { env, ctx: { waitUntil() {} } };
}
const call = (env, ctx, path, init = {}) => worker.fetch(new Request(`${HOST}${path}`, init), env, ctx);
const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
const b64u = (u8) => Buffer.from(u8).toString("base64url");
const VERIFIER = "verifier-" + "x".repeat(50);

async function signIn(env, ctx) {
  const reg = await (await call(env, ctx, "/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [CB] }) })).json();
  const ch = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))));
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB, code_challenge: ch,
    code_challenge_method: "S256", state: "s", resource: `${HOST}/mcp`, scope: "mcp" });
  const page = await (await call(env, ctx, `/oauth/authorize?${q}`)).text();
  const req = /name="req" value="([^"]+)"/.exec(page)[1];
  const back = await call(env, ctx, "/oauth/authorize", { ...form({ req, password: PW, decision: "approve" }), redirect: "manual" });
  const code = new URL(back.headers.get("location")).searchParams.get("code");
  const tok = await (await call(env, ctx, "/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB,
    code_verifier: VERIFIER, client_id: reg.client_id }))).json();
  assert.ok(tok.refresh_token, JSON.stringify(tok));
  const gid = /^gmr\.([a-f0-9]{32})\./.exec(tok.refresh_token)[1];
  return { reg, tok, gid, conn: await keyId(`oauth:${gid}`) };
}
const refresh = async (env, ctx, s) => (await call(env, ctx, "/oauth/token", form({ grant_type: "refresh_token", refresh_token: s.tok.refresh_token, client_id: s.reg.client_id }))).json();

test("parseIdleDays: empty = default, off/0 = never, 1..3650, everything else invalid", () => {
  for (const v of [null, undefined, "", " ", "default"]) assert.equal(parseIdleDays(v), null, String(v));
  for (const v of [0, "0", "off", "OFF", "never", false]) assert.equal(parseIdleDays(v), 0, String(v));
  assert.equal(parseIdleDays(1), 1); assert.equal(parseIdleDays("90"), 90); assert.equal(parseIdleDays(3650), 3650);
  for (const v of [-1, "3651", "1.5", "abc", "7d", 1e9]) assert.equal(parseIdleDays(v), undefined, String(v));
  assert.equal(normalizeProfile({ oauth_idle_days: "junk" }).oauth_idle_days, null, "normalize never keeps an invalid value");
  assert.equal(normalizeProfile({}).oauth_idle_days, null);
  assert.equal(normalizeProfile({ oauth_idle_days: "off" }).oauth_idle_days, 0);
});

test("default: a new sign-in's grant expires after 30 idle days and each refresh restarts the 30 days", async () => {
  const { env, ctx } = setup();
  const s = await signIn(env, ctx);
  assert.equal(env.STATE.ttl.get(`oauth_grant:${s.gid}`), 30 * DAY);
  env.STATE.ttl.set(`oauth_grant:${s.gid}`, 123);
  const t2 = await refresh(env, ctx, s);
  assert.ok(t2.access_token, JSON.stringify(t2));
  assert.equal(env.STATE.ttl.get(`oauth_grant:${s.gid}`), 30 * DAY, "refresh re-arms the full idle window");
});

test("per connection: N days and off are used on the next refresh (off = no KV expiry)", async () => {
  const { env, ctx } = setup();
  const s = await signIn(env, ctx);
  const data = await loadProfiles(env);
  data.connections[s.conn] = { ...data.connections[s.conn], oauth_idle_days: 90 };
  await env.STATE.put("profiles", JSON.stringify(data));
  s.tok = await refresh(env, ctx, s);
  assert.equal(env.STATE.ttl.get(`oauth_grant:${s.gid}`), 90 * DAY);
  data.connections[s.conn].oauth_idle_days = 0;
  await env.STATE.put("profiles", JSON.stringify(data));
  s.tok = await refresh(env, ctx, s);
  assert.ok(env.STATE.m.has(`oauth_grant:${s.gid}`));
  assert.equal(env.STATE.ttl.get(`oauth_grant:${s.gid}`), undefined, "off: grant stored without expirationTtl");
  assert.equal(JSON.parse(env.STATE.m.get(`oauth_grant:${s.gid}`)).idle_days, 0);
});

// ---- admin page (same login as the other admin tests: /admin/control enable + passcode + master password) ----
const SALT = "00112233445566778899aabbccddeeff";
async function adminCall(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request(HOST + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil() {} });
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
async function adminLogin(env) {
  await adminCall(env, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": env.RUNNER_KEY } });
  const { r } = await adminCall(env, "/admin/login", { body: { passcode: PASSCODE, password: PW } });
  assert.equal(r.status, 200);
  return (r.headers.get("set-cookie") || "").split(";")[0];
}
const save = async (env, cookie, id, extra) => adminCall(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id, profile: { tier: "read-only", enabled: true, label: "OAuth: Claude", ...extra } }) });

test("admin page: the idle limit applies to the live grant at once, off = no expiry, reset = 30 again, bad values refused", async () => {
  const { env, ctx } = setup();
  const s = await signIn(env, ctx);
  const cookie = await adminLogin(env);
  const K = `oauth_grant:${s.gid}`;

  let r = await save(env, cookie, s.conn, { oauth_idle_days: "7" });
  assert.equal(r.r.status, 200, JSON.stringify(r.d));
  assert.equal(r.d.profile.oauth_idle_days, 7);
  assert.equal(r.d.oauth_idle_days_applied, 7);
  assert.equal(env.STATE.ttl.get(K), 7 * DAY, "applied without waiting for a refresh");

  let st = await adminCall(env, "/admin/api/state", { method: "GET", cookie });
  let row = st.d.rows.find((x) => x.id === s.conn);
  assert.equal(row.oauth, true);
  assert.equal(row.idle.live, true);
  assert.equal(row.idle.days, 7);
  assert.equal(Date.parse(row.idle.ends_if_unused) - Date.parse(row.idle.last_used), 7 * DAY * 1000);

  r = await save(env, cookie, s.conn, { oauth_idle_days: "off" });
  assert.equal(r.r.status, 200);
  assert.equal(r.d.profile.oauth_idle_days, 0);
  assert.ok(env.STATE.m.has(K));
  assert.equal(env.STATE.ttl.get(K), undefined, "off: no expiry");
  st = await adminCall(env, "/admin/api/state", { method: "GET", cookie });
  row = st.d.rows.find((x) => x.id === s.conn);
  assert.equal(row.idle.ends_if_unused, null);

  for (const bad of ["-3", "abc", "3651", "2.5"]) {
    const b = await save(env, cookie, s.conn, { oauth_idle_days: bad });
    assert.equal(b.r.status, 400, bad);
    assert.match(b.d.error, /oauth_idle_days/);
  }
  assert.equal(env.STATE.ttl.get(K), undefined, "a refused save changes nothing");

  r = await adminCall(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id: s.conn, reset: true }) });
  assert.equal(r.r.status, 200);
  assert.equal(env.STATE.ttl.get(K), 30 * DAY, "reset = default 30 days, applied at once");

  // the access token keeps working throughout (only the refresh grant's lifetime changed)
  const ok = await call(env, ctx, "/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + s.tok.access_token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  assert.equal(ok.status, 200);
});

test("admin page: saving a NON-OAuth (key) connection with no idle field still works and touches no grant", async () => {
  const { env } = setup();
  const cookie = await adminLogin(env);
  const id = await keyId(MCP_KEY);
  const r = await adminCall(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id, profile: { tier: "full", enabled: true } }) });
  assert.equal(r.r.status, 200, JSON.stringify(r.d));
  assert.equal(r.d.profile.oauth_idle_days, null);
  assert.equal(r.d.oauth_idle_days_applied, undefined);
});

test("admin page html: OAuth rows get an idle-limit box with an 'off' button; the page sends it on save", async () => {
  const { env } = setup();
  await adminLogin(env);
  const html = await (await worker.fetch(new Request(HOST + "/admin"), env, { waitUntil() {} })).text();
  assert.match(html, /sign-in idle limit \(OAuth only; days, empty = 30, off = never\)/);
  assert.match(html, /data-k="oauth_idle_days"/);
  assert.match(html, /if\(a==="noidle"\)\{g\("oauth_idle_days"\)\.value="off";edited\(\);return\}/);
  assert.match(html, /oauth_idle_days:g\("oauth_idle_days"\)\?g\("oauth_idle_days"\)\.value\.trim\(\)\|\|null:null/);
});
