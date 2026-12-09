// TODO #155: saving "GitHub tokens it may use" on the admin page - validated, stored, logged, and refused when it
// contradicts the GitHub identity pin; presets carry it; the page shows the field and preset notes.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId } from "../src/profiles.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
globalThis.fetch = async () => new Response(null, { status: 204 });
const setup = () => { _resetMemory(); _resetSettings(); return { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", STATE: kv() }; };
const ctx = { waitUntil() {} };
async function call(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
async function loggedIn(env) {
  await call(env, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  return (lg.r.headers.get("set-cookie") || "").split(";")[0];
}

test("save: list stored normalized + logged; bad value and pin conflict refused with a reason", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  const id = await keyId(KEY);
  const save = (profile) => call(env, "/admin/api/connection", { cookie, body: { id, profile: { tier: "read-write", enabled: true, ...profile } } });
  let { r, d } = await save({ token_access: "mine, de-zone" });
  assert.equal(r.status, 200, JSON.stringify(d));
  const stored = JSON.parse(env.STATE.m.get("profiles")).connections[id];
  assert.deepEqual(stored.token_access, ["main", "de-zone"]);
  const st = (await call(env, "/admin/api/state", { method: "GET", cookie })).d;
  assert.ok(st.log.some((e) => /GitHub tokens main de-zone/.test(e.what)), "event log names the tokens");
  ({ r, d } = await save({ token_access: "none" }));
  assert.equal(r.status, 400); assert.match(d.error, /switch the connection off/);
  ({ r, d } = await save({ token_access: "de-zone", token_choice: "user" }));
  assert.equal(r.status, 400); assert.match(d.error, /pinned to "user"/);
  assert.deepEqual(JSON.parse(env.STATE.m.get("profiles")).connections[id].token_access, ["main", "de-zone"], "refused saves change nothing");
  ({ r } = await call(env, "/admin/api/presets", { cookie, body: { action: "save", name: "friend only", fields: { tier: "read-write", token_access: "bad name!" } } }));
  assert.equal(r.status, 400, "presets validate it too");
});

test("page: field, preset notes, risk-ladder + connector presets in the state", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  const st = (await call(env, "/admin/api/state", { method: "GET", cookie })).d;
  assert.ok(st.builtin_presets["Like Copilot cloud agent (copilot/* branch, no merge)"]);
  assert.match(st.preset_notes["Risk 1: Reviewer (read-only)"], /^Risk 1 of 7/);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(js));
  for (const s of ['"GitHub tokens it may use"', 't("token_access"', "data-pnote", "presets.notes", 'token_access:g("token_access")']) assert.ok(js.includes(s), s);
});
