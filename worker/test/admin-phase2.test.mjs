// Admin rebuild Phase 2 (2026-12-16): assessChange (worker/src/assess-change.js, gaAA01 spec + implementation) wired
// into the classic page's connection save, and the same assessment returned by the server as an additive `warnings`
// list. Owner rule: never refuse, never re-ask the password - the server only informs.
import test from "node:test";
import { connectionRequest } from "./connection-request.mjs";
import assert from "node:assert/strict";
import vm from "node:vm";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { assessChange } from "../src/assess-change.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const ctx = { waitUntil() {} };
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
async function call(env, path, { method = "POST", body, cookie, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { s: r.status, d, r };
}
async function setup() {
  _resetMemory();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", DEFAULT_TIER: "read-only" };
  await call(env, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  const cookie = (lg.r.headers.get("set-cookie") || "").split(";")[0];
  const st = (await call(env, "/admin/api/state", { method: "GET", cookie })).d;
  return { env, cookie, row: st.rows[0] };
}

test("server answers a widening save with warnings (additive, status 200, nothing refused)", async () => {
  const { env, cookie, row } = await setup();
  const base = { ...row.profile, tier: "read-only", repos: ["o/r"] };
  assert.equal((await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id: row.id, profile: base, base: row.profile }) })).s, 200);
  const r = await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id: row.id, profile: { ...base, tier: "full", repos: [] }, base }) });
  assert.equal(r.s, 200, "never refused");
  assert.ok(Array.isArray(r.d.warnings));
  assert.ok(r.d.warnings.some((w) => w.level === "danger" && w.field === "tier"), JSON.stringify(r.d.warnings));
  assert.ok(r.d.warnings.some((w) => w.level === "danger" && w.field === "repos"));
  for (const w of r.d.warnings) assert.deepEqual(Object.keys(w).sort(), ["field", "level", "text"]);
});

test("server: a narrowing save has no warn / danger items", async () => {
  const { env, cookie, row } = await setup();
  const r = await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id: row.id, profile: { ...row.profile, tier: "read-only" }, base: row.profile }) });
  assert.equal(r.s, 200);
  assert.deepEqual(r.d.warnings.filter((w) => w.level === "warn" || w.level === "danger"), []);
});

test("server: reset answers with the reset assessment (still 200)", async () => {
  const { env, cookie, row } = await setup();
  const base = { ...row.profile, tier: "read-only", repos: ["o/r"] };
  await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id: row.id, profile: base, base: row.profile }) });
  const r = await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id: row.id, reset: true, base }) });
  assert.equal(r.s, 200);
  assert.ok(Array.isArray(r.d.warnings));
  // re-review R10: an empty list must fail. The stored row (read-only, repos o/r) goes back to the read-only default,
  // so the answer names the reset itself and the lost repo limit.
  const sigs = r.d.warnings.map((w) => `${w.field}:${w.level}`);
  assert.ok(sigs.includes("reset:warn"), JSON.stringify(r.d.warnings));
  assert.ok(sigs.includes("repos:warn"), JSON.stringify(r.d.warnings));
  assert.match(r.d.warnings.find((w) => w.field === "reset").text, /^Reset: its stored settings are removed and it gets the server default \(level read-only\)/);
  assert.match(r.d.warnings.find((w) => w.field === "repos").text, /^Can READ every repository/);
  for (const w of r.d.warnings) assert.deepEqual(Object.keys(w).sort(), ["field", "level", "text"]);
});

test("page: the save flow uses assessChange (danger -> red sheet, warn -> one question, info -> next to 'saved')", async () => {
  const { env, cookie } = await setup();
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin/all", { headers: { cookie } }), env, ctx)).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  assert.match(js, /const ac=assessChange\("connection\.save",editor\.base\|\|\{\},body\.profile,\{tiers,now:Date\.now\(\),defaultTier:defTier,oauth:!!rr\.oauth,fullAppOn:faOnNow\(\)\}\);/);
  assert.match(js, /const dg=by\("danger"\),wn=by\("warn"\);if\(dg\.length\)\{pend=\{tr,k:key\};/);
  assert.match(js, /if\(wn\.length&&!confirm\("This save gives connection "\+id\+" MORE access:/);
  assert.match(js, /\(acInfo\?'<br><span class="muted">'\+esc\(acInfo\)\+'<\/span>':''\)/);
  assert.doesNotThrow(() => new Function(js));
});

test("spec row 34: the function pasted into the page gives the same answer as the module", async () => {
  const { env, cookie } = await setup();
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin/all", { headers: { cookie } }), env, ctx)).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const start = js.indexOf("function assessChange(");
  const src = assessChange.toString();
  assert.equal(js.slice(start, start + src.length), src, "exact text in the page");
  const shim = js.slice(js.indexOf("var __name="), js.indexOf("\n", js.indexOf("var __name=")));
  const pageFn = vm.runInNewContext(shim + "\n(" + src + ")", {});
  const tiers = ["read-only", "read-write", "full"];
  const cases = [
    [{ tier: "read-only" }, { tier: "full" }],
    [{ tier: "read-write", repos: ["o/r"] }, { tier: "read-write", repos: [] }],
    [{ tier: "read-write", full_app: "off" }, { tier: "read-write", full_app: "5,-delete-*" }],
    [{ tier: "full" }, { tier: "read-only" }],
    [{ tier: "read-write", enabled: false }, { tier: "read-write", enabled: true }],
  ];
  const J = (x) => JSON.parse(JSON.stringify(x)); // results come from another vm realm
  for (const [a, b] of cases) assert.deepEqual(J(pageFn("connection.save", a, b, { tiers, now: 1797390000000 })), J(assessChange("connection.save", a, b, { tiers, now: 1797390000000 })));
});

test("R8: approval on the red sheet is bound to the exact reviewed request (id + base + proposal + from_history)", async () => {
  const { env, cookie } = await setup();
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin/all", { headers: { cookie } }), env, ctx)).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  // Yes stores the reviewed body's JSON on the row; the next save only skips the questions when the rebuilt body
  // (fresh form values + fresh base from the last load) is byte-identical. Any edit, refresh or row switch = assess again.
  assert.match(js, /\$\("rwyes"\)\.onclick=\(\)=>\{const t=pend;pend=null;\$\("rwarn"\)\.style\.display="none";if\(t\)\{t\.tr\.dataset\.ok=t\.k;/);
  // the key also covers the assessment shown (a context refresh, e.g. App commands switched on, that adds an item
  // while the sheet is open = asked again, gaOA01 final review)
  assert.match(js, /const key=JSON\.stringify\(\[body,ac\.items\]\);const okd=tr\.dataset\.ok===key;delete tr\.dataset\.ok;if\(!okd\)\{/);
  assert.ok(js.indexOf("const key=JSON.stringify([body,ac.items])") > js.indexOf("from_history:tr.dataset.fh"), "the key covers from_history");
  assert.doesNotMatch(js, /dataset\.ok="1"/, "no blanket approval flag any more");
  // Cancel sends nothing
  assert.match(js, /\$\("rwno"\)\.onclick=\(\)=>\{pend=null;\$\("rwarn"\)\.style\.display="none"\};/);
  // reset is assessed on the page too, with the real default tier
  assert.match(js, /assessChange\("connection\.reset",editor\.base\|\|\{\},null,\{tiers,now:Date\.now\(\),defaultTier:defTier,oauth:!!rr\.oauth,fullAppOn:faOnNow\(\)\}\)/);
  assert.match(js, /defTier=d\.default_tier;/);
});

test("R8: the server passes the App-commands switch (off -> the info line that nothing happens yet)", async () => {
  const { env, cookie, row } = await setup();
  const base = { ...row.profile, tier: "read-write", repos: ["o/r"] };
  await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id: row.id, profile: base, base: row.profile }) });
  const r = await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id: row.id, profile: { ...base, full_app: "3" }, base }) });
  assert.equal(r.s, 200);
  assert.ok(r.d.warnings.some((w) => w.field === "full_app" && w.level === "info" && /App commands are OFF for the whole server/.test(w.text)), JSON.stringify(r.d.warnings));
});
