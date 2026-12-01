// Regression (live trial 2026-12-01): GitHub variable ADMIN_LOGIN_MODE changed to "both" + ENABLE re-run, but the
// Worker still used its deploy-time copy ("either") and let the passcode alone log in. ENABLE now sends the mode.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";

const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";

function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const setup = (extra = {}) => { _resetMemory(); return { MCP_KEY: "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, ...extra }; };
async function call(env, path, body, headers = {}) {
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method: "POST", headers: { "content-type": "application/json", "x-admin": "1", ...headers }, body: JSON.stringify(body) }), env, { waitUntil() {} });
  let d = null; try { d = await r.clone().json(); } catch {}
  return { status: r.status, d };
}
const enable = async (env, extra = {}) => call(env, "/admin/control", { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT, ...extra }, { "x-runner-key": RUNNER_KEY });

test("ENABLE with mode 'both' beats a stale deploy-time 'either': passcode alone is refused", async () => {
  const env = setup({ ADMIN_LOGIN_MODE: "either" });
  const e = await enable(env, { mode: "both" });
  assert.equal(e.d.mode, "both");
  assert.equal((await call(env, "/admin/login", { passcode: PASSCODE })).status, 401);
  assert.equal((await call(env, "/admin/login", { password: MASTER })).status, 401);
  assert.equal((await call(env, "/admin/login", { passcode: PASSCODE, password: MASTER })).status, 200);
});

test("ENABLE with mode 'both' also beats an earlier page choice of 'either'", async () => {
  const env = setup();
  await enable(env);
  const s = JSON.parse(env.STATE.m.get("admin")); s.mode = "either"; env.STATE.m.set("admin", JSON.stringify(s));
  const e = await enable(env, { mode: "both" });
  assert.equal(e.d.mode, "both");
  assert.equal((await call(env, "/admin/login", { passcode: PASSCODE })).status, 401);
});

test("ENABLE without a mode keeps the earlier behaviour (deploy var / page choice)", async () => {
  const env = setup({ ADMIN_LOGIN_MODE: "either" });
  assert.equal((await enable(env, { mode: "" })).d.mode, "either");
  assert.equal((await call(env, "/admin/login", { passcode: PASSCODE })).status, 200);
});

test("ENABLE with a bad mode is refused and changes nothing", async () => {
  const env = setup();
  const e = await enable(env, { mode: "none" });
  assert.equal(e.status, 400);
  assert.equal(env.STATE.m.has("admin"), false);
});
