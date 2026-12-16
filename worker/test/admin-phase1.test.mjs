// Admin rebuild Phase 1 (2026-12-16): page-side fixes on the live (classic) page, found by the class A agent review
// (github-mcp-config docs/research/ADMIN-REBUILD-SPEC-2026-12-16.md, D2 D3 D8 D9 D11 D12 D13 D14 D15 D20).
// Page code is tested from the REAL page the Worker serves; APIs must stay unchanged (no new server enforcement here).
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { riskyChanges } from "../src/admin-status.js";
import { TIERS } from "../src/profiles.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
const ctx = { waitUntil() {} };
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
async function call(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
async function env1() {
  _resetMemory();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off" };
  await call(env, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  return env;
}
async function page() { const env = await env1(); const { r } = await call(env, "/admin/all", { method: "GET" }); assert.equal(r.status, 200); return r.text(); }
const script = (html) => html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
const tiers = TIERS;

test("D2: App command result - {error} with HTTP 200 is 'not run', never 'done'", async () => {
  const js = script(await page());
  const line = js.split("\n").find((l) => l.startsWith("function faOutcome("));
  assert.ok(line, "faOutcome helper on its own line");
  const f = vm.runInNewContext(line + ";faOutcome", {});
  assert.equal(f(200, { error: "runner asleep: started it, try again in about a minute" }, false), "not run: runner asleep: started it, try again in about a minute");
  assert.equal(f(200, { isError: true, text: "x" }, false), "refused / failed");
  assert.equal(f(200, { isError: false, text: "{}" }, false), "done");
  assert.equal(f(200, { isError: false, text: "{}" }, true), "preview ready (nothing was sent)");
  assert.equal(f(400, { error: "choose the App first (above)" }, false), "error 400: choose the App first (above)");
  assert.equal((js.match(/textContent=faOutcome\(s,d,dry\)/g) || []).length, 2, "REST and GraphQL runs both use it");
  assert.ok(!/"refused \/ failed":"done"/.test(js), "old status-only check gone");
});

test("D3: risky warning also catches comma-separated risk 5 / tokens; rebuilt from its own text it still works", () => {
  const a = { tier: "read-write", full_app: "off" };
  for (const v of ["5,-delete-*", "3,tokens", "5", "on", "risk:5 +perm:issues", "-delete-*,5"]) {
    assert.ok(riskyChanges(a, { ...a, full_app: v }, tiers).length > 0, v);
  }
  for (const v of ["3", "4 -delete-*", "2,+perm:issues", "15", "tokensX"]) {
    assert.deepEqual(riskyChanges(a, { ...a, full_app: v }, tiers).filter((x) => /App commands/.test(x)), [], v);
  }
  const rebuilt = vm.runInNewContext("var __name=(f)=>f;(" + riskyChanges.toString() + ")", {});
  assert.ok(rebuilt(a, { ...a, full_app: "5,-delete-*" }, tiers).some((x) => /risk 5/.test(x)), "self-contained (pasted into the page)");
});

test("D8: device sign-in start no longer writes the pairing code into Recent admin events", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  const line = src.split("\n").find((l) => l.includes('b.action === "device_start"'));
  assert.ok(line && !/user_code/.test(line), line);
  assert.match(line, /await saveState\(env, s\); return j\(r\);/, "the rest of the handler still runs");
});

test("D9: manifest callback keeps code+state in the address until the exchange is not a 401", async () => {
  const js = script(await page());
  const line = js.split("\n").find((l) => l.startsWith("async function fBack("));
  assert.ok(line);
  assert.ok(line.indexOf("if(s===401){fBack.done=0;") > 0 && line.indexOf("if(s===401)") < line.indexOf("history.replaceState"), "401 -> retry after login, address kept");
});

test("D11 / D12 / D13: page asks before Reset, before clearing the timer, before App commands ON for the server", async () => {
  const js = script(await page());
  assert.match(js, /if\(a==="reset"&&!confirm\("Reset this connection to the server default\?/);
  assert.match(js, /if\(mv===""\)\{\$\("tmsg"\)\.textContent="type the minutes first \(0 = no timer\)";return\}/);
  assert.match(js, /if\(Number\(mv\)===0&&!confirm\("Remove the auto-off timer\?/);
  assert.match(js, /if\(on!==false&&\$\("faon"\)\.checked&&!faWasOn&&!confirm\("Switch App commands ON for the whole server\?/);
  assert.match(js, /\$\("faon"\)\.checked=d\.cfg\.on;faWasOn=!!d\.cfg\.on/);
});

test("D11 / D12 / D13: APIs unchanged (Phase 1 adds no server enforcement)", async () => {
  const env = await env1();
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  const cookie = (lg.r.headers.get("set-cookie") || "").split(";")[0];
  assert.equal((await call(env, "/admin/api/timer", { cookie, body: { minutes: 0 } })).r.status, 200, "timer 0 still clears it");
  assert.equal((await call(env, "/admin/api/timer", { cookie, body: { minutes: 30 } })).r.status, 200);
});

test("D14: history Load fills the App commands box with policy TEXT, not [object Object]", async () => {
  const js = script(await page());
  const fapT = js.split("\n").find((l) => l.startsWith("function fapT("));
  const fill = js.split("\n").find((l) => l.startsWith("const fill="));
  assert.ok(fapT && fill);
  const box = { querySelector: (q) => (q === '[data-k="full_app"]' ? el : null) }; const el = { value: "" };
  vm.runInNewContext(fapT.split("var __name")[0] + ";" + fill + ";fill(box,{full_app:{max_risk:3,allow:['perm:issues'],deny:['delete-*']}})", { box });
  assert.equal(el.value, "3 +perm:issues -delete-*");
});

test("D15: a failed / off usage load clears the old data and disables the downloads", async () => {
  const js = script(await page());
  assert.match(js, /if\(s!==200\|\|d\.error\|\|!d\.enabled\)\{udata=null;\$\("ucsv"\)\.disabled=true;\$\("ujson"\)\.disabled=true\}/);
});

test("D20: fullapp route's error names every action", async () => {
  const env = await env1();
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  const cookie = (lg.r.headers.get("set-cookie") || "").split(";")[0];
  const { r, d } = await call(env, "/admin/api/fullapp", { cookie, body: { action: "nonsense" } });
  assert.equal(r.status, 400);
  for (const a of ["set", "policy", "count", "find", "schema", "accounts", "run", "graphql"]) assert.match(d.error, new RegExp("\\b" + a + "\\b"));
});

test("the page script still parses", async () => {
  const js = script(await page());
  assert.doesNotThrow(() => new Function(js));
});
