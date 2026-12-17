// fix-admin-minor-1 (2026-12-17, click-every-button harness):
// GitHub Apps page, user sign-in section: the "user sign-in on" box (#duon) and the client-secret Save (#dusecsave)
// must not call the server while no App is chosen in #duapp; they say "choose an App first" in their own section.
// The two handlers are cut out of the served page and run in a vm with a tiny stand-in for the elements.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const ctx = { waitUntil() {} };
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
async function page(path) {
  _resetMemory();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: "pat", STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off" };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const r = await worker.fetch(new Request("https://x.workers.dev" + path), env, ctx);
  assert.equal(r.status, 200, path);
  return r.text();
}
const realFetch = globalThis.fetch;
test.before(() => { globalThis.fetch = async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });

function handler(html, start) {
  const line = html.split("\n").find((l) => l.startsWith(start));
  assert.ok(line, "handler not found: " + start);
  return line;
}
function run(code, appValue) {
  const el = {};
  const $ = (id) => (el[id] = el[id] || { value: "", checked: false, innerHTML: "", textContent: "" });
  $("duapp").value = appValue;
  const calls = [];
  const sb = { $, el, calls, esc: (x) => String(x), confirm: () => true, duFill() {}, api: async (p, b) => { calls.push(b); return { s: 200, d: { tokens: [] } }; } };
  vm.runInNewContext(code, sb);
  return sb;
}

for (const path of ["/admin/apps", "/admin/all"]) {
  test(`${path}: #duon and #dusecsave do nothing on the server without a chosen App`, async () => {
    const html = await page(path);
    // #duon: no App -> no call, box back as it was, message in #dumsg (same section)
    let sb = run(handler(html, '$("duon").onchange='), "");
    sb.$("duon").checked = true;
    await sb.$("duon").onchange();
    assert.equal(sb.calls.length, 0);
    assert.equal(sb.el.duon.checked, false);
    assert.match(sb.el.dumsg.innerHTML, /choose an App first/);
    // with an App the call goes out as before
    sb = run(handler(html, '$("duon").onchange='), "friend-app");
    sb.$("duon").checked = true;
    await sb.$("duon").onchange();
    assert.deepEqual(JSON.parse(JSON.stringify(sb.calls)), [{ action: "user_signin", name: "friend-app", on: true }]);
    // #dusecsave: no App -> no call, typed secret kept, message in #dusmsg
    sb = run(handler(html, '$("dusecsave").onclick='), "");
    sb.$("dusec").value = "s".repeat(40);
    await sb.$("dusecsave").onclick();
    assert.equal(sb.calls.length, 0);
    assert.equal(sb.el.dusec.value, "s".repeat(40));
    assert.match(sb.el.dusmsg.innerHTML, /choose an App first/);
    sb = run(handler(html, '$("dusecsave").onclick='), "friend-app");
    await sb.$("dusecsave").onclick();
    assert.equal(sb.calls.length, 1);
    assert.equal(sb.calls[0].action, "app_secret");
  });
}

test("#fmake answers (e.g. 409 name exists) land in #fmsg, next to the button in the same section", async () => {
  const html = await page("/admin/apps");
  const sec = html.split("<section").find((s) => s.includes('id="fmake"'));
  assert.ok(sec && sec.includes('data-v="apps"') && sec.includes('id="fmsg"'));
  const h = handler(html, '$("fmake").onclick=');
  assert.match(h, /if\(s!==200\)\{rmsg\("fmsg",s,d,""\);return\}/);
});
