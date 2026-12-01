// TODO-6 "Worker vars via workflow call": GitHub variables applied at runtime through /admin/control {action:"settings"}
// (workflow worker-settings.yml and every deploy) instead of only at deploy time.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";

const RUNNER_KEY = "runner-key-gggggggggggg";
const KEY = "client-key-gggggggggggg";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const env = (extra = {}) => ({ RUNNER_KEY, MCP_KEY: KEY, GH_REPO: "o/r", MCP_GH_PAT: "p", STATE: kv(), AUDIT: "off", ...extra });
const control = (e, body, key = RUNNER_KEY) => worker.fetch(new Request("https://w.workers.dev/admin/control", {
  method: "POST", headers: { "content-type": "application/json", "x-runner-key": key }, body: JSON.stringify(body),
}), e, { waitUntil() {} });
const health = async (e) => (await worker.fetch(new Request("https://w.workers.dev/health", { headers: { "x-runner-key": RUNNER_KEY } }), e, { waitUntil() {} })).json();
const ping = (e, origin) => worker.fetch(new Request("https://w.workers.dev/mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, ...(origin ? { origin } : {}) },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
}), e, { waitUntil() {} });

test("needs the runner key; validates every value; refuses unknown keys; nothing saved on error", async () => {
  _resetMemory();
  const e = env();
  assert.equal((await control(e, { action: "settings", values: { PROFILES: "off" } }, "wrong-wrong-wrong")).status, 401);
  for (const values of [{ PROFILES: "maybe" }, { DEFAULT_TIER: "god" }, { AUDIT: "1" }, { MCP_ALLOWED_ORIGINS: "javascript:alert(1)" }, { MCP_KEY: "x" }, { PROFILES: "off", DEFAULT_TIER: "god" }]) {
    assert.equal((await control(e, { action: "settings", values })).status, 400, JSON.stringify(values));
  }
  assert.equal((await control(e, { action: "settings" })).status, 400);
  assert.equal(e.STATE.m.has("settings"), false);
});

test("applied at once in this instance and after the cache in others; wins over the deploy-time copy", async () => {
  _resetMemory();
  const e = env({ PROFILES: "on" });
  assert.equal((await health(e)).configured.profiles, true);
  const r = await control(e, { action: "settings", values: { PROFILES: "OFF", AUDIT: "on", DEFAULT_TIER: "read-write" }, source: "test" });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).applied, { PROFILES: "off", AUDIT: "on", DEFAULT_TIER: "read-write" });
  assert.equal((await health(e)).configured.profiles, false, "same instance: immediate");
  _resetSettings(); // another instance (cold cache) reads KV
  const h = await health(e);
  assert.equal(h.configured.profiles, false);
  assert.equal(h.configured.audit, true);
});

test("empty value = unset (built-in default), even if the deploy-time copy had a value", async () => {
  _resetMemory();
  const e = env({ MCP_ALLOWED_ORIGINS: "https://a.example" });
  assert.equal((await ping(e, "https://a.example")).status, 200);
  await control(e, { action: "settings", values: { MCP_ALLOWED_ORIGINS: "" } });
  assert.equal((await ping(e, "https://a.example")).status, 403, "deploy-time origin no longer allowed");
  await control(e, { action: "settings", values: { MCP_ALLOWED_ORIGINS: "https://b.example, http://localhost:6274" } });
  assert.equal((await ping(e, "http://localhost:6274")).status, 200);
  assert.equal((await ping(e)).status, 200, "no Origin still fine");
});

test("keys not sent keep the deploy-time value; secrets and bindings are untouched", async () => {
  _resetMemory();
  const e = env({ PROFILES: "off" });
  await control(e, { action: "settings", values: { AUDIT: "on" } });
  _resetSettings();
  const h = await health(e);
  assert.equal(h.configured.profiles, false, "PROFILES from deploy time");
  assert.equal(h.configured.kv, true);
  assert.equal(h.configured.mcp_key, true);
  assert.equal(h.configured.runner_key, true);
});
