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
    if (p === `/repos/${repo}`) return res(200, { full_name: repo, private:true });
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
test.beforeEach(() => { globalThis.fetch = async u => [`https://api.github.com/repos/${REPO}`,"https://api.github.com/repos/me/other"].includes(String(u)) ? Response.json({private:true}) : new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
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
// Waits for a REAL condition instead of a fixed number of timer ticks: a click that is deliberately not awaited
// (its last request is held by the test) does asynchronous work (digests, the lock, KV) that settle()'s five 0 ms
// timers do not cover. Polls up to ms; the caller's assertions follow unchanged, so a condition that never comes
// true still fails there (and here, with its name).
async function until(cond, what, ms = 15000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) assert.fail(`waited ${ms} ms for: ${what}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}

test("page: the card is on the Overview page, under Recent admin events, with every control", async () => {
  const { env, cookie } = await setup();
  const r = await pageOf(env, cookie);
  const html = await r.text();
  const sec = html.slice(html.indexOf("<h2>Recent admin events</h2>"), html.indexOf('<div id="rwarn"'));
  assert.match(sec, /^<h2>Recent admin events<\/h2><ul id="log" class="muted"><\/ul>\s*<div class="evc" id="evcard">/);
  for (const id of ["evcard", "evon", "evrepo", "evrepos", "evbranch", "evwith", "evsave", "evflush", "evmsg", "evstat", "evweeks", "evwmsg", "evview", "evvt", "evvl", "evmore", "evclose", "evvmsg"]) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, "one element with id " + id);
    assert.ok(sec.includes(`id="${id}"`), id + " is in the events section");
  }
  assert.match(sec, /<input id="evrepo" list="evrepos"/, "repository: pick from the list or type");
  assert.doesNotMatch(html, /id="evid"|<select[^>]*id="ev/, "no choice of who writes: the main token only");
  assert.match(sec, /<span>Written with<\/span><span id="evwith">the main token<\/span>/);
  assert.match(sec, /<div id="evview" hidden>/, "the week viewer starts closed");
  assert.match(sec, /<h3>Older weeks<\/h3>/);
  for (const l of ["evon", "evrepo", "evbranch"]) assert.ok(sec.includes(`<label for="${l}"`) || sec.includes(`<label class="evchk" for="${l}"`), "a label for " + l);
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
  assert.deepEqual(JSON.parse(JSON.stringify(c.t.posts.at(-1))), ["/admin/api/events", { action: "config", on: true, repo: "me/site", branch: "main", identity: "main", rev: 0 }]);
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

test("card: 'Written with' offers the main token only, even when the token page holds tokens and Apps; no token value on the card", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  env.STATE.m.set("extra_tokens", JSON.stringify({ version: 1, tokens: [{ name: "cfgbot", ...(await sealToken(RUNNER_KEY, EXTRA)) }, { name: "histapp", kind: "app", app_id: "12345", ...(await sealToken(RUNNER_KEY, "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----")) }] }));
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).identity, "main");
  await c.$("evflush").onclick();
  assert.match(c.$("evmsg").innerHTML, /written to/);
  for (const secret of [PAT, EXTRA]) assert.equal((shown(c) + c.html).includes(secret), false, secret);
  assert.equal(shown(c).includes("PRIVATE KEY"), false, "no key on the card");
});

// ---------------------------------------------------------------- piece 5: S11 / S12

test("card S12: Save and Write now are off until the first confirmed load, and a click before it sends nothing", async () => {
  const { env, cookie } = await setup();
  const html = await (await pageOf(env, cookie)).text();
  assert.match(html, /<button type="button" id="evsave" disabled>Save<\/button> <button type="button" id="evflush" disabled>Write now<\/button> <button type="button" id="evretry" hidden>Try again<\/button> <button type="button" id="evack" hidden>I have checked the week list<\/button>/, "off in the markup itself");
  const c = await card(env, cookie);
  assert.equal(c.$("evsave").disabled, true); assert.equal(c.$("evflush").disabled, true);
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  await c.$("evsave").onclick(); await c.$("evflush").onclick();
  assert.equal(c.t.posts.length, 0); assert.equal(c.t.asked.length, 0); assert.equal(c.t.told.length, 0);
  // the first load fails: still off, the reason is shown, "Try again" appears
  c.run("var api0 = api; api = async () => ({ s: 503, d: { error: 'not reachable <now>' } })");
  await c.run("evLoad()");
  assert.equal(c.$("evsave").disabled, true); assert.equal(c.$("evflush").disabled, true);
  assert.equal(c.$("evmsg").innerHTML, '<span class="err">not reachable &lt;now&gt;</span>');
  assert.match(c.$("evstat").textContent, /^The settings could not be loaded\. Nothing can be saved or written until they are\.$/);
  assert.equal(c.$("evretry").hidden, false);
  await c.$("evsave").onclick();
  assert.equal(c.t.posts.length, 0);
  // Try again works: the buttons come on (no repository saved yet -> Write now stays off)
  c.run("api = api0");
  c.$("evon").checked = false; c.$("evrepo").value = "";
  await c.$("evretry").onclick();
  assert.equal(c.$("evretry").hidden, true);
  assert.equal(c.$("evsave").disabled, false);
  assert.equal(c.$("evflush").disabled, true);
  assert.equal(c.$("evmsg").textContent, "");
  assert.match(c.$("evnote").textContent, /^Saved: off, no repository yet$/);
});

test("card S12: a failed reload keeps what was typed and what was loaded; Save sends the revision shown; a stale revision changes nothing and says so in a pop-up", async () => {
  const { env, cookie } = await setup();
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  await c.$("evsave").onclick();
  await c.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(c.t.posts.at(-1)[1])), { action: "config", on: true, repo: "me/site", branch: "main", identity: "main", rev: 0 }, "the first save carries revision 0");
  assert.match(c.$("evnote").textContent, /^Saved: on, me\/site, branch main$/);
  // typing, then a reload that fails
  c.$("evrepo").value = "me/other"; c.$("evrepo").on.input();
  c.run("var api0 = api; api = async () => ({ s: 500, d: { error: 'boom' } })");
  assert.equal(await c.run("evLoad()"), false);
  assert.equal(c.$("evrepo").value, "me/other", "what was typed is still there");
  assert.equal(c.$("evon").checked, true);
  assert.match(c.$("evnote").textContent, /^Saved: on, me\/site, branch main · You changed the fields above\. Save first: Write now uses what is saved\.$/, "what was loaded before is still shown");
  assert.equal(c.$("evsave").disabled, false, "the earlier confirmed load still stands");
  assert.equal(c.$("evretry").hidden, false);
  c.run("api = api0");
  // a reload that works does not wipe unsaved typing either
  assert.equal(await c.run("evLoad()"), true);
  assert.equal(c.$("evrepo").value, "me/other");
  // meanwhile another tab saved something else -> this page's revision (1) is old
  const other = await worker.fetch(new Request("https://x.workers.dev/admin/api/events", { method: "POST", headers: { cookie, "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ action: "config", on: true, repo: "me/site", branch: "history", identity: "main" }) }), env, ctx);
  assert.equal(other.status, 200);
  await eventsIdle();
  const stored = env.STATE.m.get(EVENTS_CFG_KEY);
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(c.t.posts.at(-1)[1].rev, 1);
  assert.equal(env.STATE.m.get(EVENTS_CFG_KEY), stored, "nothing was changed");
  assert.match(c.$("evmsg").innerHTML, /^<span class="err">The saved settings changed since this page loaded them\. Nothing was changed\./);
  assert.match(c.t.told.at(-1), /^Someone saved other settings in the meantime\. Nothing was changed\./);
  assert.equal(c.$("evrepo").value, "me/other", "the typed values are kept");
  assert.match(c.$("evnote").textContent, /^Saved: on, me\/site, branch history · You changed/, "and the card shows what IS saved now");
  // saving again now goes through with the new revision
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(c.t.posts.at(-1)[1].rev, 2);
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).repo, "me/other");
  assert.equal(c.$("evmsg").innerHTML, '<span class="ok">saved</span>');
  assert.doesNotMatch(c.js.slice(c.js.indexOf("/* events card */"), c.js.indexOf("/* end events card */")), /password|passcode|prompt\(/i, "the card never asks for a password");
});

test("card S11: Write now is off while the form differs from what is saved, and asks in a pop-up naming the SAVED repository, branch, the number waiting and 'kept forever'; Cancel sends nothing", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  await c.$("evsave").onclick();
  await c.settle();
  await c.run("evLoad()");
  assert.equal(c.$("evflush").disabled, false);
  // dirty: every field counts
  for (const [id, set, back] of [["evrepo", (e) => { e.value = "me/elsewhere"; }, (e) => { e.value = "me/site"; }], ["evbranch", (e) => { e.value = "history"; }, (e) => { e.value = "main"; }], ["evon", (e) => { e.checked = false; }, (e) => { e.checked = true; }]]) {
    set(c.$(id)); c.$(id).on.input();
    assert.equal(c.$("evflush").disabled, true, id + " changed -> Write now is off");
    assert.match(c.$("evnote").textContent, /Save first: Write now uses what is saved\.$/);
    const n = c.t.posts.length, a = c.t.asked.length;
    await c.$("evflush").onclick();
    assert.equal(c.t.posts.length, n, "a click all the same sends nothing"); assert.equal(c.t.asked.length, a);
    back(c.$(id)); c.$(id).on.change();
    assert.equal(c.$("evflush").disabled, false, id + " back -> on again");
  }
  // the pop-up
  const waiting = JSON.parse(Q(env)).items.length;
  assert.ok(waiting > 1);
  c.t.answer = false;
  const posts = c.t.posts.length, calls = g.calls.length;
  await c.$("evflush").onclick();
  await c.settle();
  assert.equal(c.t.asked.at(-1), "Write the waiting events now?\n\nRepository: me/site\nBranch: main\nWaiting: " + waiting + " events\n\nWhat is written is kept forever: lines are only added to the files, never changed or removed.");
  assert.equal(c.t.posts.length, posts, "Cancel sends nothing");
  assert.equal(g.calls.length, calls, "and nothing goes to GitHub");
  assert.equal(JSON.parse(Q(env)).items.length, waiting);
  c.t.answer = true;
  await c.$("evflush").onclick();
  await c.settle();
  { const [path, body] = JSON.parse(JSON.stringify(c.t.posts.at(-1)));
    assert.equal(path, "/admin/api/events"); assert.match(body.op, /^op-[0-9a-f]{24}$/, "an id for this click");
    assert.deepEqual({ ...body, op: "" }, { action: "flush", rev: 1, op: "" }); }
  assert.match(c.$("evmsg").innerHTML, /^<span class="ok">written to events\//);
  assert.equal(JSON.parse(Q(env)).items.length, 0);
  // switched off: one write by hand, said so in the pop-up
  c.$("evon").checked = false; c.$("evon").on.change();
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(c.$("evflush").disabled, false);
  c.t.answer = false;
  await c.$("evflush").onclick();
  assert.match(c.t.asked.at(-1), /Waiting: 1 event\n\nWriting is switched off\. This is one write by hand; it stays off afterwards\.\n\nWhat is written is kept forever/);
});

test("card S12: the status line says what is not known, what is running, unconfirmed settings and lost receipts; unconfirmed settings switch both buttons off", async () => {
  const { env, cookie } = await setup();
  const c = await card(env, cookie);
  const show = async (d) => { c.run("api = async () => (" + JSON.stringify({ s: 200, d }) + ")"); await c.run("evLoad(true)"); return c.$("evstat").textContent; };
  const base = { cfg: { on: true, repo: "me/site", branch: "main", identity: "main", rev: 3 }, outbox: { count: 2, unqueued: 1, dropped: 0 }, receipts: { kept: 1, dropped: 0, max: 300 }, last: null, identities: ["main"], weeks: [] };
  assert.equal(await show(base), "On · 3 events are waiting to be written");
  assert.equal(c.$("evsave").disabled, false); assert.equal(c.$("evflush").disabled, false);
  assert.equal(await show({ ...base, outbox: null, outbox_error: "the queue could not be reached" }), "On · how many events are waiting is not known (the queue could not be reached)");
  c.t.answer = false;
  await c.$("evflush").onclick();
  assert.match(c.t.asked.at(-1), /\nWaiting: not known\n/, "the pop-up does not make up a number");
  assert.equal(await show({ ...base, outbox: { count: 2, unqueued: 0, dropped: 4, busy: true } }), "On · 2 events are waiting to be written · a write is running · 4 old events were dropped (at most 500 can wait)");
  assert.equal(await show({ ...base, receipts: { kept: 0, dropped: 7, max: 300 } }), "On · 3 events are waiting to be written · 7 events were lost before they could be queued");
  assert.equal(await show({ ...base, cfg_unconfirmed: true }), "On · the saved settings could not be confirmed just now, so nothing can be saved or written until they can · 3 events are waiting to be written");
  assert.equal(c.$("evsave").disabled, true); assert.equal(c.$("evflush").disabled, true);
  const n = c.t.asked.length;
  await c.$("evsave").onclick(); await c.$("evflush").onclick();
  assert.equal(c.t.asked.length, n, "and a click does nothing");
  assert.equal(await show({ ...base, cfg: { ...base.cfg, on: false }, last: { at: "2026-12-16T10:00:00.000Z", by: "page", ok: false, wrote: [], error: "no access" } }), "Off · 3 events are waiting to be written · last write 2026-12-16 10:00 UTC: failed (no access)");
  assert.equal(c.$("evsave").disabled, false, "confirmed again -> on again");
});

// ---------------------------------------------------------------- piece 6: S12 - requests that fail on the way

// `how`: what happens to the card's requests - "lost-after" = the server gets and handles it, the answer never arrives
const net = (c, how) => c.run(`if (typeof api0 === "undefined") { var api0 = api; var evSent = []; } api = async (p, b, ms) => { if (b) evSent.push(b); const h = (${how})(p, b); if (h === "down") throw new Error("network"); if (h === "lost-after") { await api0(p, b, ms); throw new Error("network"); } return api0(p, b, ms); }`);
const isPost = (action) => `(p, b) => (b && b.action === "${action}" ? "@" : "ok")`;

test("card S12: a first load that fails on the way leaves the card off with 'Try again'; nothing stays stuck", async () => {
  const { env, cookie } = await setup();
  const c = await card(env, cookie);
  net(c, `() => "down"`);
  assert.equal(await c.run("evLoad()"), false, "no exception leaves the card");
  assert.equal(c.$("evsave").disabled, true); assert.equal(c.$("evflush").disabled, true);
  assert.equal(c.$("evretry").hidden, false);
  assert.match(c.$("evmsg").textContent, /^The server could not be reached\. Nothing was loaded/);
  assert.match(c.$("evstat").textContent, /^The settings could not be loaded\./);
  net(c, `() => "ok"`);
  await c.$("evretry").onclick();
  assert.equal(c.$("evsave").disabled, false); assert.equal(c.$("evretry").hidden, true);
});

test("card S12: Save whose answer is lost - the card is not left busy, says 'outcome unknown', reads back what is saved and then says which it was", async () => {
  const { env, cookie } = await setup();
  const c = await card(env, cookie);
  await c.run("evLoad()");
  // (a) the server saved, the answer was lost
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  net(c, isPost("config").replace('"@"', '"lost-after"'));
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).repo, "me/site", "it WAS saved");
  assert.equal(c.$("evmsg").innerHTML, '<span class="ok">saved (the answer was lost on the way; this was read back from the server)</span>');
  assert.equal(c.$("evsave").disabled, false, "not stuck"); assert.equal(c.$("evflush").disabled, false);
  assert.match(c.$("evnote").textContent, /^Saved: on, me\/site, branch main$/);
  assert.equal(c.t.loads, 1);
  assert.doesNotMatch(c.$("evmsg").textContent, /did not save|not saved/i);
  // (b) the request never got there
  c.$("evbranch").value = "history"; c.$("evbranch").on.input();
  c.t.answer = true;
  net(c, isPost("config").replace('"@"', '"down"'));
  const stored = env.STATE.m.get(EVENTS_CFG_KEY);
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(env.STATE.m.get(EVENTS_CFG_KEY), stored);
  // piece 8d: the old revision at the read-back does not prove the save will not arrive - unknown, not "nothing is saved"
  assert.equal(c.$("evmsg").textContent, "Outcome unknown - the save may still arrive. At the last read the saved settings were still the old ones. Reload in a moment (press Try again) before you save again. What you typed is still here; nothing is sent again by itself.");
  assert.doesNotMatch(c.$("evmsg").textContent, /nothing is saved|unchanged|[Nn]othing was changed|you can save again/);
  assert.equal(c.$("evbranch").value, "history", "the typed value is kept");
  assert.equal(c.$("evsave").disabled, true, "no second save on top of one that may still arrive"); assert.equal(c.$("evretry").hidden, false);
  { const sent = c.run("evSent.length"); await c.$("evsave").onclick(); assert.equal(c.run("evSent.length"), sent, "nothing is sent again"); }
  net(c, `() => "ok"`);
  await c.$("evretry").onclick(); // the reload the message asks for (a GET)
  await c.settle();
  assert.equal(c.$("evsave").disabled, false, "after the reload the card can be used again"); assert.equal(c.$("evretry").hidden, true);
  assert.equal(c.$("evbranch").value, "history", "and what was typed is still there");
  // (c) the answer is lost AND what is saved cannot be read: unknown, both buttons off until a reload works
  net(c, `() => "down"`);
  const posts = c.t.posts.length;
  await c.$("evsave").onclick();
  await c.settle();
  assert.match(c.$("evmsg").textContent, /^Outcome unknown: the answer did not arrive, and what is saved could not be read\. It may or may not be saved\. Press Try again before you save again\.$/);
  assert.equal(c.$("evsave").disabled, true); assert.equal(c.$("evflush").disabled, true);
  assert.equal(c.$("evretry").hidden, false);
  await c.$("evsave").onclick(); await c.$("evflush").onclick();
  assert.equal(c.t.posts.length, posts, "nothing can be sent while the outcome is unknown");
  assert.equal(c.$("evbranch").value, "history");
  net(c, `() => "ok"`);
  await c.$("evretry").onclick();
  assert.equal(c.$("evsave").disabled, false, "a reload that works settles it");
  assert.equal(c.$("evbranch").value, "history", "still what was typed");
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).branch, "history");
  assert.equal(c.t.posts.at(-1)[1].rev, 1, "with the revision that was read back");
});

test("card S12: a note in the save's answer (a write may still start) is shown before the card is refreshed, also when that refresh fails", async () => {
  const { env, cookie } = await setup();
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  c.run(`var api1 = api; api = async (p, b, ms) => { if (b && b.action === "config") return { s: 200, d: { ok: true, cfg: { on: true, repo: "me/site", branch: "main", identity: "main", rev: 5 }, may_start: 1, note: "at most 1 more write to the old place may still start" } }; throw new Error("network"); }`);
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(c.t.told.at(-1), "at most 1 more write to the old place may still start");
  assert.match(c.$("evmsg").textContent, /^saved - but the card could not be refreshed\. Press Try again\.$/);
  assert.equal(c.run("evD.cfg.rev"), 5, "the revision of the answer is the one the next save sends");
  assert.equal(c.$("evsave").disabled, false);
});

test("card S12: Write now whose answer is lost - the card asks the server about THIS click (by its id) and says only what that answer says", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  await c.$("evsave").onclick();
  await c.settle();
  await c.run("evLoad()");
  const putCount = () => g.calls.filter((x) => x.startsWith("PUT ")).length;
  let mins = 10;
  const more = async () => { const r = await worker.fetch(new Request("https://x.workers.dev/admin/api/timer", { method: "POST", headers: { cookie, "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ minutes: ++mins }) }), env, ctx); assert.equal(r.status, 200); await eventsIdle(); };
  // piece 8c: NO RECORD of a click is not "it did not start a write" - the click may still arrive, or its record is no longer kept
  const NONE = "Outcome unknown - check the week list below. The server has no record that says what this click did: it may or may not have written. Try again asks the server once more. When you have looked at the files yourself, press I have checked the week list - nothing is sent again.";
  const back = async () => { // the way back: the owner looked. Reads only; the click is not sent again.
    assert.equal(c.$("evflush").disabled, true, "both buttons stay off while the outcome is unknown"); assert.equal(c.$("evsave").disabled, true);
    assert.equal(c.$("evretry").hidden, false); assert.equal(c.$("evack").hidden, false);
    const sent = c.run("evSent.length");
    await c.$("evretry").onclick(); await c.settle();
    assert.equal(c.$("evmsg").textContent, NONE, "asking again does not turn 'no record' into an answer");
    assert.equal(c.$("evflush").disabled, true);
    await c.$("evack").onclick(); await c.settle();
    assert.equal(c.run("evSent.length"), sent, "no POST: nothing was sent again");
    assert.equal(c.$("evmsg").textContent, "The outcome of that click stays unknown. The card shows what is saved and waiting now.");
    assert.equal(c.$("evack").hidden, true); assert.equal(c.$("evretry").hidden, true);
  };
  // (a) the request never got there
  net(c, isPost("flush").replace('"@"', '"down"'));
  await c.$("evflush").onclick();
  await c.settle();
  assert.equal(c.$("evmsg").textContent, NONE);
  assert.doesNotMatch(c.$("evmsg").textContent, /did not start|nothing was written|You can press Write now again/);
  assert.match(c.run("evSent.at(-1).op"), /^op-[0-9a-f]{24}$/, "every click has an id of its own");
  assert.equal(putCount(), 0);
  await back();
  assert.equal(c.$("evflush").disabled, false, "not stuck: usable again after the owner looked");
  // (b) another write (not this click's) is the last one on record; this click's request never arrives -> it must not borrow that result
  net(c, `() => "ok"`);
  const other = await worker.fetch(new Request("https://x.workers.dev/admin/api/events", { method: "POST", headers: { cookie, "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ action: "flush" }) }), env, ctx);
  assert.equal(other.status, 200); assert.equal(putCount(), 1);
  await more();
  await c.run("evLoad()");
  net(c, isPost("flush").replace('"@"', '"down"'));
  const first = c.run("evSent.at(-1).op");
  await c.$("evflush").onclick();
  await c.settle();
  assert.equal(c.$("evmsg").textContent, NONE, "no record of this click: unknown, and nothing borrowed");
  assert.doesNotMatch(c.$("evmsg").textContent, /worked|wrote|written to|did not start/);
  await back();
  assert.match(c.run("evSent.at(-1).op"), /^op-[0-9a-f]{24}$/); assert.notEqual(c.run("evSent.at(-1).op"), first, "a new id for the new click");
  assert.equal(putCount(), 1);
  // (c) the write ran, the answer was lost
  net(c, isPost("flush").replace('"@"', '"lost-after"'));
  await c.$("evflush").onclick();
  await c.settle();
  assert.equal(putCount(), 2);
  assert.match(c.$("evmsg").innerHTML, /^<span class="ok">The answer did not arrive, but this write is on record: it wrote events\/\d{4}\/W\d{2}\.jsonl\.<\/span>$/);
  assert.match(c.$("evstat").textContent, /nothing is waiting/);
  assert.equal(c.$("evflush").disabled, false); assert.equal(c.$("evretry").hidden, true);
  // (d) a 200 whose body cannot be read ({}), after the write was done: no exception, same honest path
  await more();
  c.run(`api = async (p, b, ms) => { if (b && b.action === "flush") { await api0(p, b, ms); return { s: 200, d: {} }; } return api0(p, b, ms); }`);
  await c.$("evflush").onclick();
  await c.settle();
  assert.equal(putCount(), 3);
  assert.match(c.$("evmsg").textContent, /^The answer did not arrive, but this write is on record: it wrote events\//);
  // (e) the write ran, the answer was lost, and the server cannot say what became of it (the page's own numbers are unknown too)
  await more();
  c.run(`api = async (p, b, ms) => { if (b && b.action === "flush") { await api0(p, b, ms); throw new Error("network"); } if (String(p).includes("?op=")) return { s: 503, d: { error: "x", unavailable: true } }; const r = await api0(p, b, ms); if (!b && r.d && r.d.cfg) { r.d.outbox = null; r.d.last = null; r.d.outbox_error = "not known"; } return r; }`);
  await c.$("evflush").onclick();
  await c.settle();
  assert.equal(putCount(), 4, "the write did happen");
  assert.equal(c.$("evmsg").textContent, "Outcome unknown - check the week list below before you write again. Then press Try again.");
  assert.doesNotMatch(c.$("evmsg").textContent, /nothing was written|worked|did not start/);
  assert.equal(c.$("evflush").disabled, true); assert.equal(c.$("evsave").disabled, true); assert.equal(c.$("evretry").hidden, false);
  let posts = c.t.posts.length;
  await c.$("evflush").onclick(); await c.$("evsave").onclick();
  assert.equal(c.t.posts.length, posts, "nothing is sent again by itself or by a click while the outcome is unknown");
  // a reload of the card that works does not settle it either - only an answer about this click does
  c.run(`api = async (p, b, ms) => (String(p).includes("?op=") ? { s: 200, d: { op: "someone-else", state: "done", result: { ok: true, wrote: [] } } } : api0(p, b, ms))`);
  await c.$("evretry").onclick();
  await c.settle();
  assert.match(c.$("evmsg").textContent, /^Outcome unknown - check the week list/, "an answer about another id is not an answer");
  assert.equal(c.$("evflush").disabled, true);
  // Try again when the server can be asked: now it is known
  net(c, `() => "ok"`);
  await c.$("evretry").onclick();
  await c.settle();
  assert.match(c.$("evmsg").innerHTML, /^<span class="ok">The answer did not arrive, but this write is on record: it wrote events\//);
  assert.equal(c.$("evflush").disabled, false); assert.equal(c.$("evsave").disabled, false); assert.equal(c.$("evretry").hidden, true);
  assert.equal(c.t.posts.length, posts, "and nothing was sent again");
  // (f) still running / nothing was waiting / failed: each said as it is
  for (const [reply, want, enabled] of [
    [{ state: "running" }, /^This write is still running\. Wait a moment, then press Try again\.$/, false],
    [{ state: "unknown" }, /^Outcome unknown - check the week list below/, false],
    [{ state: "nothing" }, /^The answer did not arrive\. On record for this click: nothing was waiting, so nothing was written\.$/, true],
    [{ state: "done", result: { ok: false, wrote: [], error: "no <access>" } }, /^The answer did not arrive, but this write is on record: it failed \(no &lt;access&gt;\)\.$/, true],
    [{ state: "done" }, /^Outcome unknown - check the week list below/, false],
  ]) {
    c.run(`api = async (p, b, ms) => { if (b && b.action === "flush") throw new Error("network"); if (String(p).includes("?op=")) return { s: 200, d: { op: decodeURIComponent(String(p).split("op=")[1]), ...${JSON.stringify(reply)} } }; return api0(p, b, ms); }`);
    await c.$("evflush").onclick();
    await c.settle();
    assert.match(c.$("evmsg").textContent, want, JSON.stringify(reply));
    assert.equal(c.$("evflush").disabled, !enabled, JSON.stringify(reply));
    assert.equal(c.$("evmsg").innerHTML.includes("<access>"), false, "escaped");
    c.run("evPend = null; evUnk = false; evGate()");
  }
  // the status line names full weeks
  c.run(`api = async (p) => { const r = await api0(p); r.d.outbox.full = ["events/2026/W02.jsonl", "events/2026/W03.jsonl"]; return r; }`);
  await c.run("evLoad(true)");
  assert.match(c.$("evstat").textContent, / · 2 week files are full; their events wait/);
  const js = c.js.slice(c.js.indexOf("/* events card */"), c.js.indexOf("/* end events card */"));
  assert.equal(/evD\.last|\.last\.at|l2/.test(js.slice(js.indexOf('$("evflush").onclick'))), false, "Write now never reads the last write of the page's own numbers to decide what happened");
});

test("card S12: after a Save whose answer is lost, a copy of the settings that could not be confirmed is never read as 'unchanged' - it says the saved state is unconfirmed", async () => {
  const { env, cookie } = await setup();
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).rev, 1);
  // the save goes through on the server (revision 2); its answer is lost; the reload only gets the stored copy, still at revision 1
  c.$("evbranch").value = "history"; c.$("evbranch").on.input();
  c.t.answer = true;
  c.run(`var api0 = api; api = async (p, b, ms) => { if (b && b.action === "config") { await api0(p, b, ms); throw new Error("network"); } const r = await api0(p, b, ms); if (!b && r.d && r.d.cfg) { r.d.cfg_unconfirmed = true; r.d.cfg = { on: true, repo: "me/site", branch: "main", identity: "main", rev: 1 }; } return r; }`);
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).branch, "history", "it WAS saved");
  assert.equal(c.$("evmsg").textContent, "Outcome unknown: the answer did not arrive, and the saved state is unconfirmed just now - reload (press Try again) before you save again.");
  assert.doesNotMatch(c.$("evmsg").textContent + c.$("evnote").textContent, /unchanged|nothing is saved/);
  assert.match(c.$("evnote").textContent, /^Saved state unconfirmed - reload \(Try again\)\. Last known: on, me\/site, branch main · You changed/);
  assert.equal(c.$("evsave").disabled, true); assert.equal(c.$("evflush").disabled, true); assert.equal(c.$("evretry").hidden, false);
  assert.equal(c.$("evbranch").value, "history", "what was typed is kept");
  const posts = c.t.posts.length;
  await c.$("evsave").onclick();
  assert.equal(c.t.posts.length, posts, "nothing is sent while unconfirmed");
  // Try again while it is still unconfirmed: still said so
  await c.$("evretry").onclick();
  assert.equal(c.$("evmsg").textContent, "The saved state is still unconfirmed.");
  assert.equal(c.$("evsave").disabled, true);
  // the server can confirm again: the card shows what IS saved
  c.run("api = api0");
  await c.$("evretry").onclick();
  assert.match(c.$("evnote").textContent, /^Saved: on, me\/site, branch history$/);
  assert.equal(c.$("evsave").disabled, false); assert.equal(c.$("evretry").hidden, true);
  // a Save that was answered: an unconfirmed, OLDER copy on the refresh never replaces the revision the answer gave
  c.$("evbranch").value = "third"; c.$("evbranch").on.input();
  c.run(`api = async (p, b, ms) => { const r = await api0(p, b, ms); if (!b && r.d && r.d.cfg) { r.d.cfg_unconfirmed = true; r.d.cfg = { on: true, repo: "me/site", branch: "history", identity: "main", rev: 2 }; } return r; }`);
  await c.$("evsave").onclick();
  await c.settle();
  assert.equal(c.$("evmsg").innerHTML, '<span class="ok">saved</span>');
  assert.equal(c.run("evD.cfg.rev"), 3); assert.equal(c.run("evD.cfg.branch"), "third");
  assert.match(c.$("evnote").textContent, /^Saved state unconfirmed - reload \(Try again\)\. Last known: on, me\/site, branch third$/);
  // a 200 without the saved settings in it is not taken as "saved"
  c.run("api = api0");
  await c.$("evretry").onclick();
  c.$("evbranch").value = "fourth"; c.$("evbranch").on.input();
  c.run(`api = async (p, b, ms) => { if (b && b.action === "config") return { s: 200, d: {} }; return api0(p, b, ms); }`);
  await c.$("evsave").onclick();
  await c.settle();
  assert.match(c.$("evmsg").textContent, /^Outcome unknown - the save may still arrive\. At the last read the saved settings were still the old ones\./, "read back from the confirmed settings: revision 3 still - which is not proof");
  assert.equal(c.$("evsave").disabled, true);
  assert.equal(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)).branch, "third");
});

test("card S12 (piece 8c): Save when the queue's answer is lost - the card never shows 'Nothing was changed' for a save that went through; it shows what was read back, or 'outcome unknown'", async () => {
  // the queue takes the save; its answer is lost; so is the server's own read-back when `readback` is false
  const lose = (env, readback) => {
    const st = { sets: 0, fails: readback ? 0 : 1 }; // how many read-backs after the save get no answer
    const real = env.AUTH_GUARD.get;
    env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: async (u, init) => {
      const b = JSON.parse(init.body);
      if (b.op === "ev" && b.args.op === "cfg_set") { st.sets += 1; await s.fetch(u, init); return new Response("lost", { status: 500 }); }
      if (b.op === "ev" && b.args.op === "cfg_get" && st.sets && st.fails > 0) { st.fails -= 1; return new Response("lost", { status: 500 }); }
      return s.fetch(u, init);
    } }; };
    return st;
  };
  // (a) the server could read back: its answer is "saved" with a note
  { const { env, cookie } = await setup();
    const c = await card(env, cookie);
    await c.run("evLoad()");
    lose(env, true);
    c.$("evon").checked = true; c.$("evrepo").value = "me/site";
    await c.$("evsave").onclick();
    await c.settle();
    assert.match(c.t.told.at(-1), /^Saved\. The queue's first answer was lost, so the settings were read back from it: they are saved\./);
    assert.match(c.$("evnote").textContent, /^Saved: on, me\/site, branch main$/);
    assert.doesNotMatch(c.$("evmsg").textContent + c.t.told.join(" "), /Nothing was changed|nothing was changed/); }
  // (b) the server could not: 503 "outcome unknown". The card reads the settings back (the queue answers again) and says saved
  { const { env, cookie } = await setup();
    const c = await card(env, cookie);
    await c.run("evLoad()");
    const st = lose(env, false);
    c.$("evon").checked = true; c.$("evrepo").value = "me/site";
    net(c, `() => "ok"`);
    await c.$("evsave").onclick();
    await c.settle();
    assert.equal(st.sets, 1, "the save was sent once");
    assert.equal(c.run("evSent.filter((b) => b.action === 'config').length"), 1, "and the card did not send it again");
    assert.equal(c.$("evmsg").innerHTML, '<span class="ok">saved (the answer was lost on the way; this was read back from the server)</span>');
    assert.match(c.$("evnote").textContent, /^Saved( state unconfirmed - reload \(Try again\)\. Last known)?: on, me\/site, branch main$/);
    assert.doesNotMatch(c.$("evmsg").textContent, /Nothing was changed|nothing was changed|could not be saved/); }
  // (c) nothing can be read back at all: outcome unknown, Save stays off until a reload works; nothing is sent again
  { const { env, cookie } = await setup();
    const c = await card(env, cookie);
    await c.run("evLoad()");
    const st = lose(env, false);
    c.$("evon").checked = true; c.$("evrepo").value = "me/site";
    net(c, `(p, b) => (b ? "ok" : "down")`);
    await c.$("evsave").onclick();
    await c.settle();
    assert.equal(c.$("evmsg").textContent, "Outcome unknown: the answer did not arrive, and what is saved could not be read. It may or may not be saved. Press Try again before you save again.");
    assert.equal(c.$("evsave").disabled, true); assert.equal(c.$("evretry").hidden, false);
    const sent = c.run("evSent.length");
    await c.$("evsave").onclick();
    assert.equal(c.run("evSent.length"), sent, "no automatic or clicked resend while unknown");
    net(c, `() => "ok"`);
    await c.$("evretry").onclick();
    await c.settle();
    assert.match(c.$("evnote").textContent, /: on, me\/site, branch main/, "the reload shows the truth: it was saved");
    assert.equal(c.run("evSent.length"), sent); }
});

test("card S12 (piece 8d): a late answer about an EARLIER click never clears or reports the click now on display", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = true; c.$("evrepo").value = "me/site";
  await c.$("evsave").onclick();
  await c.settle();
  await c.run("evLoad()");
  const puts = () => g.calls.filter((x) => x.startsWith("PUT ")).length;
  // click A writes, its answer is lost. 1st question about it: the server can not say. 2nd (Try again): the true answer, HELD on its way back.
  c.run(`var api0 = api, evSent = [], asked = 0, flushes = 0, parked = false, rel, hold = new Promise((r) => { rel = r; });
    api = async (p, b, ms) => { if (b) evSent.push(b);
      if (b && b.action === "flush") { flushes += 1; if (flushes === 1) await api0(p, b, ms); throw new Error("network"); }
      if (String(p).includes("?op=")) { asked += 1; if (asked === 1) return { s: 200, d: { op: decodeURIComponent(String(p).split("op=")[1]), state: "unknown", known: false } };
        if (asked === 2) { const r = await api0(p, b, ms); parked = true; await hold; return r; } }
      return api0(p, b, ms); }`);
  await c.$("evflush").onclick();
  await c.settle();
  assert.equal(puts(), 1, "A wrote one file");
  const A = c.run("evSent.at(-1).op");
  assert.equal(c.$("evack").hidden, false);
  const late = c.$("evretry").onclick(); // asks about A; the answer is held
  await until(() => c.run("parked"), "the 2nd question about A was answered by the server and is held on its way back");
  await c.settle();
  assert.equal(c.run("asked"), 2);
  await c.$("evack").onclick(); // the owner looked at the week list
  await c.settle();
  assert.equal(c.$("evflush").disabled, false);
  await c.$("evflush").onclick(); // click B: never reaches the server
  await c.settle();
  const B = c.run("evSent.at(-1).op");
  assert.notEqual(B, A);
  assert.equal(puts(), 1, "B wrote nothing");
  const shown = c.$("evmsg").textContent;
  assert.match(shown, /^Outcome unknown - check the week list below\. The server has no record/);
  assert.equal(c.run("evPend.op"), B);
  c.run("rel()"); // now A's answer arrives: "done, wrote events/..."
  await late;
  await c.settle();
  assert.equal(c.run("evPend && evPend.op"), B, "B is still the pending click");
  assert.equal(c.$("evmsg").textContent, shown, "A's answer is not shown as B's");
  assert.doesNotMatch(c.$("evmsg").textContent, /wrote|on record/);
  assert.equal(c.$("evflush").disabled, true, "Write now stays off"); assert.equal(c.$("evsave").disabled, true);
  assert.equal(c.$("evack").hidden, false); assert.equal(c.$("evretry").hidden, false);
  // and the other way round: after "I have checked", with no new click, a late answer changes nothing either
  await c.$("evack").onclick();
  await c.settle();
  const quiet = c.$("evmsg").textContent;
  c.run(`asked = 1; parked = false; hold = new Promise((r) => { rel = r; }); evPend = { op: "${"op-" + "a".repeat(24)}" }`);
  const late2 = c.run("evCheck()");
  await until(() => c.run("parked"), "the late question was answered by the server and is held on its way back");
  await c.settle();
  await c.$("evack").onclick();
  await c.settle();
  c.run("rel()"); await late2; await c.settle();
  assert.equal(c.run("evPend"), null);
  assert.equal(c.$("evmsg").textContent, quiet);
  assert.equal(c.$("evflush").disabled, false);
  globalThis.fetch = realFetch;
});

// ---- piece 8e (gaOA01 re-review d3211276): the card's FINAL refresh after an operation is tied to that operation
// holds the n-th plain GET of the card (its refresh) AFTER the server answered it, until rel() is called
// (parked = that GET was answered by the server and is now being held: everything the click did before it is done)
const holdRefresh = (c) => c.run(`var api0 = api, gets = 0, holdAt = 0, rel = null, hold = null, lostFlush = false, parked = false;
  api = async (p, b, ms) => {
    if (b && b.action === "flush" && lostFlush) { lostFlush = false; await api0(p, b, ms); throw new Error("network"); }
    if (!b && p === "/admin/api/events") { gets += 1; if (gets === holdAt) { const r = await api0(p, b, ms); parked = true; await hold; return r; } }
    return api0(p, b, ms); }`);
const holdNext = (c) => c.run("holdAt = gets + 1; parked = false; hold = new Promise((r) => { rel = r; })");
const untilHeld = (c, what) => until(() => c.run("parked"), what + ": its final refresh was answered by the server and is held");

test("card S12 (piece 8e): the late refresh of an EARLIER Write now never replaces the result of a later one - A wrote, B was refused: the card keeps B's refusal (A answered normally, or A's answer was lost and found by its id)", async () => {
  for (const how of ["normal", "lost"]) {
    const { env, cookie } = await setup();
    const g = github();
    globalThis.fetch = g.fetch;
    const c = await card(env, cookie);
    await c.run("evLoad()");
    c.$("evon").checked = true; c.$("evrepo").value = "me/site";
    await c.$("evsave").onclick();
    await c.settle();
    const puts = () => g.calls.filter((x) => x.startsWith("PUT ")).length;
    holdRefresh(c);
    holdNext(c);
    if (how === "lost") c.run("lostFlush = true");
    const a = c.$("evflush").onclick(); // A: writes one file; its final refresh is on its way
    await untilHeld(c, how + ": Write now A");
    await c.settle();
    assert.equal(puts(), 1, how + ": A wrote");
    assert.match(c.$("evmsg").textContent, how === "normal" ? /^written to events\// : /^The answer did not arrive, but this write is on record: it wrote events\//, how + ": A's result is shown at once, before its refresh");
    assert.equal(c.$("evflush").disabled, false);
    // one more event, and GitHub now refuses the write
    assert.equal((await worker.fetch(new Request("https://x.workers.dev/admin/api/timer", { method: "POST", headers: { cookie, "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ minutes: 17 }) }), env, ctx)).status, 200);
    await eventsIdle();
    globalThis.fetch = async (u, i) => (i && i.method === "PUT" ? new Response(JSON.stringify({ message: "Resource not accessible" }), { status: 403 }) : g.fetch(u, i));
    await c.$("evflush").onclick(); // B: refused
    await c.settle();
    const shownB = c.$("evmsg").innerHTML;
    assert.match(shownB, /^<span class="err">/, how + ": B's refusal is on display");
    assert.doesNotMatch(c.$("evmsg").textContent, /written to|it wrote/);
    const stat = c.$("evstat").textContent;
    c.run("rel()"); // A's old refresh arrives now
    await a;
    await c.settle();
    assert.equal(c.$("evmsg").innerHTML, shownB, how + ": still B's refusal");
    assert.doesNotMatch(c.$("evmsg").textContent, /written to|it wrote|worked/);
    assert.equal(c.$("evstat").textContent, stat, how + ": and the status line was not put back to A's time");
    assert.match(stat, /last write .*: failed/);
    assert.equal(puts(), 1, "only A's file exists");
  }
  globalThis.fetch = realFetch;
});

test("card S12 (piece 8e): the late refresh of an earlier Write now never puts the card back to OFF after a later Save switched it ON (revision 2 stays)", async () => {
  for (const how of ["normal", "lost"]) {
    const { env, cookie } = await setup();
    const g = github();
    globalThis.fetch = g.fetch;
    const c = await card(env, cookie);
    await c.run("evLoad()");
    c.$("evon").checked = false; c.$("evrepo").value = "me/site"; // revision 1: OFF, with a place to write to by hand
    await c.$("evsave").onclick();
    await c.settle();
    assert.equal(c.run("evD.cfg.rev"), 1); assert.equal(c.run("evD.cfg.on"), false);
    holdRefresh(c);
    holdNext(c);
    if (how === "lost") c.run("lostFlush = true");
    const a = c.$("evflush").onclick(); // A: one write by hand; its refresh (answered with OFF, revision 1) is held
    await untilHeld(c, how + ": Write now A");
    await c.settle();
    assert.equal(c.run("gets === holdAt && parked"), true, how + ": it is A's refresh that is held (answered before the Save below)");
    assert.equal(g.calls.filter((x) => x.startsWith("PUT ")).length, 1);
    c.$("evon").checked = true; c.$("evon").on.input();
    const posts = c.t.posts.length;
    await c.$("evsave").onclick(); // B: ON -> revision 2, confirmed
    await c.settle();
    assert.equal(c.t.posts.length, posts + 1);
    assert.equal(c.run("evD.cfg.rev"), 2); assert.equal(c.run("evD.cfg.on"), true);
    assert.match(c.$("evnote").textContent, /^Saved: on, me\/site, branch main$/);
    c.run("rel()"); // A's old refresh (OFF, revision 1) arrives
    await a;
    await c.settle();
    assert.equal(c.run("evD.cfg.rev"), 2, how + ": revision 2 stays"); assert.equal(c.run("evD.cfg.on"), true);
    assert.equal(c.$("evon").checked, true, how + ": the switch still shows ON");
    assert.match(c.$("evnote").textContent, /^Saved: on, me\/site, branch main$/);
    assert.match(c.$("evstat").textContent, /^On/);
    assert.equal(c.$("evmsg").innerHTML, '<span class="ok">saved</span>', how + ": B's message stays");
    assert.equal(c.t.posts.length, posts + 1, "no second Save was sent");
    assert.equal(env.AUTH_GUARD.storage.get("ev").cfg.rev, 2); assert.equal(env.AUTH_GUARD.storage.get("ev").cfg.on, true);
  }
  globalThis.fetch = realFetch;
});

test("card S12 (piece 8e): settings with a LOWER revision than the one shown are never applied; of two overlapping reads only the newer one is used; Try again / I have checked do nothing while a save is on its way", async () => {
  const { env, cookie } = await setup();
  const c = await card(env, cookie);
  await c.run("evLoad()");
  c.$("evon").checked = false; c.$("evrepo").value = "me/site";
  await c.$("evsave").onclick(); await c.settle();
  const old = JSON.parse(JSON.stringify(await c.run(`api("/admin/api/events")`))); // a full answer of revision 1
  c.$("evon").checked = true; c.$("evon").on.input();
  await c.$("evsave").onclick(); await c.settle();
  assert.equal(c.run("evD.cfg.rev"), 2);
  // (1) an answer with revision 1, with no newer action in between (e.g. from a slow path): refused by its revision
  c.ctx = null;
  c.run(`var api0 = api, stale = ${JSON.stringify(old)}, mode = "stale", rel = null, hold = null; api = async (p, b, ms) => { if (!b && p === "/admin/api/events") { if (mode === "stale") return JSON.parse(JSON.stringify(stale)); if (mode === "hold") { mode = ""; const r = await api0(p, b, ms); await hold; r.d.cfg = { ...r.d.cfg, branch: "from-the-older-read" }; return r; } } return api0(p, b, ms); }`);
  assert.equal(await c.run("evLoad()"), false);
  assert.equal(c.run("evD.cfg.rev"), 2); assert.equal(c.run("evD.cfg.on"), true); assert.equal(c.$("evon").checked, true);
  assert.equal(c.$("evmsg").textContent, "An older answer arrived late and was not used. Press Try again; if this stays, reload the page.");
  assert.equal(c.$("evretry").hidden, false);
  c.run(`mode = ""`);
  await c.$("evretry").onclick(); await c.settle();
  assert.equal(c.$("evmsg").textContent, ""); assert.equal(c.run("evD.cfg.rev"), 2);
  // (2) two reads overlap: the first is answered first but arrives last -> dropped (null), nothing of it is shown
  c.run(`mode = "hold"; hold = new Promise((r) => { rel = r; })`);
  const first = c.run("evLoad()");
  await c.settle();
  assert.equal(await c.run("evLoad()"), true);
  c.run("rel()");
  assert.equal(await first, null);
  assert.equal(c.run("evD.cfg.branch"), "main"); assert.doesNotMatch(c.$("evnote").textContent, /from-the-older-read/);
  // (3) while a Save is on its way, Try again and I have checked start nothing (they would make the save's answer look old)
  c.run(`var evHoldPost = new Promise((r) => { rel = r; }), reads = 0; api = async (p, b, ms) => { if (b && b.action === "config") { const r = await api0(p, b, ms); await evHoldPost; return r; } if (!b) reads += 1; return api0(p, b, ms); }`);
  c.$("evbranch").value = "later"; c.$("evbranch").on.input();
  const sv = c.$("evsave").onclick();
  await c.settle();
  await c.$("evretry").onclick(); await c.$("evack").onclick();
  assert.equal(c.run("reads"), 0, "no read was started");
  c.run("rel()"); await sv; await c.settle();
  assert.equal(c.$("evmsg").innerHTML, '<span class="ok">saved</span>');
  assert.equal(c.run("evD.cfg.branch"), "later"); assert.equal(c.run("evD.cfg.rev"), 3);
});

test('Older years follows the returned cursor, deduplicates paths and resets on destination change',async()=>{
  const {env,cookie}=await setup();const c=await card(env,cookie);
  c.run(`const recent={key:'2026-W01',path:'events/2026/W01.jsonl'},old={key:'2021-W01',path:'events/2021/W01.jsonl'};
    const cfg={repo:'me/site',branch:'main',identity:'main',rev:2};let urls=[];
    api=async p=>{urls.push(p);return {s:200,d:p.includes('?')?{cfg,weeks:[recent,old,old],weeks_more:'2017'}:{cfg,weeks:[recent],weeks_more:'2022'}}}`);
  await c.run('evLoad()');assert.equal(c.$('evyears').hidden,false);
  await c.$('evyears').onclick();assert.equal(c.run('urls.at(-1)'),'/admin/api/events?years_before=2022');
  assert.equal((c.$('evweeks').innerHTML.match(/data-evw=/g)||[]).length,2);
  const pending=c.run('let finish;api=()=>new Promise(r=>finish=r);$("evyears").onclick()');
  c.run(`api=async()=>({s:200,d:{cfg:{...cfg,repo:'me/new',rev:3},weeks:[]}})`);
  await c.run('evLoad(true)');c.run('finish({s:200,d:{cfg,weeks:[old]}})');await pending;
  assert.equal(c.$('evyears').hidden,true);assert.equal(c.$('evweeks').innerHTML,'');
});

test('same week reopened: late pages, duplicate cursors and changed revisions cannot append',async()=>{
  const {env,cookie}=await setup();const c=await card(env,cookie);
  c.run(`const cfg={repo:'me/site',branch:'main',identity:'main',rev:2};const path='events/2026/W01.jsonl';
    api=async()=>({s:200,d:{cfg,weeks:[]}});const held=[];
    const send=(i,text,rev=2)=>held[i]({s:200,d:{path,rev,total:2,events:[{text}],more:i<2,next:i<2?'o1':null}})`);
  await c.run('evLoad()');c.run('api=()=>new Promise(resolve=>held.push(resolve))');
  const first=c.run('evOpen(path)'),second=c.run('evOpen(path)');
  c.run('send(1,"new")');await second;c.run('send(0,"obsolete")');await first;
  assert.equal(c.run('evW.n'),1);assert.doesNotMatch(c.$('evvl').innerHTML,/obsolete/);
  const more=c.run('evOpen(path,"o1")');await c.run('evOpen(path,"o1")');assert.equal(c.run('held.length'),3);
  c.run('send(2,"last")');await more;assert.equal(c.run('evW.n'),2);
  const wrong=c.run('evOpen(path)');c.run('send(3,"wrong",99)');await wrong;
  assert.equal(c.run('evW.n'),0);assert.equal(c.$('evvl').innerHTML,'');
});
