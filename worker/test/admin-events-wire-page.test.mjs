// Weekly admin-event files: the card on the admin page (Overview, under "Recent admin events").
// The page markup and CSS are checked as text; the card's script is cut out of the served page and run in a
// vm with a tiny stand-in for the document, against the real Worker routes and an in-memory GitHub.
// The real-browser run is worker/test-browser/admin-page.mjs (needs Chromium; not part of node --test).
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createHash } from "node:crypto";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { EVENTS_CFG_KEY, eventsIdle, _resetEventsMemory } from "../src/admin-events-routes.js";
import { AuthGuard } from "../src/auth-guard.js";
import { sealToken } from "../src/extra-tokens.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const PAT = "main-pat-value-that-must-never-leak", EXTRA = "extra-pat-value-0123456789", REPO = "me/site";
const ctx = { waitUntil() {} };
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
// The real AuthGuard class on an in-memory storage: the event queue lives in it (stored value "ev").
function guard(STATE) {
  const storage = new Map();
  let chain = Promise.resolve();
  const state = { storage: { get: async (k) => storage.get(k), put: async (k, v) => { storage.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => { storage.delete(k); }, list: async () => storage }, blockConcurrencyWhile: (fn) => (chain = chain.then(fn, fn)) };
  const obj = new AuthGuard(state, { STATE });
  return { storage, idFromName: () => "auth", get: () => ({ fetch: (u, init) => obj.fetch(new Request(u, init)) }) };
}
const QA = (env) => JSON.stringify(env.AUTH_GUARD.storage.get("ev") || { items: [] }); // everything the queue stores
const Q = (env) => JSON.stringify({ items: ((env.AUTH_GUARD.storage.get("ev") || {}).items || []).map((e) => ({ id: e.id, at: e.at, text: e.text, seq: e.seq })) }); // the waiting events
const blobSha = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex"); // the sha GitHub lists for these bytes
async function setup() {
  _resetMemory(); _resetEventsMemory();
  const STATE = kv();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: PAT, STATE, AUTH_GUARD: guard(STATE), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off" };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  await eventsIdle();
  return { env, cookie: (lg.headers.get("set-cookie") || "").split(";")[0] };
}
const pageOf = async (env, cookie, view = "all") => worker.fetch(new Request("https://x.workers.dev/admin/" + view, { headers: { cookie } }), env, ctx);

// One repo, one branch, the contents API (list / raw read / PUT with sha).
function github({ repo = REPO, branch = "main" } = {}) {
  const g = { files: new Map(), calls: [], status: 0, n: 0 };
  const res = (code, obj) => new Response(obj === null ? null : JSON.stringify(obj), { status: code, headers: { "content-type": "application/json" } });
  g.fetch = async (u, init = {}) => {
    const url = new URL(String(u));
    const method = init.method || "GET";
    const hdr = new Headers(init.headers || {});
    if (url.hostname !== "api.github.com") return res(404, {});
    g.calls.push(`${method} ${url.pathname}`);
    if (g.status) return res(g.status, { message: "refused <b>by</b> the test" });
    const p = decodeURIComponent(url.pathname);
    if (p === `/repos/${repo}/branches/${branch}`) return res(200, { name: branch });
    if (p === `/repos/${repo}`) return res(200, { full_name: repo });
    const pre = `/repos/${repo}/contents/`;
    if (!p.startsWith(pre)) return res(404, { message: "Not Found" });
    const path = p.slice(pre.length);
    if (method === "PUT") {
      const b = JSON.parse(init.body);
      const old = g.files.get(path);
      if ((old && b.sha !== blobSha(old.text)) || (!old && b.sha)) return res(409, { message: "sha does not match" });
      g.files.set(path, { text: Buffer.from(b.content, "base64").toString("utf8"), sha: `sha${++g.n}` });
      return res(old ? 200 : 201, { content: { path } });
    }
    const f = g.files.get(path);
    if (f) return /raw/.test(hdr.get("accept") || "") ? new Response(f.text, { status: 200 }) : res(200, { type: "file", path, sha: blobSha(f.text) });
    const kids = new Map();
    for (const [fp, v] of g.files) if (fp.startsWith(path + "/")) {
      const rest = fp.slice(path.length + 1), name = rest.split("/")[0];
      kids.set(name, rest.includes("/") ? { type: "dir", name, path: `${path}/${name}` } : { type: "file", name, path: fp, sha: blobSha(v.text), size: v.text.length });
    }
    return kids.size ? res(200, [...kids.values()]) : res(404, { message: "Not Found" });
  };
  return g;
}
const realFetch = globalThis.fetch;
test.beforeEach(() => { globalThis.fetch = async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });

// The card's script in a vm: $ gives stand-in elements, api calls the real Worker with the session cookie.
async function card(env, cookie) {
  const html = await (await pageOf(env, cookie)).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const a = js.indexOf("/* events card */"), b = js.indexOf("/* end events card */");
  assert.ok(a > 0 && b > a, "the card's script is in the page");
  const els = new Map();
  const $ = (id) => {
    if (!els.has(id)) {
      const e = { id, value: "", checked: false, hidden: false, disabled: false, dataset: {}, on: {}, h: "", onclick: null,
        addEventListener(t, f) { this.on[t] = f; }, insertAdjacentHTML(_, x) { this.h += x; }, scrollIntoView() {} };
      const set = (v) => { e.h = String(v); if (id === "evid") { const m = /value="([^"]*)" selected/.exec(e.h) || /value="([^"]*)"/.exec(e.h); e.value = m ? m[1] : ""; } };
      Object.defineProperty(e, "innerHTML", { get: () => e.h, set });
      Object.defineProperty(e, "textContent", { get: () => e.h.replace(/<[^>]*>/g, ""), set });
      els.set(id, e);
    }
    return els.get(id);
  };
  const t = { asked: [], told: [], answer: true, posts: [], loads: 0 };
  const api = async (p, body) => {
    if (body !== undefined) t.posts.push([p, body]);
    const r = await worker.fetch(new Request("https://x.workers.dev" + p, body === undefined ? { headers: { cookie } } : { method: "POST", headers: { cookie, "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify(body) }), env, ctx);
    let d = {}; try { d = await r.json(); } catch {}
    return { s: r.status, d };
  };
  const box = vm.createContext({ $, api, onPage: () => true, sugLoad: async () => ({ repos: ["me/*", "me/site", "me/other"] }), load: () => { t.loads++; },
    esc: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    confirm: (q) => { t.asked.push(q); return t.answer; }, alert: (q) => { t.told.push(q); } });
  vm.runInContext(js.slice(a, b), box);
  const run = (code) => vm.runInContext(code, box);
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); await eventsIdle(); };
  return { $, t, run, settle, els, html, js };
}
const shown = (c) => [...c.els.values()].map((e) => e.h + " " + e.value).join("\n");

test("page: the card is on the Overview page, under Recent admin events, with every control", async () => {
  const { env, cookie } = await setup();
  const r = await pageOf(env, cookie);
  const html = await r.text();
  const sec = html.slice(html.indexOf("<h2>Recent admin events</h2>"), html.indexOf('<div id="rwarn"'));
  assert.match(sec, /^<h2>Recent admin events<\/h2><ul id="log" class="muted"><\/ul>\s*<div class="evc" id="evcard">/);
  for (const id of ["evcard", "evon", "evrepo", "evrepos", "evbranch", "evid", "evsave", "evflush", "evmsg", "evstat", "evweeks", "evwmsg", "evview", "evvt", "evvl", "evmore", "evclose", "evvmsg"]) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, "one element with id " + id);
    assert.ok(sec.includes(`id="${id}"`), id + " is in the events section");
  }
  assert.match(sec, /<input id="evrepo" list="evrepos"/, "repository: pick from the list or type");
  assert.match(sec, /<select id="evid"><\/select>/);
  assert.match(sec, /<div id="evview" hidden>/, "the week viewer starts closed");
  assert.match(sec, /<h3>Older weeks<\/h3>/);
  for (const l of ["evon", "evrepo", "evbranch", "evid"]) assert.ok(sec.includes(`<label for="${l}"`) || sec.includes(`<label class="evchk" for="${l}"`), "a label for " + l);
  assert.doesNotMatch(sec, /type="password"|passcode|master password/i, "the card never asks for the password again");
  assert.doesNotMatch(sec.replace(/<[^>]*>/g, " "), /flush|outbox|KV|jsonl|ISO|cron/i, "plain words on the card");
  // the section belongs to the Overview page: shown there, hidden on the others
  const over = await (await pageOf(env, cookie, "overview")).text();
  const tok = await (await pageOf(env, cookie, "tokens")).text();
  const secTag = (h) => h.slice(h.lastIndexOf("<section", h.indexOf("<h2>Recent admin events</h2>")), h.indexOf("<h2>Recent admin events</h2>"));
  assert.doesNotMatch(secTag(over), / hidden/);
  assert.match(secTag(tok), / hidden/);
  assert.ok(tok.includes('id="evcard"'), "the ids stay in the document on every page (the script uses them)");
});

test("page: nonce-only CSP holds - no style attribute, no inline handler; the card's CSS covers phones and dark", async () => {
  const { env, cookie } = await setup();
  const r = await pageOf(env, cookie);
  const html = await r.text();
  const csp = r.headers.get("content-security-policy");
  assert.match(csp, /script-src 'nonce-[0-9a-f]+'; style-src 'nonce-[0-9a-f]+';/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.doesNotMatch(html, /\sstyle=\\?["']/, "no style attribute anywhere");
  const sec = html.slice(html.indexOf('<div class="evc" id="evcard">'), html.indexOf('<div id="rwarn"'));
  assert.doesNotMatch(sec, /\son[a-z]+=/, "no inline event handler");
  const css = html.slice(html.indexOf("<style"), html.indexOf("</style>"));
  assert.match(css, /\.evc\{[^}]*background:var\(--evb\);color:var\(--evf\)/, "the card sets its own background and text colour");
  assert.match(css, /@media \(prefers-color-scheme:dark\)\{\.evc\{--evb:#0d1117;--evf:#e6edf3;[^}]*color-scheme:dark\}\}/, "dark");
  assert.match(css, /@media \(max-width:600px\)\{\.evc\{[^}]*\}\.evg\{grid-template-columns:minmax\(0,1fr\)\}\.evc button\{min-height:2\.75rem\}/, "phones: one column, big buttons");
  assert.match(css, /\.evc\{[^}]*max-width:60rem/, "wide screens: the card does not stretch across a 2K screen");
  assert.match(css, /\.evl li\{[^}]*overflow-wrap:anywhere/, "a long event text wraps");
  // the script: nothing in it writes a style attribute or styles the card from code
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const mine = js.slice(js.indexOf("/* events card */"), js.indexOf("/* end events card */"));
  assert.doesNotMatch(mine, /style|cssText/);
  assert.doesNotThrow(() => new Function(js), "the whole page script still parses");
  assert.match(js, /rsLoaded=true;rsLoad\(\);rpLoad\(\);evLoad\(\)\}\}/, "the card loads once, with the page");
  assert.match(js, /\/\* end events card \*\/\nload\(\);/);
});

test("card: first load shows Off, the repository choices and the main token only", async () => {
  const { env, cookie } = await setup();
  const c = await card(env, cookie);
  await c.run("evLoad()");
  await c.settle();
  assert.equal(c.$("evon").checked, false);
  assert.equal(c.$("evrepo").value, "");
  assert.equal(c.$("evbranch").value, "main");
  assert.equal(c.$("evid").innerHTML, '<option value="main" selected>main token</option>');
  assert.match(c.$("evstat").textContent, /^Off · \d+ events are waiting to be written$/);
  assert.equal(c.$("evflush").disabled, true, "nothing to write to yet");
  assert.equal(c.$("evwmsg").textContent, "Choose a repository and save first.");
  assert.equal(c.$("evrepos").innerHTML, '<option value="me/site"><option value="me/other">', "the page's repository list, without the owner/* entries");
  assert.equal(c.t.posts.length, 0, "loading sends no save");
});

test("card: Save asks in a pop-up before switching on; Cancel sends nothing; no question when nothing risky changes", async () => {
  const { env, cookie } = await setup();
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = true;
  await c.$("evsave").onclick();
  assert.equal(c.t.told.length, 1, "on without a repository: a pop-up");
  assert.match(c.t.told[0], /Choose a repository first/);
  assert.equal(c.t.posts.length, 0);
  c.$("evrepo").value = " me/site ";
  c.t.answer = false;
  await c.$("evsave").onclick();
  assert.equal(c.t.asked.length, 1);
  assert.match(c.t.asked[0], /^Write every admin event to me\/site \(branch main\)\?\n\nThe files are kept for good\./);
  assert.match(c.t.asked[0], /use a private one/);
  assert.equal(c.t.posts.length, 0, "Cancel sends nothing");
  assert.equal(env.STATE.m.has(EVENTS_CFG_KEY), false);
  c.t.answer = true;
  await c.$("evsave").onclick();
  await c.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(c.t.posts.at(-1))), ["/admin/api/events", { action: "config", on: true, repo: "me/site", branch: "main", identity: "main" }]);
  assert.deepEqual(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)), { on: true, repo: "me/site", branch: "main", identity: "main", rev: 1 });
  assert.equal(c.$("evmsg").innerHTML, '<span class="ok">saved</span>');
  assert.equal(c.t.loads, 1, "the event list above is refreshed");
  assert.equal(c.$("evrepo").value, "me/site");
  assert.equal(c.$("evflush").disabled, false);
  assert.match(c.$("evstat").textContent, /^On · /);
  // the same values again, and switching off: no question
  const asked = c.t.asked.length;
  await c.$("evsave").onclick();
  c.$("evon").checked = false;
  await c.$("evsave").onclick();
  assert.equal(c.t.asked.length, asked);
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).on, false);
  // another branch while on: asked again
  c.$("evon").checked = true; c.$("evbranch").value = "history";
  c.t.answer = false;
  await c.$("evsave").onclick();
  assert.match(c.t.asked.at(-1), /\(branch history\)/);
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).on, false, "Cancel kept the stored settings");
  // a refused save shows the server's words, escaped, and stores nothing
  c.t.answer = true; c.$("evrepo").value = "<b>bad</b>";
  await c.$("evsave").onclick();
  assert.match(c.$("evmsg").innerHTML, /^<span class="err">repo must look like owner\/name<\/span>$/);
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).repo, "me/site");
});

test("card: Write now, the week list and the paged week viewer", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const lines = Array.from({ length: 120 }, (_, i) => JSON.stringify({ at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), text: i === 119 ? "newest <img src=x onerror=alert(1)>" : "old event " + i, seq: i + 1 }));
  g.files.set("events/2026/W01.jsonl", { text: lines.join("\n") + "\n", sha: "seed" });
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  await c.$("evsave").onclick();
  await c.settle();
  const waiting = JSON.parse(Q(env)).items.length;
  assert.ok(waiting >= 3);
  assert.match(c.$("evstat").textContent, new RegExp(`^On · ${waiting} events are waiting to be written$`));
  await c.$("evflush").onclick();
  await c.settle();
  assert.match(c.$("evmsg").innerHTML, /^<span class="ok">written to events\/\d{4}\/W\d{2}\.jsonl<\/span>$/);
  assert.equal(c.$("evflush").disabled, false);
  assert.match(c.$("evstat").textContent, /^On · nothing is waiting · last write \d{4}-\d\d-\d\d \d\d:\d\d UTC: worked$/);
  assert.equal(JSON.parse(Q(env)).items.length, 0);
  const weeks = [...c.$("evweeks").innerHTML.matchAll(/data-evw="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]]);
  assert.equal(weeks.length, 2);
  assert.deepEqual(weeks[1], ["events/2026/W01.jsonl", "2026-W01"], "newest week first, the old one last");
  assert.equal(c.$("evwmsg").textContent, "Choose a week to read it.");
  await c.$("evflush").onclick();
  assert.equal(c.$("evmsg").innerHTML, '<span class="ok">nothing new to write</span>');
  // the week buttons open the viewer (one click handler on the list)
  let opened = null;
  c.$("evweeks").on.click({ target: { closest: (sel) => { opened = sel; return { dataset: { evw: "events/2026/W01.jsonl" } }; } } });
  assert.equal(opened, "button[data-evw]");
  for (let i = 0; i < 200 && !/of 120/.test(c.$("evvmsg").textContent); i++) await new Promise((r) => setTimeout(r, 5));
  const count = () => c.$("evvl").innerHTML.split("<li>").length - 1;
  assert.equal(c.$("evview").hidden, false);
  assert.equal(c.$("evvt").textContent, "Week 2026-W01");
  assert.equal(count(), 50);
  assert.equal(c.$("evvmsg").textContent, "50 of 120 events, newest first");
  assert.equal(c.$("evmore").hidden, false);
  assert.match(c.$("evvl").innerHTML, /^<li><time>2026-01-01 01:59 UTC<\/time>newest &lt;img src=x onerror=alert\(1\)&gt;<\/li>/, "newest first; the text is escaped");
  assert.doesNotMatch(c.$("evvl").innerHTML, /<img/);
  await c.run("evOpen(evW.path,evW.next)");
  assert.equal(count(), 100);
  assert.equal(c.$("evmore").hidden, false);
  await c.run("evOpen(evW.path,evW.next)");
  assert.equal(count(), 120);
  assert.equal(c.$("evmore").hidden, true, "no more pages");
  assert.equal(c.$("evvmsg").textContent, "120 of 120 events, newest first");
  assert.match(c.$("evvl").innerHTML, /<li><time>2026-01-01 00:00 UTC<\/time>old event 0<\/li>$/, "the oldest is last, each event once");
  assert.equal(new Set(c.$("evvl").innerHTML.match(/old event \d+/g)).size, 119);
  c.$("evmore").onclick(); // nothing older: no request
  const n = g.calls.length;
  await c.settle();
  assert.equal(g.calls.length, n);
  c.$("evclose").onclick();
  assert.equal(c.$("evview").hidden, true);
});

test("card: GitHub refuses -> the error is shown in plain words (escaped), nothing is lost, Write now works again", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  await c.$("evsave").onclick();
  await c.settle();
  const before = Q(env);
  g.status = 403;
  await c.$("evflush").onclick();
  assert.match(c.$("evmsg").innerHTML, /^<span class="err">[^<]*GitHub refused \(403\)[^<]*&lt;b&gt;by&lt;\/b&gt;[^<]*<\/span>$/);
  assert.equal(c.$("evflush").disabled, false, "the button is ready for another try");
  assert.equal(Q(env), before);
  assert.match(c.$("evwmsg").innerHTML, /^<span class="err">/, "the week list says why it is empty");
  assert.match(c.$("evstat").textContent, /last write .* UTC: failed \(/);
  await c.run('evOpen("events/2026/W01.jsonl")');
  assert.match(c.$("evvmsg").innerHTML, /^<span class="err">/);
  assert.equal(c.$("evmore").hidden, true);
  g.status = 0;
  await c.$("evflush").onclick();
  assert.match(c.$("evmsg").innerHTML, /written to events\//);
  assert.equal(shown(c).includes(PAT), false);
});

test("card: the identity list holds names from the token page, never a token value", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  env.STATE.m.set("extra_tokens", JSON.stringify({ version: 1, tokens: [{ name: "cfgbot", ...(await sealToken(RUNNER_KEY, EXTRA)) }, { name: "histapp", kind: "app", app_id: "12345", ...(await sealToken(RUNNER_KEY, "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----")) }] }));
  const c = await card(env, cookie);
  await c.run("evLoad()");
  assert.equal(c.$("evid").innerHTML, '<option value="main" selected>main token</option><option value="cfgbot">cfgbot</option><option value="histapp">histapp</option>');
  c.$("evon").checked = true; c.$("evrepo").value = "me/site"; c.$("evid").value = "cfgbot";
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).identity, "cfgbot");
  assert.match(c.$("evid").innerHTML, /<option value="cfgbot" selected>cfgbot<\/option>/);
  await c.$("evflush").onclick();
  assert.match(c.$("evmsg").innerHTML, /written to/);
  for (const secret of [PAT, EXTRA]) assert.equal((shown(c) + c.html).includes(secret), false, secret);
  assert.equal(shown(c).includes("PRIVATE KEY"), false, "no key on the card");
  // the token is removed from the token page: the card still shows what is stored, and says so
  env.STATE.m.set("extra_tokens", JSON.stringify({ version: 2, tokens: [] }));
  await c.run("evLoad()");
  assert.match(c.$("evid").innerHTML, /<option value="cfgbot" selected>cfgbot \(no longer on the token page\)<\/option>$/);
});
