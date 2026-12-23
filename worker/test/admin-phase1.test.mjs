// Admin rebuild Phase 1 (2026-12-16): page-side fixes on the live (classic) page, found by the class A agent review
// (github-mcp-config docs/research/ADMIN-REBUILD-SPEC-2026-12-16.md, D2 D3 D8 D9 D11 D12 D13 D14 D15 D20).
// Page code is tested from the REAL page the Worker serves; APIs must stay unchanged (no new server enforcement here).
import test from "node:test";
import { connectionRequest } from "./connection-request.mjs";
import assert from "node:assert/strict";
import vm from "node:vm";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { riskyChanges } from "../src/admin-status.js";
import { TIERS } from "../src/profiles.js";
import { catalog } from "../src/full-app.js";
import { readFileSync } from "node:fs";
import { sealToken } from "../src/extra-tokens.js";
import { DEVICE_KV } from "../src/app-device.js";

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

test('classic App execution sends confirm only after acceptance, never on a preview',async()=>{
  const js=script(await page());
  const handlers=js.slice(js.indexOf('const faGql='),js.indexOf('$("fagdry").onclick'))+
    js.slice(js.indexOf('const faArgs='),js.indexOf('$("fadry").onclick'));
  for(const [risk,graphql] of [[1,'query { viewer { login } }'],[4,'mutation { example }'],[5,'mutation { example }']]){
    const sent=[],dialogs=[],nodes={};
    let accept=false;
    const {faRun,faGql}=vm.runInNewContext(handlers+';({faRun,faGql})',{
      faCmd:{risk,command:'fixture'},document:{querySelectorAll:()=>[]},
      $:id=>nodes[id]??={value:id==='fagq'?graphql:''},
      confirm:message=>{dialogs.push(message);return accept},
      api:async(path,body)=>{sent.push(body);return {s:200,d:{text:'ok'}}}
    });
    for(const run of [faRun,faGql]){
      sent.length=dialogs.length=0;
      accept=false;
      await run(true);
      assert.equal(dialogs.length,0);
      assert.equal(sent[0].dry_run,true);
      assert.equal(Object.hasOwn(sent[0],'confirm'),false);
      await run(false);
      assert.equal(dialogs.length,1);
      assert.equal(sent.length,1);
      assert.equal(nodes[run===faRun?'farmsg':'fagmsg'].textContent,'Not run - cancelled');
      accept=true;
      await run(false);
      assert.equal(dialogs.length,2);
      assert.equal(sent.length,2);
      assert.equal(sent[1].confirm,true);
      assert.equal(sent[1].dry_run,false);
    }
  }
});

test("D2: App command result - {error} with HTTP 200 is 'not run', never 'done'", async () => {
  const js = script(await page());
  const line = js.split("\n").find((l) => l.startsWith("function faOutcome("));
  assert.ok(line, "faOutcome helper on its own line");
  const f = vm.runInNewContext(line + ";faOutcome", {});
  assert.equal(f(200, { error: "runner asleep: started it, try again in about a minute" }, false), "not run: runner asleep: started it, try again in about a minute");
  // review F1: an error after the request reached the runner may hide a run that happened -> never "not run"
  assert.equal(f(200, { error: "timeout", outcome_unknown: true }, false), "outcome unknown - check before you run it again: timeout");
  assert.equal(f(200, { error: "timeout", outcome_unknown: true }, true), "not run: timeout", "a dry run sends nothing");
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

test("D8 (review F6): device_start via the admin route - the answer has the pairing code, the stored events do not", async () => {
  const env = await env1();
  const cookie = await login(env);
  const pem = await sealToken(RUNNER_KEY, "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n");
  await env.STATE.put("extra_tokens", JSON.stringify({ version: 1, prefer_default: "mine", tokens: [{ name: "full", kind: "app", app_id: "9", ...pem, prefer: "default", use: "off", client_id: "Iv23abc", user_signin: true }] }));
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).endsWith("/login/device/code")
    ? new Response(JSON.stringify({ device_code: "DC1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 }), { status: 200, headers: { "content-type": "application/json" } })
    : new Response("{}", { status: 404 });
  try {
    const { r, d } = await call(env, "/admin/api/tokens", { cookie, body: { action: "device_start", name: "full" } });
    assert.equal(r.status, 200, JSON.stringify(d));
    assert.equal(d.user_code, "ABCD-1234", "the sign-in step still shows it");
  } finally { globalThis.fetch = real; }
  const leaked = [...env.STATE.m.entries()].filter(([k, v]) => k !== DEVICE_KV("full") && String(v).includes("ABCD-1234")).map(([k]) => k);
  assert.deepEqual(leaked, [], "no admin event / state entry holds the code");
  assert.ok([...env.STATE.m.values()].some((v) => String(v).includes('App \\"full\\": user sign-in started')), "the event itself is still written");
});

test("D9: manifest callback keeps code+state in the address until the exchange is not a 401", async () => {
  const js = script(await page());
  const line = js.split("\n").find((l) => l.startsWith("async function fBack("));
  assert.ok(line);
  assert.ok(line.includes('$("fmsg").textContent=$("lmsg").textContent="log in to finish'), "review F8: hint also next to the login box");
  assert.ok(line.indexOf("if(s===401){fBack.done=0;") > 0 && line.indexOf("if(s===401)") < line.indexOf("history.replaceState"), "401 -> retry after login, address kept");
});

test("D11 / D12 / D13: page asks before Reset, before clearing the timer, before App commands ON for the server", async () => {
  const js = script(await page());
  assert.match(js, /if\(a==="reset"\)\{const rr=rowsById\[id\]\|\|\{\};const ac=assessChange\("connection\.reset",[\s\S]{0,400}?if\(!confirm\("Reset this connection to the server default\?/);
  assert.match(js, /if\(mv===""\)\{\$\("tmsg"\)\.textContent="type the minutes first \(0 = no timer\)";return\}/);
  assert.match(js, /if\(Number\(mv\)===0&&!confirm\("Remove the auto-off timer\?/);
  assert.match(js, /if\(on!==false&&\$\("faon"\)\.checked&&!faWasOn&&!confirm\("Switch App commands ON for the whole server\?/);
  assert.match(js, /\$\("faon"\)\.checked=d\.cfg\.on;faWasOn=!!d\.cfg\.on/);
});

async function login(env) {
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  assert.equal(lg.r.status, 200);
  return (lg.r.headers.get("set-cookie") || "").split(";")[0];
}

test("D11 / D12 / D13: APIs unchanged (Phase 1 adds no server enforcement)", async () => {
  const env = await env1();
  const cookie = await login(env);
  assert.equal((await call(env, "/admin/api/timer", { cookie, body: { minutes: 0 } })).r.status, 200, "timer 0 still clears it");
  assert.equal((await call(env, "/admin/api/timer", { cookie, body: { minutes: 30 } })).r.status, 200);
  assert.equal((await call(env, "/admin/api/timer", { cookie, body: { minutes: null } })).r.status, 200, "no timer");
  // D11: reset needs no confirm field
  const rs = await call(env, "/admin/api/connection", { cookie, body: await connectionRequest(env, { id: "0123456789abcdef", reset: true }) });
  assert.equal(rs.r.status, 200, JSON.stringify(rs.d));
  // D13: switching App commands on is still a plain request (no App chosen -> the old 400, not a new 409)
  const fa = await call(env, "/admin/api/fullapp", { cookie, body: { action: "set", on: true } });
  assert.notEqual(fa.r.status, 409);
});

test("review F1: run with no runner answers 200 {error} WITHOUT outcome_unknown (nothing was sent)", async () => {
  const env = await env1();
  const cookie = await login(env);
  await env.STATE.put("full_app_cfg", JSON.stringify({ on: false, app: "svm-mcp-full", at: null }));
  const name = [...catalog().keys()][0];
  const { r, d } = await call(env, "/admin/api/fullapp", { cookie, body: { action: "run", command: name, params: {}, confirm: true } });
  assert.equal(r.status, 200);
  assert.match(d.error, /^runner asleep/);
  assert.equal(d.outcome_unknown, undefined);
});

test("review F1/F2: runnerFullApp marks errors after sending, and a reply without a result is not 'done'", () => {
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("export async function runnerFullApp"), src.indexOf("export async function runnerUsage"));
  assert.match(fn, /if \(!m\.result \|\| typeof m\.result !== "object"\) return \{ error: "no result from the runner \(HTTP " \+ r\.status \+ "\)", outcome_unknown: true \}/);
  const code = fn.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.equal((code.match(/outcome_unknown: true/g) || []).length, 3, "JSON-RPC error, no result, thrown");
  assert.ok(!/runner asleep[^\n]*outcome_unknown/.test(fn), "asleep = certainly not run");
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
  // review F3/F7: cleared FIRST, so a thrown load (timeout) or a bad date range also leaves nothing old to download
  assert.match(js, /async function uLoad0\(\)\{udata=null;\$\("ucsv"\)\.disabled=true;\$\("ujson"\)\.disabled=true;const uq=uQuery\(\);/);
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
