// Admin page: the connection "expires" cell is a date/time picker (browser local time) and is
// saved as a UTC ISO string; "never" clears it. These tests load the REAL page the Worker serves
// and run its helper line in a vm, so a change to the page code is what gets tested.
import test from "node:test";
import { connectionRequest } from "./connection-request.mjs";
import assert from "node:assert/strict";
import vm from "node:vm";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { keyId } from "../src/profiles.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
const ctx = { waitUntil() {} };
const base = "https://x.workers.dev";

function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function setup() {
  _resetMemory();
  return { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, TOOL_LISTING: "full" };
}
async function call(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
async function enabledEnv() {
  const env = setup();
  await call(env, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  return env;
}
async function pageHtml() {
  const env = await enabledEnv();
  const { r } = await call(env, "/admin", { method: "GET" });
  assert.equal(r.status, 200);
  return r.text();
}
function helpers(html) {
  const line = html.split("\n").find((l) => l.startsWith("const isoToLocal="));
  assert.ok(line, "page defines isoToLocal / localToIso on one line");
  return vm.runInNewContext(line + ";({isoToLocal,localToIso})", {});
}
function withTZ(tz, fn) {
  const old = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
}

test("expires cell is a datetime-local picker with a 'never' button, not a free-text ISO box", async () => {
  const html = await pageHtml();
  assert.match(html, /<input type="datetime-local" data-k="expires_at" value="'\+isoToLocal\(p\.expires_at\)\+'">/);
  assert.match(html, /data-a="noexp"/);
  assert.match(html, /expires \(your local time; empty = never\)/);
  assert.doesNotMatch(html, /expires \(ISO\)/);
  assert.doesNotMatch(html, /t\("expires_at"/, "old text box gone");
});

test("page helpers: UTC ISO <-> picker value round-trips in several time zones", async () => {
  const html = await pageHtml();
  const iso = "2026-12-10T04:00:00.000Z";
  const want = { UTC: "2026-12-10T04:00", "Asia/Kolkata": "2026-12-10T09:30", "America/New_York": "2026-12-09T23:00" };
  for (const [tz, local] of Object.entries(want)) {
    withTZ(tz, () => {
      const h = helpers(html);
      assert.equal(h.isoToLocal(iso), local, tz + " display");
      assert.equal(h.localToIso(local), iso, tz + " save");
    });
  }
});

test("page helpers: empty / bad values mean 'never' and never throw", async () => {
  const h = helpers(await pageHtml());
  assert.equal(h.isoToLocal(null), "");
  assert.equal(h.isoToLocal(""), "");
  assert.equal(h.isoToLocal("not a date"), "");
  assert.equal(h.localToIso(""), null);
  assert.equal(h.localToIso("junk"), null);
});

test('untouched expiry preserves exact ISO; explicit edit uses picker minutes; never clears', async () => {
  const html=await pageHtml();
  const line=html.split('\n').find(l=>l.startsWith('const readExpiry='));
  const read=vm.runInNewContext(line+';readExpiry',{localToIso:helpers(html).localToIso});
  const iso='2026-12-10T12:34:56.789Z';
  const input={value:helpers(html).isoToLocal(iso)};
  assert.equal(read(iso,input),iso);
  assert.equal(read(undefined,input),'2026-12-10T12:34:00.000Z');
  assert.equal(read(null,input),null);
  assert.equal(read(undefined,{value:''}),null);
  assert.ok(html.includes('expires_at:readExpiry(exactExpiry,g("expires_at"))'));
  assert.ok(html.includes('if(a==="noexp"){exactExpiry=null;g("expires_at").value="";edited();return}'));
  assert.ok(html.includes("if(ev.target.dataset.k==='expires_at')exactExpiry=undefined"));
});

test("the value the page sends is accepted by the API and shown back", async () => {
  const env = await enabledEnv();
  const { r } = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
  const id = await keyId(KEY);
  const html = await pageHtml();
  const value = withTZ("Asia/Kolkata", () => helpers(html).localToIso("2099-01-31T18:45"));
  assert.equal(value, "2099-01-31T13:15:00.000Z");
  const save = await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id, profile: { tier: "read-only", enabled: true, expires_at: value } }) });
  assert.equal(save.r.status, 200, JSON.stringify(save.d));
  const st = await call(env, "/admin/api/state", { method: "GET", cookie });
  const row = st.d.rows.find((x) => x.id === id);
  assert.equal(row.profile.expires_at, value);
  const never = await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id, profile: { tier: "read-only", enabled: true, expires_at: null } }) });
  assert.equal(never.r.status, 200);
  const st2 = await call(env, "/admin/api/state", { method: "GET", cookie });
  assert.equal(st2.d.rows.find((x) => x.id === id).profile.expires_at ?? null, null);
});
