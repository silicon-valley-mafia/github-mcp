// "Click every button" check for the admin pages.
// Piece 1b: login + CONTROL INVENTORY of every admin page. Piece 2a/2b: CLICK + RECORD on every admin page
// (/admin, /admin/connections, /admin/tokens, /admin/apps, /admin/commands, /admin/server, /admin/maintenance,
// /admin/usage, then /admin/all - the biggest, it shows every section - last).
//   PW_DIR=<folder with node_modules/playwright> OUT_DIR=<folder> node worker/test-browser/admin-click-all.mjs
// Starts the in-memory admin server (click-all-server.mjs: stubbed GitHub + runner, made-up CANARY secrets), opens
// Chromium, logs in the way admin-page.mjs does, visits every admin page and lists every control on it:
// button, a, input, select, textarea, [role=switch] (and other role controls), summary, and the controls inside dialogs.
// Per control: page, section heading, id / text, visible?, disabled?. The list is written to
// <OUT_DIR>/admin-click-all-inventory.json (default OUT_DIR: SHOT_DIR, else the system temp folder) and counted on stdout.
// Console errors, page errors, CSP violations, failed requests and HTTP 5xx seen during the visits are collected and printed.
// Input VALUES are never recorded (only their length), so the inventory holds no secret; it is searched for the canaries anyway.
// Clicking: every visible, enabled control is used once from a freshly loaded page - buttons, links
// and summaries are clicked (empty inputs next to a button get one valid-looking value first), inputs are filled, selects
// changed. Controls that only show after a click are used too (the click that shows them is replayed first, 2 levels deep).
// Dialogs are read and accepted; a control that asked is used once more with Cancel. Per click the run records console
// errors, page errors, CSP violations, 4xx/5xx answers (and whether the page showed a message), busy/disabled > 10 s,
// "undefined" / "NaN" / "[object Object]" in new visible text, navigation away, canaries on the page, server crashes.
// If a click changed what the server stores, the in-memory server is started fresh before the next click. Controls that end
// the session (log out, admin off) come last. Everything lands in the JSON: clicks[] and findings[] (severity, control key,
// repro). CLICK_ALL_BUDGET_S (default 900) caps the clicking time of ONE run over ALL pages (CI runs the script twice in a
// 40-minute job). When time runs short, controls not yet used on an earlier page go first and the rest is listed as
// "not reached". After Cancel on a dialog nothing may be sent and nothing stored may change. For a 4xx answer the run
// keeps what the server said and checks that this text is visible on the page. CLICK_ALL_PAGES=/admin,/admin/all picks pages.
// CLICK_ALL_NO_CLICK=1 skips the clicking.
// Shards (re-review): CI runs CLICK_ALL_SHARD=pages and CLICK_ALL_SHARD=all in parallel. Both lists are derived from PAGES
// (pages = PAGES without /admin/all, all = /admin/all), so a new page is always clicked by exactly one shard. The shard
// also sets the defaults for the time budget and for who runs the viewport pass (SHARDS below). CLICK_ALL_PAGES (local use)
// still wins over the shard for the clicking; CLICK_ALL_BUDGET_S / CLICK_ALL_NO_VIEWS still win over the shard defaults.
// Self-test (re-review): before the login, act() is run on three tiny made-up forms (selfTest below): a healthy Save, a Save
// that is disabled as soon as its box is filled (must FAIL - an empty-form click may not be credited) and a picker choice
// that the filling hides (must be recovered). CLICK_ALL_SELF_TEST_ONLY=1 stops after it.
// Viewports + themes (piece 3a): after the clicking every page is opened again at 390x844 and 1400x900, each with
// prefers-color-scheme light and dark: horizontal overflow, elements wider than the viewport, visible text with a contrast
// below 4.5:1 (sampled: 4000 text nodes, 12 colour pairs per view; disabled controls and text on images are left out), and a
// full-page screenshot <OUT_DIR>/shots/<page>-<mobile|desktop>-<light|dark>.jpg. views[] in the JSON. CLICK_ALL_NO_VIEWS=1 skips it.
// Review fixes (piece 3d): connection rows (tr[data-id]) are controls, so the connection editor is opened and clicked;
// attempted / succeeded / skipped / failed are counted apart and incomplete coverage FAILS (CLICK_ALL_ALLOW_INCOMPLETE=1
// switches that off); requests to anything but the test server are aborted; no canary is printed or written.
// Allow-list (piece 3c): EXPECTED lists answers that are right by design in this setup (today: #fmake on http). The
// stored-state watch leaves out the bookkeeping fields of the admin doc (ADMIN_DOC_BOOKKEEPING).
// Silent refusal (piece 3b): a 4xx answer whose server text is not visible on the page is a medium finding; with
// CLICK_ALL_FAIL_SILENT=1 (set in the workflow) it fails the run (guard for the Repos card fix, #444).
// Error gate: with CLICK_ALL_FAIL_ERRORS=1 (set in the workflow) any page error (uncaught JS), CSP violation, HTTP 5xx
// answer or Worker exception seen during the clicks, the visits or the viewport / theme views fails the run. Console
// warnings / console errors and low / info click findings stay report-only. An error that is right by design can be
// excused by an EXPECTED entry of the form { kind: "pageerror" | "csp" | "http5xx" | "crash", text: RegExp, page?: RegExp,
// reason }; EVERY EXPECTED entry (also the 4xx ones) must carry a one-line reason, else the run fails. The self-test
// proves a 5xx and a page error trip the gate (and that a console warning does not).
// Report: <OUT_DIR>/admin-click-all-report.md (summary, per-page table, viewport table, findings by severity with repro).
// Exit code: 1 if the login fails, a page does not open or the inventory is empty; CLICK_ALL_STRICT=1 also fails on any collected problem.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdmin, CANARY, commandsFixture } from "./click-all-server.mjs";
// 3d: nothing this script prints or writes may hold a canary (stdout is teed into the artifact): every console.log is scrubbed.
const scrub = (s) => { let t = String(s ?? ""); for (const v of Object.values(CANARY)) t = t.split(v).join("[redacted]"); return t; };
{ const log = console.log.bind(console); console.log = (...a) => log(...a.map((x) => scrub(x))); }

const OUT_DIR = process.env.OUT_DIR || process.env.SHOT_DIR || tmpdir();
const OUT_FILE = join(OUT_DIR, "admin-click-all-inventory.json");
const PAGES = ["/admin", "/admin/connections", "/admin/tokens", "/admin/apps", "/admin/commands", "/admin/server", "/admin/maintenance", "/admin/usage", "/admin/all"];
// Shards: derived from PAGES, never listed a second time (the workflow passes only the name).
const SHARDS = {
  pages: { click: PAGES.filter((p) => p !== "/admin/all"), budget_s: 1500, views: true }, // the single pages + the viewport / theme pass
  all: { click: PAGES.filter((p) => p === "/admin/all"), budget_s: 2100, views: false }, // /admin/all repeats every section
};
const SHARD = (process.env.CLICK_ALL_SHARD || "").trim();
if (SHARD && !Object.hasOwn(SHARDS, SHARD)) { console.log(`FAIL CLICK_ALL_SHARD must be one of: ${Object.keys(SHARDS).join(", ")} (got "${SHARD}")`); process.exit(2); }
{ const once = Object.values(SHARDS).flatMap((x) => x.click); // every page in exactly one shard
  if (once.length !== PAGES.length || PAGES.some((p) => once.filter((q) => q === p).length !== 1)) { console.log("FAIL the shards do not hold every page of PAGES exactly once"); process.exit(2); } }
const NO_VIEWS = process.env.CLICK_ALL_NO_VIEWS ? true : SHARD ? !SHARDS[SHARD].views : false;
const TARGET = process.env.WORKER_MODULE ? "bundle" : "source";
const SELECTOR = "tr[data-id], button, a, input, select, textarea, summary, dialog, [role=switch], [role=button], [role=tab], [role=checkbox], [role=menuitem], [role=link], [contenteditable=''], [contenteditable=true]";

const RUN_T0 = Date.now();
console.log("worker module: " + (process.env.WORKER_MODULE || "source"));
const results = [];
let failed = 0;
const step = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`); if (!ok) failed++; console.log(results.at(-1)); };
const until = async (fn, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn().catch(() => false)) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

let admin = await startAdmin();
let base = admin.base;
const servers = [admin]; // the server is started fresh after a click that changed stored state
console.log("admin server: " + base);

let chromium;
try { ({ chromium } = createRequire((process.env.PW_DIR || process.cwd()) + "/")("playwright")); }
catch (e) { console.log("FAIL playwright not found (set PW_DIR to a folder with node_modules/playwright): " + e.message); admin.close(); process.exit(2); }
let browser;
try { browser = await chromium.launch(); }
catch (e) { console.log("FAIL Chromium did not start: " + String(e.message).split("\n")[0]); admin.close(); process.exit(2); }

const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, serviceWorkers: "block" });
// 3d: the whole browser context (page, popups, workers) may only reach the test server(s) of this run: everything else is
// ABORTED and counted, before any navigation. Exact origin, not a prefix.
const blocked = [];
const localOrigin = (u) => { try { const o = new URL(String(u).replace(/^ws/, "http")).origin; return servers.some((x) => x.base === o); } catch { return false; } };
await page.context().route("**/*", (route) => { const u = route.request().url();
  if (localOrigin(u) || /^(data|blob|about):/.test(u)) return route.continue();
  blocked.push(scrub(u).slice(0, 200)); return route.abort("blockedbyclient"); });
try { if (typeof page.context().routeWebSocket === "function") await page.context().routeWebSocket(/.*/, (ws) => { if (localOrigin(ws.url())) ws.connectToServer(); else { blocked.push("ws " + scrub(ws.url()).slice(0, 200)); ws.close(); } }); } catch {}
const problems = []; // { kind, page, text }
let where = "(start)";
let loggedIn = false; // before login the page's first state call answers 401 by design (that is how it shows the login box)
let cur = null; // the click being recorded (piece 2a); null while only visiting
let dialogMode = "accept";
const inflight = new Set();
const problem = (kind, text) => { const p = { kind, page: where, text: String(text).slice(0, 500) }; if (cur) cur.events.push({ kind, text: p.text }); else problems.push(p); };
page.on("pageerror", (e) => problem("pageerror", e.message));
page.on("console", (msg) => {
  const t = msg.text();
  if (/Content Security Policy|Content-Security-Policy/i.test(t)) return problem("csp", t);
  if (msg.type() === "error" && !(!loggedIn && /status of 401/.test(t))) problem("console", t);
});
page.on("request", (r) => { inflight.add(r); if (cur && cur.sent && r.method() !== "GET" && r.method() !== "HEAD") { let u = r.url(); try { u = new URL(u).pathname; } catch {} cur.sent.push(`${r.method()} ${u}`.slice(0, 200)); } });
page.on("requestfinished", (r) => inflight.delete(r));
page.on("requestfailed", (r) => { inflight.delete(r); const f = r.failure(); if (!f || !/ERR_ABORTED/.test(f.errorText)) problem("requestfailed", `${r.method()} ${r.url()} ${f ? f.errorText : ""}`); });
page.on("response", (r) => {
  const s = r.status();
  if (cur) { if (s >= 400) { let u = r.url(); try { const x = new URL(u); u = x.pathname + x.search; } catch {} const h = { status: s, method: r.request().method(), url: u.slice(0, 200), said: "", body_read: false, said_visible: false, said_stale: false }; cur.http.push(h);
      (cur.bodies ||= []).push(r.text().then((t) => { let m = t; try { const j = JSON.parse(t); m = j.error || j.message || t; } catch {} h.said = String(typeof m === "string" ? m : JSON.stringify(m)).replace(/\s+/g, " ").trim().slice(0, 2000); h.body_read = true; }).catch(() => {})); } }
  else if (s >= 500) problem("http5xx", `${s} ${r.request().method()} ${r.url()}`);
});
const offsite = []; // the browser must only ever talk to our local server
page.on("request", (r) => { const u = r.url(); if (!localOrigin(u) && !/^(data|blob|about):/.test(u)) offsite.push(scrub(u).slice(0, 200)); });
page.on("dialog", (d) => {
  if (cur) { cur.dialogs.push({ type: d.type(), message: String(d.message()).slice(0, 600) });
    (dialogMode === "accept" ? d.accept(d.type() === "prompt" ? (cur.prompt ?? "click-all test") : undefined) : d.dismiss()).catch(() => {}); return; }
  problem("dialog", `unexpected ${d.type()} while only visiting: ${d.message()}`); d.dismiss().catch(() => {});
});
page.context().on("page", (p) => { if (p === page) return; if (cur) cur.popup = p.url().slice(0, 200); p.close().catch(() => {}); });
// CSP violations as the browser reports them (the console message alone can be missed).
await page.addInitScript(() => {
  window.__csp = [];
  document.addEventListener("securitypolicyviolation", (e) => window.__csp.push(`${e.violatedDirective} blocked ${e.blockedURI || "inline"} (${e.sourceFile || "page"}:${e.lineNumber || 0})`));
});
const takeCsp = async () => { for (const t of await page.evaluate(() => (window.__csp || []).splice(0)).catch(() => [])) problem("csp", t); };

// Runs in the page: one record per control.
const collect = (selector) => {
  const clean = (s, n = 80) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
  const visible = (el) => {
    if (typeof el.checkVisibility === "function" && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const heading = (el) => { // the nearest heading / legend / summary before the control, walking up through its ancestors
    for (let a = el.parentElement; a; a = a.parentElement) {
      let last = null; // the LAST heading before the control = the nearest one (2c: the first one named a whole card after its first block)
      for (const h of a.querySelectorAll(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > legend, :scope > summary, :scope > header h1, :scope > header h2, :scope > header h3"))
        if (h !== el && !h.contains(el) && (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) last = h;
      if (last) return clean(last.textContent, 100);
    }
    return "";
  };
  const label = (el) => {
    if (el.labels && el.labels.length) return clean(el.labels[0].textContent);
    const lb = el.getAttribute("aria-labelledby");
    if (lb) return clean(lb.split(/\s+/).map((i) => (document.getElementById(i) || {}).textContent || "").join(" "));
    return "";
  };
  const seen = new Map();
  return [...document.querySelectorAll(selector)].map((el, index) => {
    const tag = el.tagName.toLowerCase();
    const type = tag === "input" || tag === "button" ? (el.getAttribute("type") || (tag === "input" ? "text" : "submit")).toLowerCase() : "";
    const secret = type === "password";
    const sectionEl = el.closest("section[id], details[id], fieldset[id], form[id], div.card[id], [data-view], [data-section]");
    const dlg = tag === "dialog" ? null : el.closest("dialog, [role=dialog]");
    const rec = {
      index, tag, type, role: el.getAttribute("role") || "",
      id: el.id || "", name: el.getAttribute("name") || "",
      text: tag === "input" || tag === "select" || tag === "textarea" || tag === "dialog" ? "" : clean(el.textContent),
      label: label(el), aria_label: clean(el.getAttribute("aria-label")), title: clean(el.getAttribute("title")),
      placeholder: clean(el.getAttribute("placeholder")),
      href: tag === "a" ? clean(el.getAttribute("href"), 200) : "",
      target: tag === "a" ? el.getAttribute("target") || "" : "",
      data: Object.fromEntries(Object.entries(el.dataset || {}).slice(0, 8).map(([k, v]) => [k, clean(v, 60)])),
      section: heading(el), section_id: sectionEl ? sectionEl.id || sectionEl.dataset.view || sectionEl.dataset.section || "" : "",
      in_dialog: dlg ? dlg.id || "(dialog)" : "", dialog_open: dlg ? !!dlg.open : tag === "dialog" ? !!el.open : null,
      in_closed_details: (() => { for (let d = el.parentElement && el.parentElement.closest("details"); d; d = d.parentElement && d.parentElement.closest("details")) if (!d.open && !(tag === "summary" && el.parentElement === d)) return true; return false; })(),
      visible: visible(el),
      disabled: !!el.disabled || el.getAttribute("aria-disabled") === "true" || !!el.closest("fieldset[disabled]") || (typeof el.matches === "function" && el.matches(":disabled")),
      read_only: !!el.readOnly, busy: el.getAttribute("aria-busy") === "true",
      min: el.getAttribute("min") || "", max: el.getAttribute("max") || "", required: !!el.required,
      empty: tag === "input" || tag === "textarea" ? !el.value : null,
      checked: type === "checkbox" || type === "radio" ? !!el.checked : el.getAttribute("role") === "switch" ? el.getAttribute("aria-checked") === "true" : null,
      options: tag === "select" ? el.options.length : null,
      value_length: tag === "input" || tag === "textarea" ? (secret ? null : String(el.value || "").length) : null, // never the value itself
    };
    // A stable key for piece 2: id if there is one, else tag + text/name + how many of the same came before.
    const k0 = rec.id ? "#" + rec.id : tag === "tr" && el.dataset.id ? `tr[data-id=${el.dataset.id}]` : `${tag}${type ? "[" + type + "]" : ""}:${rec.name || rec.text || rec.aria_label || rec.title || rec.placeholder || rec.href || ""}@${rec.section_id || rec.section}`;
    const n = seen.get(k0) || 0; seen.set(k0, n + 1);
    rec.key = n ? `${k0}~${n + 1}` : k0;
    return rec;
  });
};

const inventory = []; // { page, ...control }
const pages = [];
const inventoryOf = async (name) => {
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(300);
  const list = await page.evaluate(collect, SELECTOR);
  for (const c of list) inventory.push({ page: name, ...c });
  await takeCsp();
  const by = {}; for (const c of list) { const k = c.role === "switch" ? "[role=switch]" : c.tag; by[k] = (by[k] || 0) + 1; }
  const summary = { page: name, url: page.url(), title: await page.title(), controls: list.length, visible: list.filter((c) => c.visible).length,
    disabled: list.filter((c) => c.disabled).length, in_dialogs: list.filter((c) => c.in_dialog).length, without_id: list.filter((c) => !c.id).length, by_kind: by };
  pages.push(summary);
  console.log(`  ${name}: ${summary.controls} controls (${summary.visible} visible, ${summary.disabled} disabled, ${summary.in_dialogs} in dialogs, ${summary.without_id} without id) ` +
    Object.entries(by).sort().map(([k, v]) => `${k}=${v}`).join(" "));
  return list;
};

// ---- piece 2a: click + record ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const redact = scrub;
const canariesIn = (s) => Object.entries(CANARY).filter(([, v]) => String(s).includes(v)).map(([k]) => k);
const BAD_TEXT = /\bundefined\b|\bNaN\b|\[object Object\]/;
const ENDS_SESSION = /log\s*out|sign\s*out|turn\b.*\boff\b|switch\b.*\boff\b|disable (the )?admin|admin (page )?off/i;
const BUDGET_MS = 1000 * Number(process.env.CLICK_ALL_BUDGET_S || (SHARD ? SHARDS[SHARD].budget_s : 900)); // one run, all its pages
const PAGES_ENV = (process.env.CLICK_ALL_PAGES || "").split(",").map((x) => x.trim()).filter(Boolean); // local use; wins over the shard
const CLICK_PAGES = PAGES_ENV.length ? PAGES_ENV : SHARD ? SHARDS[SHARD].click : PAGES; // /admin/all last: it repeats every section
console.log(`shard: ${SHARD || "(none)"}; click pages: ${CLICK_PAGES.join(", ")}${PAGES_ENV.length ? " (from CLICK_ALL_PAGES" + (SHARD ? ", NOT the shard list" : "") + ")" : ""}; budget ${BUDGET_MS / 1000} s; viewport pass: ${NO_VIEWS ? "off" : "on"}`);
let deadline = 0;
const usedKeys = new Set(); // control keys already used on an earlier page
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();
const noClock = (l) => l.replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?Z?/g, "<time>").replace(/\b\d{1,2}:\d\d(:\d\d)?\b/g, "<time>"); // a status line that only shows a new time is not a message
const MAX_DEPTH = 2; // a control may need up to 2 earlier clicks to show
const clicks = [], findings = [], restarts = [], notReached = [];
const live = () => page.evaluate(collect, SELECTOR);
const usable = (c) => c.visible && !c.disabled && c.tag !== "dialog";
const visibleText = () => page.evaluate(() => (document.body ? document.body.innerText : "")).catch(() => "");
// 3d: no screenshot of a view that shows a canary (visible text or the value of a visible, non-password box).
const withheld = [];
const safeShot = async (file, opts) => {
  let shown = null;
  try { shown = (await page.evaluate(() => (document.body ? document.body.innerText : "") + " " + [...document.querySelectorAll("input, textarea")]
    .filter((e) => e.type !== "password" && e.type !== "hidden" && (typeof e.checkVisibility !== "function" || e.checkVisibility())).map((e) => e.value).join(" "))); } catch { shown = null; }
  if (shown === null || canariesIn(shown).length) { withheld.push(file); return false; }
  await page.screenshot({ path: join(SHOT_DIR, file), ...opts }); return true;
};
// 3a: everything the server stores (the whole KV, not only "profiles": an added token stayed for the next click before).
// 3c: the admin doc (KV key "admin") is watched field by field. Its bookkeeping fields change on almost every logged
// action and are NOT a reason to start the server fresh: log (the event list), pending / pending_* (receipts waiting for
// the event queue), sessions (logins; a log-out is caught as "session ended" anyway). Every other field of the doc and
// every other key (profiles, extra_tokens, settings, backups, variables, event files ...) still counts.
const ADMIN_DOC_BOOKKEEPING = /^(log|sessions|pending(_\w+)?)$/;
const snap = () => { const o = new Map();
  for (const [k, v] of admin.m) {
    let doc = null; if (k === "admin") { try { const j = JSON.parse(v); if (j && typeof j === "object" && !Array.isArray(j)) doc = j; } catch {} }
    if (!doc) { o.set("kv:" + k, String(v)); continue; }
    for (const [f, x] of Object.entries(doc)) if (!ADMIN_DOC_BOOKKEEPING.test(f)) o.set("kv:admin." + f, JSON.stringify(x));
  }
  for (const [k, v] of admin.vars) o.set("var:" + k, String(v)); for (const [k, v] of admin.evFiles) o.set("file:" + k, String(v.length)); return o; };
const noiseKeys = new Set(); // keys that change by just loading a page (found per page before the clicking)
const changedKeys = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k) && !noiseKeys.has(k));
const settle = async (cap = 5000) => { // "network idle": nothing in flight for 400 ms, at most cap ms
  const t0 = Date.now(); let quiet = Date.now();
  while (Date.now() - t0 < cap) { if (inflight.size) quiet = Date.now(); else if (Date.now() - quiet >= 400) return true; await sleep(50); }
  return false;
};
const restart = async (why) => {
  admin.close(); admin = await startAdmin(); base = admin.base; servers.push(admin); restarts.push(redact(why).slice(0, 200));
  await page.context().clearCookies();
};
// Open the page logged in (logs in again if the login box shows; a fresh server if that does not work, e.g. admin switched off).
const openLogged = async (path, retry = true) => {
  cur = null; loggedIn = false; inflight.clear(); where = path + " (click pass)";
  await page.goto(base + path);
  const shown = async () => (await page.locator("#app").isVisible()) && !(await page.locator("#login").isVisible());
  await until(async () => (await shown()) || (await page.locator("#pc").isVisible()), 8000);
  if (!(await shown())) {
    let ok = false;
    try { await page.fill("#pc", admin.passcode, { timeout: 3000 }); await page.fill("#pw", admin.password, { timeout: 3000 }); loggedIn = true; await page.click("#go", { timeout: 3000 }); ok = await until(shown, 8000); } catch { ok = false; }
    if (!ok) { if (!retry) return false; await restart("could not open " + path + " logged in"); return openLogged(path, false); }
  }
  loggedIn = true;
  if (path === '/admin/usage' || path === '/admin/all') {
    await page.locator('#cfTrend').waitFor({state:'visible', timeout:8000});
    const filled = await page.locator('#cfquota').evaluate(card => {
      const rows = [...card.querySelectorAll('.quota-scroll:first-of-type table tr')];
      const has = (label, value) => rows.some(row => row.cells[0]?.innerText.trim() === label && row.cells[1]?.innerText.trim() === value);
      return has('Worker requests', '85.00%') && has('SQLite rows written', 'unsupported') &&
        /Saver (armed|active|off) · Worker threshold [0-9]+%/.test(card.innerText);
    });
    if (!filled) throw Error('Missing quota measurement, unsupported counter or saver state on '+path);
    const trend = page.locator('#cfTrend');
    const text = await trend.textContent();
    if (await trend.locator('tbody td').count() !== 64 || !text.includes('85.00%') || !text.includes('unsupported'))
      throw Error('Expected 8 UTC days for each quota counter, including high and unsupported usage');
    const summary = page.locator('#cfquota summary');
    await summary.click();
    if (!(await page.locator('#cfquota details table').textContent()).includes('fixture-worker')) throw Error('Missing quota script history');
    if (await page.locator('.quota-card').evaluate(el => el.scrollWidth > el.clientWidth + 1)) throw Error('Quota card overflow');
    await summary.click();
  }
  await settle(3000);
  return true;
};
const valueFor = (c) => {
  if (c.id === 'cf_quota_saver_percent') return '88';
  if (c.id === 'cf_quota_alert_percents') return '45,75';
  const hint = `${c.id} ${c.name} ${c.placeholder} ${c.label} ${c.aria_label}`.toLowerCase();
  if (c.type !== "password" && /rule/.test(`${c.id} ${c.name}`.toLowerCase())) return "me/site = main";
  if (c.type !== "password" && /group/.test(`${c.id} ${c.name}`.toLowerCase())) return "team = main, reserve";
  if (c.type === "password" || /token|\bpat\b|secret|passcode|password/.test(hint)) return CANARY.typed_secret;
  if (c.type === "number") return c.min || c.max || "5";
  if (c.type === "email") return "click-all@example.com";
  if (c.type === "url") return "https://example.com/click-all";
  if (c.type === "date") return "2027-01-31";
  if (c.type === "time") return "12:00";
  if (c.type === "datetime-local") return "2027-01-31T12:00";
  if (c.type === "month") return "2027-01";
  if (c.type === "week") return "2027-W05";
  if (c.type === "tel") return "5550100";
  if (/repo/.test(hint)) return "me/site";
  if (/branch/.test(hint)) return "main";
  if (/path|folder|dir\b/.test(hint)) return "events";
  if (/days|hours|minutes|seconds|limit|count|\bmax|\bmin\b|number|size|per /.test(hint)) return "5";
  if (/owner|user|login/.test(hint)) return "me";
  if (/url|link/.test(hint)) return "https://example.com/click-all";
  return "clickall"; // 2c: fits the name rules of the page (a-z 0-9 _ -); "click-all test" was refused everywhere
};
const OPTIONAL_BOX = /^(default|off|none|optional)\b/i; // a box that says so is left empty before a Save
// 3f: a filter / search box narrows the list the button sits in (the "choose…" pickers: "filter the choices"); it is not
// data for a Save. Filling it before the click removed the very choice button that was to be clicked.
const FILTER_BOX = /^(filter|search)\b/i;
const NO_FILL = new Set(["checkbox", "radio", "file", "hidden", "button", "submit", "reset", "image", "range", "color"]);
// Use one control. record=false: a replayed earlier click (only its outcome matters).
const act = async (key) => {
  const list = await live();
  const c = list.find((x) => x.key === key);
  if (!c) return { ok: false, why: "control not found after reload" };
  if (!usable(c)) return { ok: false, why: c.visible ? "control is disabled after reload" : "control is not visible after reload", c };
  let loc = page.locator(SELECTOR).nth(c.index);
  const out = { ok: true, c, action: "click", filled: [], emptied: [], populated_failure: "" };
  // re-review: only a choice of a "choose…" picker ([data-pkv] inside a .pk) may be used again with the boxes emptied (see below).
  const isChoice = !!(c.data && typeof c.data.pkv === "string");
  const pickerOf = (l) => l.evaluate((el) => { const w = el.closest(".pk"); return w ? "pk:" + (w.dataset.for || "") : ""; }).catch(() => "");
  const picker = isChoice ? await pickerOf(loc) : "";
  try {
    if (c.tag === "a" && (c.target === "_blank" || /^(https?:)?\/\//i.test(c.href) || /^(mailto|tel):/i.test(c.href))) { out.action = "skip (external link, not followed)"; out.skipped = true; return out; }
    if (c.tag === "select") {
      if ((c.options || 0) < 2) { out.action = "skip (select with fewer than 2 options)"; out.skipped = true; return out; }
      out.action = "choose the next option of";
      await loc.evaluate((el) => { el.selectedIndex = (el.selectedIndex + 1) % el.options.length; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); });
      return out;
    }
    if (c.tag === "textarea" || (c.tag === "input" && !NO_FILL.has(c.type))) {
      out.action = c.type === "password" ? "type a (made-up) secret into" : `type "${valueFor(c)}" into`;
      await loc.fill(valueFor(c), { timeout: 3000 }); await loc.blur({ timeout: 2000 }).catch(() => {});
      return out;
    }
    if (c.tag === "input" && (c.type === "file" || c.type === "hidden" || c.type === "range" || c.type === "color")) { out.action = `skip (input type ${c.type})`; out.skipped = true; return out; }
    if (c.tag === "button" || c.role === "button") { // one valid-looking value in every empty box next to the button, so a Save has something to save
      const idx = await page.evaluate(({ selector, index }) => {
        const all = [...document.querySelectorAll(selector)], el = all[index];
        // 2c: only the boxes that belong to the button - its form / fieldset / row, else the nearest of 3 ancestors that
        // holds boxes, and only if it holds at most 8 (a whole card of unrelated settings was filled before).
        let box = el && el.closest("form, fieldset, dialog, tr");
        for (let a = el && el.parentElement, n = 0; !box && a && n < 3; a = a.parentElement, n++) { const k = a.querySelectorAll("input, textarea").length; if (k) { box = k <= 8 ? a : null; break; } }
        if (!box) return [];
        return [...box.querySelectorAll("input, textarea")].map((f) => all.indexOf(f)).filter((i) => i >= 0).slice(0, 40);
      }, { selector: SELECTOR, index: c.index });
      for (const i of idx) {
        const f = list[i];
        if (!f || !usable(f) || f.read_only || !f.empty || NO_FILL.has(f.type) || OPTIONAL_BOX.test(f.placeholder) || FILTER_BOX.test(f.placeholder) || f.type === "search" || out.filled.length >= 12) continue;
        try { await page.locator(SELECTOR).nth(i).fill(valueFor(f), { timeout: 2000 }); out.filled.push(f.key); } catch {}
      }
    }
    // 3e: filling a box can add controls in front of the button (the editor draws a chip with a "×" button for every
    // value of a list box), so the position found before the filling may now be another element: find the button again by its key.
    // Re-review of 3f: the filling can also take the button away or disable it. For a Save that IS the failure: the click
    // with filled boxes is the operation under test, so it fails and nothing is emptied (an empty-form click proves nothing).
    // The one exception is a picker choice: filling a box of its row only draws the list of choices again (or moves the key to
    // a hidden twin). Then the boxes this click filled are emptied again - each one checked - and the SAME choice (same
    // data-pkv, same picker) is clicked. filled[] keeps what was filled, emptied[] what was really emptied, populated_failure why.
    const findKey = async () => (await live()).find((x) => x.key === key);
    const recover = async (why) => {
      out.populated_failure = why;
      if (!isChoice || !picker || out.emptied.length) return null;
      for (const k of [...out.filled].reverse()) {
        const f = (await live()).find((x) => x.key === k);
        let empty = false;
        if (f) { const l = page.locator(SELECTOR).nth(f.index); await l.fill("", { timeout: 2000 }).catch(() => {}); empty = (await l.inputValue({ timeout: 2000 }).catch(() => "?")) === ""; }
        if (!empty) { out.empty_failed = k; return null; }
        out.emptied.push(k);
      }
      const again = await findKey();
      if (!again || !usable(again) || !again.data || again.data.pkv !== c.data.pkv) return null;
      const l = page.locator(SELECTOR).nth(again.index);
      if ((await pickerOf(l)) !== picker) return null;
      out.action = "click (picker choice; the boxes filled next to it were emptied again: filling them hid it)";
      return l;
    };
    const notBack = () => (isChoice ? ` (picker choice: emptying them again did not bring it back${out.empty_failed ? "; could not empty " + out.empty_failed : ""})` : "");
    if (out.filled.length) {
      const again = await findKey();
      const why = !again ? "control not found again after filling the boxes next to it"
        : !usable(again) ? (again.visible ? "control is disabled after filling the boxes next to it" : "control is not visible after filling the boxes next to it") : "";
      if (!why) loc = page.locator(SELECTOR).nth(again.index);
      else { const l = await recover(why); if (!l) { out.ok = false; out.why = why + notBack(); return out; } loc = l; }
    }
    await loc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    try { await loc.click({ timeout: 3000 }); }
    catch (e) {
      const l = out.filled.length ? await recover("could not be used: " + String(e.message).split("\n")[0].slice(0, 200)) : null;
      if (!l) throw e;
      await l.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      await l.click({ timeout: 3000 });
    }
  } catch (e) { out.ok = false; out.why = "could not be used: " + String(e.message).split("\n")[0].slice(0, 200); }
  return out;
};

async function useOnce(path, item, mode, known, queue) {
  const rec = { n: clicks.length + 1, page: path, key: item.key, pass: mode, path: item.path, kind: "", section: "", text: "", action: "", filled: [], ms: 0,
    events: [], http: [], dialogs: [], sent: [], message_shown: false, new_text: [], bad_text: [], canary_visible: [], navigated: "", popup: "", busy_ms: 0,
    state_changed: false, state_keys: [], screenshot: "", session_ended: false, crashes: 0, revealed: 0, skipped: false, error: "" };
  clicks.push(rec); rec.origin = base;
  if (!(await openLogged(path))) { rec.error = "could not open the page logged in"; return rec; }
  for (const k of item.path) { // replay the clicks that make this control show
    cur = { events: [], http: [], dialogs: [] }; dialogMode = "accept";
    const r = await act(k); await settle(3000); cur = null;
    if (!r.ok) { rec.error = `earlier click ${k}: ${r.why}`; return rec; }
  }
  const before = await visibleText(), snap0 = snap(), url0 = page.url(), crashes0 = admin.crashes.length, srv = admin;
  const t0 = Date.now();
  cur = rec; dialogMode = mode;
  const r = await act(item.key);
  if (r.c) { rec.kind = r.c.tag + (r.c.type ? `[${r.c.type}]` : ""); rec.section = r.c.section; rec.text = redact(r.c.text || r.c.label || r.c.aria_label || r.c.title || r.c.placeholder); }
  rec.action = r.action || ""; rec.filled = r.filled || []; rec.emptied = r.emptied || []; rec.populated_failure = r.populated_failure || ""; rec.skipped = !!r.skipped;
  if (!r.ok) rec.error = r.why;
  if (r.ok && !r.skipped) {
    let idle = await settle(5000);
    // busy / disabled for more than 10 s: wait on while a request is still open or the control shows it is working
    while (Date.now() - t0 < 10500) {
      const st = (await live().catch(() => [])).find((x) => x.key === item.key);
      const working = !idle || (st && (st.busy || (st.disabled && (inflight.size > 0 || st.text !== r.c.text))));
      if (!working) break;
      await sleep(250); idle = inflight.size === 0;
    }
    if (Date.now() - t0 >= 10500) rec.busy_ms = Date.now() - t0;
  }
  await takeCsp();
  rec.ms = Date.now() - t0;
  const after = await visibleText();
  cur = null;
  const had = new Set(before.split("\n").map((l) => noClock(l.trim())).filter(Boolean));
  const fresh = [...new Set(after.split("\n").map((l) => l.trim()).filter((l) => l && !had.has(noClock(l))))];
  rec.message_shown = fresh.length > 0;
  rec.new_text = fresh.slice(0, 6).map((l) => redact(l).slice(0, 160));
  rec.bad_text = fresh.filter((l) => BAD_TEXT.test(l)).slice(0, 5).map((l) => redact(l).slice(0, 160));
  // 3d: wait for every 4xx body, then the FULL server text must have appeared with this click: more often in the visible
  // text after it than before it (text that was already there, or hidden text, does not count).
  await Promise.race([Promise.allSettled(rec.bodies || []), sleep(3000)]); delete rec.bodies;
  { const norm = (t) => String(t).replace(/\s+/g, " ").trim().toLowerCase(), count = (hay, needle) => hay.split(needle).length - 1;
    const flatB = norm(before), flatA = norm(await visibleText());
    for (const h of rec.http) { const m = norm(h.said); h.said_visible = m.length >= 4 && count(flatA, m) > count(flatB, m); h.said_stale = !h.said_visible && m.length >= 4 && count(flatA, m) > 0; } }
  rec.canary_visible = canariesIn(after).filter((k) => !canariesIn(before).includes(k));
  const rel = (u) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
  if (rel(page.url()) !== rel(url0)) rec.navigated = redact(rel(page.url())).slice(0, 200);
  rec.session_ended = !rec.navigated && (await page.locator("#login").isVisible().catch(() => false));
  rec.crashes = srv.crashes.length - crashes0;
  rec.state_keys = srv === admin ? changedKeys(snap0, snap()).map((k) => redact(k).slice(0, 80)).slice(0, 12) : [];
  rec.state_changed = rec.state_keys.length > 0;
  if (rec.http.some((h) => h.status >= 400 && !h.said_visible) && !rec.message_shown) { // evidence for "page showed NO message"
    try { mkdirSync(SHOT_DIR, { recursive: true }); const file = `click-${String(rec.n).padStart(4, "0")}.jpg`; rec.screenshot = (await safeShot(file, { type: "jpeg", quality: 60 })) ? "shots/" + file : "(withheld: a made-up secret was visible)"; } catch {}
  }
  if (queue && r.ok && !r.skipped && !rec.navigated && !rec.session_ended && item.path.length < MAX_DEPTH) { // 3e: a click that failed shows nothing to follow // controls this click made show
    for (const c of await live().catch(() => [])) if (usable(c) && !known.has(c.key)) { known.add(c.key); queue.push({ key: c.key, path: [...item.path, item.key], last: ENDS_SESSION.test(`${c.id} ${c.text} ${c.title} ${c.aria_label}`) }); rec.revealed++; }
  }
  if (rec.state_changed || rec.session_ended) await restart(`${rec.session_ended ? "session ended" : "stored state changed"} by ${item.key}`); // next click starts from the same state
  return rec;
}

async function clickPass(path) {
  const t0 = Date.now(), n0 = clicks.length, r0 = restarts.length;
  if (!deadline) deadline = t0 + BUDGET_MS;
  const ends = (c) => ENDS_SESSION.test(`${c.id} ${c.text} ${c.title} ${c.aria_label}`);
  if (Date.now() > deadline) { notReached.push({ page: path, key: "(whole page - no time left)" }); console.log(`click pass on ${path}: no time left`); return; }
  if (!(await openLogged(path))) throw new Error("click pass: could not open " + path);
  { const a = snap(); await openLogged(path); const b = snap(); for (const k of new Set([...a.keys(), ...b.keys()])) if (a.get(k) !== b.get(k)) noiseKeys.add(k); } // a plain reload is not a state change
  const known = new Set(), queue = [];
  for (const c of await live()) if (usable(c)) { known.add(c.key); queue.push({ key: c.key, path: [], last: ends(c) }); }
  console.log(`\nclick pass on ${path}: ${queue.length} visible, enabled controls to start with (${queue.filter((q) => usedKeys.has(q.key)).length} already used on an earlier page)`);
  const asked = [];
  while (queue.length) {
    // order: controls not used on an earlier page, then the others, session-ending controls last
    let i = queue.findIndex((q) => !q.last && !usedKeys.has(q.key)); if (i < 0) i = queue.findIndex((q) => !q.last); if (i < 0) i = 0;
    if (Date.now() > deadline) { for (const q of queue) notReached.push({ page: path, key: q.key }); break; }
    const item = queue.splice(i, 1)[0];
    const rec = await useOnce(path, item, "accept", known, item.last ? null : queue);
    if (rec.dialogs.length) asked.push(item);
  }
  for (const item of asked) { // the controls that asked: once more with Cancel
    if (Date.now() > deadline + 30000) { notReached.push({ page: path, key: item.key + " (Cancel pass)" }); continue; } // the Cancel pass may run 30 s over
    await useOnce(path, item, "dismiss", known, null);
  }
  for (const c of clicks.slice(n0)) if (!c.skipped && !c.error) usedKeys.add(c.key); // 3d: only a control that was really used
  cur = null; where = "(after the click pass)";
  console.log(`click pass on ${path}: ${clicks.length - n0} clicks in ${Math.round((Date.now() - t0) / 1000)} s, ${restarts.length - r0} server restarts, ${notReached.filter((q) => q.page === path).length} not reached`);
}

// ---- piece 3a: viewports + themes ----
const VIEWPORTS = [{ name: "mobile", width: 390, height: 844 }, { name: "desktop", width: 1400, height: 900 }];
const THEMES = ["light", "dark"]; // prefers-color-scheme
const SHOT_DIR = join(OUT_DIR, "shots");
const views = []; // one record per page x viewport x theme
// Runs in the page: horizontal overflow, elements wider than the viewport, text contrast below 4.5:1 (sampled).
const measure = ({ maxWide, maxContrast, maxNodes }) => {
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const clean = (s, n = 60) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
  const name = (el) => el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "");
  const shown = (el) => { if (typeof el.checkVisibility === "function" && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const scrollsInside = (el) => { for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) { const o = getComputedStyle(a).overflowX; if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") return true; } return false; };
  // 1. overflow + wide elements (outermost only; an element inside its own scroll box is fine)
  const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0);
  const wide = [], past = [];
  for (const el of document.body ? document.body.querySelectorAll("*") : []) {
    if (!shown(el) || scrollsInside(el)) continue;
    const r = el.getBoundingClientRect();
    const isWide = r.width > vw + 1, isPast = !isWide && r.right > vw + 1 && r.left < vw;
    if (!isWide && !isPast) continue;
    if ((isWide ? wide : past).some((w) => w.el.contains(el))) continue;
    (isWide ? wide : past).push({ el, what: name(el), width: Math.round(r.width), right: Math.round(r.right), text: clean(el.textContent, 40) });
  }
  // 2. contrast
  const cv = document.createElement("canvas"); cv.width = cv.height = 1;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  const cache = new Map();
  const rgba = (c) => { if (cache.has(c)) return cache.get(c); let v = null; try { cx.clearRect(0, 0, 1, 1); cx.fillStyle = "#000"; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; v = [d[0], d[1], d[2], d[3] / 255]; } catch { v = null; } cache.set(c, v); return v; };
  const over = (top, under) => { const a = top[3]; return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1]; };
  const lum = (c) => { const f = (x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const canvasBg = (() => { const cs = getComputedStyle(document.documentElement).colorScheme || ""; return dark && /dark/.test(cs) ? [18, 18, 18, 1] : [255, 255, 255, 1]; })(); // what the browser paints when nothing sets a background
  const background = (el) => { // composite the backgrounds of the ancestors; null = cannot tell (image / gradient)
    const layers = [];
    for (let a = el; a; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.backgroundImage && s.backgroundImage !== "none") return null;
      const c = rgba(s.backgroundColor); if (!c) return null;
      if (c[3] > 0) { layers.push(c); if (c[3] >= 0.999) break; }
    }
    let bg = layers.length && layers[layers.length - 1][3] >= 0.999 ? layers.pop() : canvasBg;
    while (layers.length) bg = over(layers.pop(), bg);
    return bg;
  };
  const hex = (c) => "#" + c.slice(0, 3).map((x) => Math.round(x).toString(16).padStart(2, "0")).join("");
  const pal = new Map(); // every colour pair of the visible text, to tell whether dark differs from light
  const low = new Map(); let nodes = 0, checked = 0, unknown = 0;
  const tw = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  for (let n = tw.nextNode(); n && nodes < maxNodes; n = tw.nextNode()) {
    const text = clean(n.nodeValue, 50); const el = n.parentElement;
    if (!text || !el || /^(script|style|noscript|option|title)$/i.test(el.tagName)) continue;
    nodes++;
    if (!shown(el) || el.closest(":disabled, [aria-disabled=true]")) continue; // disabled controls are exempt
    const s = getComputedStyle(el); let fg = rgba(s.color); const bg = background(el);
    if (!fg || !bg) { unknown++; continue; }
    let op = 1; for (let a = el; a; a = a.parentElement) op *= Number(getComputedStyle(a).opacity || 1);
    fg = over([fg[0], fg[1], fg[2], fg[3] * op], bg);
    const l1 = lum(fg), l2 = lum(bg), ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    checked++;
    { const pk = `${hex(fg)} on ${hex(bg)}`; pal.set(pk, (pal.get(pk) || 0) + 1); }
    if (ratio >= 4.5) continue;
    const px = parseFloat(s.fontSize) || 0, bold = Number(s.fontWeight) >= 700, large = px >= 24 || (px >= 18.66 && bold);
    const key = `${hex(fg)} on ${hex(bg)}${large ? " (large)" : ""}`;
    const e = low.get(key) || { colors: key, ratio: Math.round(ratio * 100) / 100, large, count: 0, where: name(el), text, font_px: Math.round(px) };
    e.count++; low.set(key, e);
  }
  const lows = [...low.values()].sort((a, b) => a.ratio - b.ratio);
  const strip = (w) => ({ what: w.what, width: w.width, right: w.right, text: w.text });
  // content cut off sideways by overflow hidden / clip (it makes no page overflow, so it is counted on its own)
  const clipped = [];
  for (const el of document.body ? document.body.querySelectorAll("*") : []) {
    if (/^(input|textarea|select|svg|canvas|img)$/i.test(el.tagName) || el.clientWidth <= 0 || el.scrollWidth <= el.clientWidth + 1 || !shown(el)) continue;
    const cs = getComputedStyle(el);
    if ((cs.overflowX === "hidden" || cs.overflowX === "clip") && cs.textOverflow !== "ellipsis") clipped.push({ what: name(el), by_px: el.scrollWidth - el.clientWidth, text: clean(el.textContent, 40) });
  }
  const bodyBg = document.body ? background(document.body) : null;
  return { viewport_width: vw, scroll_width: scrollWidth, overflow_px: Math.max(0, scrollWidth - vw), wide_count: wide.length, wide: wide.slice(0, maxWide).map(strip),
    past_right_count: past.length, past_right: past.slice(0, maxWide).map(strip), text_nodes: nodes, contrast_checked: checked, contrast_unknown: unknown,
    contrast_low_nodes: lows.reduce((n, e) => n + e.count, 0), contrast_low_pairs: lows.length, contrast_low: lows.slice(0, maxContrast),
    clipped_count: clipped.length, clipped: clipped.slice(0, maxWide), prefers_dark: !!dark, page_bg: bodyBg ? hex(bodyBg) : "?", page_fg: (() => { const c = document.body && rgba(getComputedStyle(document.body).color); return c ? hex(c) : "?"; })(),
    palette_size: pal.size, palette: [...pal].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => k) };
};
async function viewPass() {
  const t0 = Date.now();
  mkdirSync(SHOT_DIR, { recursive: true });
  for (const vp of VIEWPORTS) for (const theme of THEMES) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.emulateMedia({ colorScheme: theme });
    for (const p of PAGES) {
      const v = { page: p, viewport: `${vp.width}x${vp.height}`, viewport_name: vp.name, theme, opened: false, screenshot: "", error: "" };
      views.push(v);
      try {
        v.opened = await openLogged(p);
        if (!v.opened && (p === '/admin/all' || p === '/admin/usage')) throw Error('Could not open quota view');
        if (!v.opened) { v.error = "could not open the page logged in"; continue; }
        where = `${p} (${vp.name}, ${theme})`;
        Object.assign(v, await page.evaluate(measure, { maxWide: 8, maxContrast: 12, maxNodes: 4000 }));
        for (const k of ["wide", "past_right", "contrast_low"]) v[k] = JSON.parse(redact(JSON.stringify(v[k])));
        const file = `${p.replace(/^\//, "").replace(/\//g, "-")}-${vp.name}-${theme}.jpg`;
        const okShot = await safeShot(file, { fullPage: true, type: "jpeg", quality: 60 });
        v.screenshot = okShot ? "shots/" + file : "(withheld: a made-up secret was visible)";
      } catch (e) {
        if (!v.opened && (p === '/admin/all' || p === '/admin/usage')) throw Error(p+' '+vp.name+' '+theme+': '+e.message);
        v.error = String(e.message).split("\n")[0].slice(0, 200);
      }
    }
  }
  await page.setViewportSize({ width: 1400, height: 900 }); await page.emulateMedia({ colorScheme: null });
  where = "(after the viewport pass)";
  const ok = views.filter((v) => v.opened && !v.error);
  // 3b: does dark differ from light? (same page + viewport: page background or the colours of the text)
  for (const d of ok.filter((v) => v.theme === "dark")) { const l = ok.find((v) => v.theme === "light" && v.page === d.page && v.viewport === d.viewport);
    d.dark_differs = l ? d.page_bg !== l.page_bg || [...d.palette].sort().join("|") !== [...l.palette].sort().join("|") : null; }
  const darks = ok.filter((v) => v.theme === "dark" && v.dark_differs !== null);
  console.log(`\nviewport / theme pass: ${ok.length}/${views.length} page views in ${Math.round((Date.now() - t0) / 1000)} s; ` +
    `${ok.filter((v) => v.overflow_px > 0).length} with horizontal overflow, ${ok.filter((v) => v.wide_count > 0).length} with elements wider than the viewport, ${ok.filter((v) => v.contrast_low_nodes > 0).length} with text below 4.5:1; ` +
    `dark differs from light on ${darks.filter((v) => v.dark_differs).length}/${darks.length} views; text checked for contrast: ${ok.reduce((n, v) => n + (v.contrast_checked || 0), 0)} (could not tell: ${ok.reduce((n, v) => n + (v.contrast_unknown || 0), 0)})`);
  for (const v of views) console.log(v.error ? `  ${v.page} ${v.viewport} ${v.theme}: ERROR ${v.error}` :
    `  ${v.page} ${v.viewport} ${v.theme}: overflow=${v.overflow_px} wide=${v.wide_count} past_right=${v.past_right_count} clipped=${v.clipped_count} contrast checked=${v.contrast_checked} unknown=${v.contrast_unknown} low=${v.contrast_low_nodes} pairs=${v.contrast_low_pairs}` +
    ` bg=${v.page_bg} fg=${v.page_fg} colours=${v.palette_size} top=${v.palette[0] || "-"}` + (v.theme === "dark" ? ` dark_differs=${v.dark_differs}` : ""));
}
function viewFindings() { // overflow: one per page x viewport (theme does not matter); contrast: one per theme x colour pair, with the pages it shows on
  const seen = new Set(), pairs = new Map();
  for (const v of views) {
    if (v.error) { findings.push({ severity: "low", what: "viewport / theme view failed", page: v.page, control: `${v.viewport} ${v.theme}`, pass: "view", click: 0, detail: v.error, repro: `log in, open ${v.page} at ${v.viewport}, ${v.theme}` }); continue; }
    const k = v.page + " " + v.viewport;
    if ((v.overflow_px > 0 || v.wide_count > 0) && !seen.has(k)) { seen.add(k);
      findings.push({ severity: v.overflow_px > 0 ? "medium" : "low", what: v.overflow_px > 0 ? "horizontal overflow" : "element wider than the viewport (page does not scroll sideways)", page: v.page, control: `${v.viewport} (${v.viewport_name})`, pass: "view", click: 0,
        detail: (`page is ${v.scroll_width} px wide in a ${v.viewport_width} px viewport (+${v.overflow_px} px); ${v.wide_count} wider than the viewport: ` + v.wide.map((w) => `${w.what} ${w.width} px`).join(", ") +
          (v.past_right_count ? `; ${v.past_right_count} past the right edge: ` + v.past_right.map((w) => `${w.what} to ${w.right} px`).join(", ") : "")).slice(0, 400) + `; screenshot ${v.screenshot}`,
        repro: `log in, open ${v.page} in a ${v.viewport} window` }); }
    for (const c of v.contrast_low || []) { const pk = `${v.theme} ${c.colors}`; const e = pairs.get(pk) || { ...c, theme: v.theme, pages: new Set(), nodes: 0, shot: v.screenshot, page: v.page, viewport: v.viewport }; e.pages.add(v.page); e.nodes = Math.max(e.nodes, c.count); pairs.set(pk, e); }
  }
  const okViews = views.filter((v) => v.opened && !v.error), darkViews = okViews.filter((v) => v.theme === "dark" && v.dark_differs !== null && v.dark_differs !== undefined);
  const same = darkViews.filter((v) => !v.dark_differs);
  if (darkViews.length && same.length) findings.push({ severity: "low", what: same.length === darkViews.length ? "no dark theme: every page looks the same with prefers-color-scheme: dark" : "no dark theme on some pages (same colours as light)",
    page: same[0].page, control: "prefers-color-scheme: dark", pass: "view", click: 0,
    detail: `${same.length}/${darkViews.length} dark views have the page background (${same[0].page_bg}) and the text colours of the light view; pages: ${[...new Set(same.map((v) => v.page))].join(", ")}`.slice(0, 400),
    repro: `log in, open ${same[0].page} with the system set to dark` });
  if (okViews.length && okViews.every((v) => !v.contrast_checked)) findings.push({ severity: "medium", what: "HARNESS: the contrast check measured no text at all", page: PAGES[0], control: "viewport / theme pass", pass: "view", click: 0,
    detail: `checked 0 texts on ${okViews.length} views (could not tell: ${okViews.reduce((n, v) => n + (v.contrast_unknown || 0), 0)}); \"0 below 4.5:1\" means nothing`, repro: "" });
  const clip = new Map(); for (const v of okViews) if (v.clipped_count) { const k = v.page + " " + v.viewport; if (!clip.has(k)) clip.set(k, v); }
  for (const v of clip.values()) findings.push({ severity: "info", what: "content cut off sideways (overflow hidden), check the screenshot", page: v.page, control: `${v.viewport} (${v.viewport_name})`, pass: "view", click: 0,
    detail: (`${v.clipped_count} elements: ` + v.clipped.map((c) => `${c.what} by ${c.by_px} px`).join(", ")).slice(0, 360) + `; screenshot ${v.screenshot}`, repro: `log in, open ${v.page} in a ${v.viewport} window` });
  const list = [...pairs.values()].sort((a, b) => a.ratio - b.ratio);
  for (const e of list.slice(0, 40)) findings.push({ severity: e.ratio < 3 && !e.large ? "medium" : "low", what: `text contrast ${e.ratio}:1 (below 4.5:1), ${e.theme} theme`, page: e.page, control: `${e.colors} at ${e.where}`, pass: "view", click: 0,
    detail: `"${e.text}" (${e.font_px} px${e.large ? ", large text: 3:1 would do" : ""}); up to ${e.nodes} texts per page; on ${[...e.pages].join(", ")}; screenshot ${e.shot}`.slice(0, 400), repro: `log in, open ${e.page} at ${e.viewport} with prefers-color-scheme: ${e.theme}` });
  if (list.length > 40) findings.push({ severity: "info", what: "more low-contrast colour pairs not listed", page: PAGES[0], control: `${list.length - 40} pairs`, pass: "view", click: 0, detail: "see views[] in the JSON", repro: "" });
}
// ---- piece 3a: Markdown report ----
function writeReport(ctx) {
  const cell = (s) => String(s ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").replace(/</g, "&lt;").trim();
  const row = (a) => "| " + a.map(cell).join(" | ") + " |";
  const table = (head, rows) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");
  const sev = (s) => findings.filter((f) => f.severity === s);
  const L = [];
  L.push(`## Admin click-all: ${ctx.worker}`, "");
  L.push(`${ctx.failed ? "**FAILED**" : "Passed"}: ${ctx.results.length - ctx.failed}/${ctx.results.length} steps. Run time ${ctx.seconds} s. Findings: **${sev("high").length} high, ${sev("medium").length} medium, ${sev("low").length} low**, ${sev("info").length} info.`, "");
  L.push(table(["Check", "Result"], [
    ["Pages", `${PAGES.length} (${PAGES.join(", ")})`],
    ["Controls in the inventory", `${ctx.totals.controls} (${ctx.totals.distinct} distinct, ${ctx.totals.visible} visible, ${ctx.totals.disabled} disabled)`],
    ["Clicks", `${ctx.clickTotals.attempted} attempted: ${ctx.clickTotals.succeeded} succeeded, ${ctx.clickTotals.skipped} skipped, ${ctx.clickTotals.failed} failed; ${ctx.clickTotals.controls_used} of ${ctx.clickTotals.controls_attempted} controls used; ${ctx.clickTotals.with_dialog} asked first; ${ctx.clickTotals.state_changing} changed stored state; ${ctx.clickTotals.not_reached} not reached`],
    ["Page views (viewport x theme)", `${views.filter((v) => v.opened && !v.error).length}/${views.length}; ${views.filter((v) => v.overflow_px > 0).length} with horizontal overflow; ${views.filter((v) => v.contrast_low_nodes > 0).length} with text below 4.5:1`],
    ["Problems while only visiting", ctx.problems.length], ["Worker exceptions", ctx.crashes.length], ["Requests that left localhost", ctx.offsite.length], ["Canary secrets in the JSON", ctx.leaked.length ? ctx.leaked.join(", ") : 0],
  ]), "");
  if (ctx.failed) L.push("Failed steps:", ...ctx.results.filter((r) => r.startsWith("FAIL")).map((r) => "- " + cell(r)), "");
  L.push("### Per page", "", table(["Page", "Controls", "Visible", "Clicks", "Controls used", "Asked first", "Changed state", "Not reached", "High", "Medium", "Low", "Info"],
    PAGES.map((p) => { const inv = ctx.pages.find((x) => x.page === p) || {}, t = ctx.byPage[p] || {}; return [p, inv.controls ?? "-", inv.visible ?? "-", t.clicks ?? "-", t.controls_used ?? "-", t.with_dialog ?? "-", t.state_changing ?? "-", t.not_reached ?? "-", t.high ?? "-", t.medium ?? "-", t.low ?? "-", t.info ?? "-"]; })), "");
  if (views.length) L.push("### Viewports and themes", "", table(["Page", "Viewport", "Theme", "Overflow px", "Wider than viewport", "Past right edge", "Cut off", "Texts checked", "Texts below 4.5:1", "Colour pairs below", "Lowest", "Page bg", "Dark differs", "Screenshot"],
    views.map((v) => [v.page, v.viewport, v.theme, v.error ? "error" : v.overflow_px, v.wide_count ?? "-", v.past_right_count ?? "-", v.clipped_count ?? "-", v.contrast_checked ?? "-", v.contrast_low_nodes ?? "-", v.contrast_low_pairs ?? "-",
      v.contrast_low && v.contrast_low[0] ? v.contrast_low[0].ratio + ":1" : "-", v.page_bg ?? "-", v.theme === "dark" ? (v.dark_differs === true ? "yes" : v.dark_differs === false ? "NO" : "-") : "", v.screenshot || v.error])), "");
  for (const s of ["high", "medium", "low"]) {
    const fs = sev(s);
    L.push(`### ${s[0].toUpperCase() + s.slice(1)} findings (${fs.length})`, "");
    L.push(fs.length ? table(["Page", "Control", "What", "Detail", "Repro"], fs.map((f) => [f.page, "`" + f.control + "`", f.what, f.detail, f.repro])) : "None.", "");
  }
  const groups = new Map(); for (const f of sev("info")) { const k = f.what.replace(/\s*\((accepted|cancelled)\)/, ""); groups.set(k, (groups.get(k) || 0) + 1); }
  L.push(`### Info (${sev("info").length})`, "", groups.size ? table(["What", "Count"], [...groups].sort((a, b) => b[1] - a[1])) : "None.", "");
  L.push("Full detail: `admin-click-all-inventory.json` (findings[], clicks[], views[], controls[]) and `shots/` in the artifact " + (SHARD ? "`admin-click-all-" + TARGET + "-" + SHARD + "`" : "of this job (CI: `admin-click-all-<target>-<shard>`)") + ".", "");
  const md = redact(L.join("\n"));
  writeFileSync(join(OUT_DIR, "admin-click-all-report.md"), md);
  return md.length;
}

// 3c: answers that are right by design in THIS test setup. Exact control + status + route + server text; anything else
// from the same control is still a finding. Listed in the report as info "expected by design" with the reason.
const EXPECTED = [
  { control: "#fmake", status: 400, method: "POST", path: "/admin/api/tokens", said: "the admin page must be opened over https",
    reason: "genuine server guard (app-manifest.js): creating a GitHub App needs an https origin; the test server is http://localhost. Not served as https on purpose: the next step would send the browser to github.com, which this test never reaches." },
];
const expectedFor = (rec, h) => EXPECTED.find((e) => e.control === rec.key && e.status === h.status && e.method === h.method && h.url.split("?")[0] === e.path && h.said === e.said
  && h.said_visible && /^http:\/\/localhost:\d+$/.test(rec.origin || "")); // 3d: only the VISIBLE refusal on the http://localhost test server
// Error gate (CLICK_ALL_FAIL_ERRORS): page errors, CSP violations, HTTP 5xx and Worker exceptions from the visits, the
// clicks and the views. An EXPECTED entry with a matching kind + text (+ page) excuses one; it is listed with its reason.
const GATE_KINDS = ["pageerror", "csp", "http5xx", "crash"];
const missingReason = (list) => list.filter((e) => typeof e.reason !== "string" || !e.reason.trim() || /[\r\n]/.test(e.reason));
const expectedError = (err, list) => list.find((e) => e.kind === err.kind && e.text instanceof RegExp && e.text.test(err.text) && (!e.page || e.page.test(err.page)));
function gateErrors({ problems, clicks, crashes }, list = EXPECTED) {
  const all = [];
  for (const p of problems) if (GATE_KINDS.includes(p.kind)) all.push({ kind: p.kind, page: p.page, where: "visit / view", text: String(p.text) });
  for (const c of clicks) {
    for (const e of c.events || []) if (GATE_KINDS.includes(e.kind)) all.push({ kind: e.kind, page: c.page, where: `click ${c.key}`, text: String(e.text) });
    for (const h of c.http || []) if (h.status >= 500) all.push({ kind: "http5xx", page: c.page, where: `click ${c.key}`, text: `${h.status} ${h.method} ${h.url}` });
  }
  for (const x of crashes) all.push({ kind: "crash", page: "(server)", where: "worker.fetch", text: String(x) });
  const errors = [], allowed = [];
  for (const e of all) { const x = expectedError(e, list); if (x) allowed.push({ ...e, reason: x.reason }); else errors.push(e); }
  return { errors, allowed };
}
{ const bad = missingReason(EXPECTED);
  step("allow-list: every EXPECTED entry has a one-line reason", bad.length === 0, bad.map((e) => e.control || e.kind || "?").join(", ")); }
function buildFindings() {
  for (const c of clicks) c.outcome = c.skipped ? "skipped" : c.error ? "failed" : "succeeded";
  const add = (severity, what, rec, detail) => findings.push({ severity, what, page: rec.page, control: rec.key, pass: rec.pass, click: rec.n, detail: redact(detail).slice(0, 400),
    repro: `log in, open ${rec.page}` + rec.path.map((k) => `, click ${k}`).join("") + (rec.filled.length ? `, fill ${rec.filled.join(", ")}` : "") + `, ${rec.action || "click"} ${rec.key}` +
      (rec.dialogs.length ? ` and ${rec.pass === "accept" ? "accept" : "cancel"} the ${rec.dialogs[0].type} dialog` : "") });
  for (const rec of clicks) {
    const raw = JSON.stringify({ e: rec.events, h: rec.http, d: rec.dialogs }), inRaw = canariesIn(raw + rec.popup);
    if (inRaw.length) { const clean = JSON.parse(redact(raw)); rec.events = clean.e; rec.http = clean.h; rec.dialogs = clean.d; rec.popup = redact(rec.popup); }
    const said = rec.new_text[0] ? `page showed: ${rec.new_text[0]}` : "page showed nothing new";
    for (const e of rec.events) {
      if (e.kind === "pageerror") add("high", "page error", rec, e.text);
      else if (e.kind === "csp") add("high", "CSP violation", rec, e.text);
      else if (e.kind === "console") { const m = /status of (\d{3})/.exec(e.text); if (!(m && rec.http.some((h) => String(h.status) === m[1]))) add("medium", "console error", rec, e.text); }
      else add("medium", e.kind, rec, e.text);
    }
    for (const h of rec.http) if (rec.session_ended && h.status === 401) add("info", "401 after the session ended (expected: that is how the page shows the login box)", rec, `${h.status} ${h.method} ${h.url}`);
      else if (expectedFor(rec, h)) add("info", "expected by design (allow-list)", rec, `${h.status} ${h.method} ${h.url}; server said: ${h.said}; shown on the page: ${h.said_visible ? "yes" : "NO"}; why: ${expectedFor(rec, h).reason}`);
      else { // 3b: a 4xx whose server text is not on the page = "silent refusal" (medium; fails the run with CLICK_ALL_FAIL_SILENT=1)
        const silent = h.status < 500 && !h.said_visible && (!!h.said || !rec.message_shown); // 3d: an empty / unread body with nothing new on the page is silent too
        add(h.status >= 500 ? "high" : silent ? "medium" : "low",
          h.status >= 500 ? "server error (5xx)"
            : silent ? (h.said ? "silent refusal: 4xx, what the server said did not appear on the page" + (h.said_stale ? " (the same text was already there before the click)" : rec.message_shown ? " (other new text did)" : "")
              : `silent refusal: 4xx with ${h.body_read ? "an empty" : "an unread"} body and nothing new on the page`)
            : h.said_visible ? "4xx answer, page shows what the server said" : "4xx answer without a server text, page showed new text",
          rec, `${h.status} ${h.method} ${h.url}; server said: ${h.said || "(nothing)"}; ${said}` + (rec.screenshot && !h.said_visible ? `; screenshot ${rec.screenshot}` : ""));
        if (silent) findings.at(-1).silent = true;
      }
    if (rec.pass === "dismiss" && rec.dialogs.length && (rec.sent.length || rec.state_changed)) add("high", "Cancel on the dialog still sent a request or changed what is stored", rec, `${rec.sent.join(", ") || "no request seen"}; stored state changed: ${rec.state_keys.join(", ") || "no"}`);
    if (rec.crashes) add("high", "the Worker threw", rec, `${rec.crashes} exception(s) in worker.fetch`);
    if (inRaw.length) add("high", "secret (canary) in the console, a dialog or a request URL", rec, inRaw.join(", "));
    if (rec.canary_visible.length) add("high", "secret (canary) became visible on the page", rec, rec.canary_visible.join(", "));
    if (rec.busy_ms) add("medium", "busy / disabled for more than 10 s", rec, `still working after ${rec.busy_ms} ms`);
    for (const t of rec.bad_text) add("medium", "undefined / NaN / [object Object] in visible text", rec, t);
    if (rec.popup) add("low", "opened a new window", rec, rec.popup);
    if (rec.navigated) add(rec.kind === "a" ? "info" : "low", "navigated away (went back)", rec, rec.navigated);
    if (rec.session_ended) add(ENDS_SESSION.test(rec.text + " " + rec.key) ? "info" : "medium", ENDS_SESSION.test(rec.text + " " + rec.key) ? "ends the session (expected)" : "ended the session unexpectedly", rec, said);
    if (rec.error) add(/not found|not visible|disabled after reload/.test(rec.error) ? "info" : "low", "control could not be used", rec, rec.error);
    if (rec.skipped) add("info", "not used", rec, rec.action);
    for (const d of rec.dialogs) add("info", `${d.type} dialog (${rec.pass === "accept" ? "accepted" : "cancelled"})`, rec, d.message);
  }
  for (const p of CLICK_PAGES) { const left = notReached.filter((q) => q.page === p); if (left.length) findings.push({ severity: "info", what: "not reached within the time budget", page: p, control: `${left.length} controls`, pass: "", click: 0,
    detail: `${left.filter((q) => usedKeys.has(q.key)).length} of them were used on another page; ` + left.slice(0, 30).map((q) => q.key).join(" | ").slice(0, 330), repro: "raise CLICK_ALL_BUDGET_S" }); }
  viewFindings();
  const order = { high: 0, medium: 1, low: 2, info: 3 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.click - b.click);
  const n = (s) => findings.filter((f) => f.severity === s).length;
  // 3d: attempted / succeeded / skipped / failed are counted apart; "controls_used" = controls with at least one succeeded use.
  const cov = (cs) => ({ attempted: cs.length, succeeded: cs.filter((c) => c.outcome === "succeeded").length, skipped: cs.filter((c) => c.outcome === "skipped").length, failed: cs.filter((c) => c.outcome === "failed").length,
    controls_attempted: new Set(cs.map((c) => c.key)).size, controls_used: new Set(cs.filter((c) => c.outcome === "succeeded").map((c) => c.key)).size });
  const by_page = Object.fromEntries(CLICK_PAGES.map((p) => { const cs = clicks.filter((c) => c.page === p), fs = findings.filter((f) => f.page === p), k = (s) => fs.filter((f) => f.severity === s).length;
    return [p, { clicks: cs.length, ...cov(cs), with_dialog: cs.filter((c) => c.pass === "accept" && c.dialogs.length).length, state_changing: cs.filter((c) => c.state_changed).length,
      not_reached: notReached.filter((q) => q.page === p).length, findings: fs.length, high: k("high"), medium: k("medium"), low: k("low"), info: k("info") }]; }));
  return { by_page, clicks: clicks.length, ...cov(clicks), with_dialog: clicks.filter((c) => c.pass === "accept" && c.dialogs.length).length,
    state_changing: clicks.filter((c) => c.state_changed).length, server_restarts: restarts.length, not_reached: notReached.length,
    findings: findings.length, high: n("high"), medium: n("medium"), low: n("low"), info: n("info") };
}

// ---- self-test of act() (re-review): an empty-form click may not be credited ----
// Three made-up forms, no server: (a) healthy Save: the box is filled, the click arrives once. (b) NEGATIVE CONTROL: Save is
// disabled as soon as its box holds a value - act() must FAIL, must not click and must not empty the box. (c) picker choice
// that is drawn away when a box of its row is filled - act() must empty that box again and click the same choice.
async function selfTest() {
  where = "(self-test)"; cur = null;
  await page.setContent(`<!doctype html><html><body><h2>Self-test</h2>
<form id="st-a" onsubmit="return false"><input id="st-a-name" name="st_a_name"><button type="button" id="st-a-save">Save</button></form>
<form id="st-b" onsubmit="return false"><input id="st-b-name" name="st_b_name"><button type="button" id="st-b-save">Save</button></form>
<form id="st-c" onsubmit="return false"><input id="st-c-list" name="st_c_list"><div class="pk" data-for="st"><div class="pko"></div></div></form>
<script>
window.__st = { a: 0, b: 0, c: 0 };
const g = (i) => document.getElementById(i);
g("st-a-save").addEventListener("click", () => { window.__st.a++; });
g("st-b-save").addEventListener("click", () => { window.__st.b++; });
g("st-b-name").addEventListener("input", () => { g("st-b-save").disabled = !!g("st-b-name").value; });
const pko = document.querySelector("#st-c .pko");
const draw = () => { pko.innerHTML = g("st-c-list").value ? "" : '<button type="button" data-pkv="me/site">me/site</button>'; };
g("st-c-list").addEventListener("input", draw); draw();
pko.addEventListener("click", (ev) => { if (ev.target.closest("[data-pkv]")) window.__st.c++; });
</script></body></html>`);
  const state = () => page.evaluate(() => ({ ...window.__st, a_box: document.getElementById("st-a-name").value.length, b_box: document.getElementById("st-b-name").value.length,
    c_box: document.getElementById("st-c-list").value.length, b_disabled: document.getElementById("st-b-save").disabled }));
  const a = await act("#st-a-save"), sa = await state();
  step("self-test: a healthy Save is clicked once with its box filled", a.ok === true && sa.a === 1 && sa.a_box > 0 && a.filled.length === 1 && a.emptied.length === 0,
    `ok=${a.ok} clicks=${sa.a} filled=${(a.filled || []).length} box=${sa.a_box} chars${a.why ? " why=" + a.why : ""}`);
  const b = await act("#st-b-save"), sb = await state();
  step("self-test (negative control): a Save that is disabled once its box is filled FAILS and is not clicked with the box emptied",
    b.ok === false && sb.b === 0 && sb.b_box > 0 && sb.b_disabled === true && (b.emptied || []).length === 0 && /disabled after filling/.test(b.why || ""),
    `ok=${b.ok} clicks=${sb.b} box=${sb.b_box} chars emptied=${(b.emptied || []).length} why=${b.why || "-"}`);
  const choice = (await live()).find((x) => x.data && x.data.pkv === "me/site");
  const c = choice ? await act(choice.key) : { ok: false, why: "the choice was not in the inventory", filled: [], emptied: [] }, sc = await state();
  step("self-test: a picker choice hidden by the filling is clicked after the box is emptied again",
    c.ok === true && sc.c === 1 && sc.c_box === 0 && (c.filled || []).length === 1 && (c.emptied || []).length === 1 && !!c.populated_failure,
    `ok=${c.ok} clicks=${sc.c} filled=${(c.filled || []).length} emptied=${(c.emptied || []).length} first try: ${c.populated_failure || "-"}${c.why ? " why=" + c.why : ""}`);
  // (d) error gate: a made-up page on the test origin (answered by the browser, never by the Worker) throws, logs a
  // warning and fetches a URL that answers 500. Both must be caught by the real listeners and must trip the gate; the
  // warning must not. The same for a click record; an allow-list entry with a reason excuses, one without is flagged.
  const n0 = problems.length, ST = "/__click_all_self_test";
  const stRoute = (u) => u.pathname.startsWith(ST);
  await page.route(stRoute, (r) => new URL(r.request().url()).pathname === ST + "/500"
    ? r.fulfill({ status: 500, contentType: "text/plain", body: "self-test 500" })
    : r.fulfill({ status: 200, contentType: "text/html", body: `<!doctype html><html><head><title>st</title></head><body>self-test
<script>console.warn("self-test warning"); fetch("${ST}/500").then(() => { document.title = "fetched"; });
setTimeout(() => { throw new Error("self-test page error"); }, 0);</script></body></html>` }));
  await page.goto(base + ST + "/page").catch(() => {});
  await until(async () => (await page.title()) === "fetched" && problems.slice(n0).some((p) => p.kind === "pageerror"), 5000);
  await page.unroute(stRoute).catch(() => {});
  const mine = problems.splice(n0); // the made-up errors never count for the real run
  const gv = gateErrors({ problems: mine, clicks: [], crashes: [] }, []), kinds = gv.errors.map((e) => e.kind).sort().join(",");
  step("self-test (error gate): a page error and an HTTP 5xx while visiting fail CLICK_ALL_FAIL_ERRORS, a console warning does not",
    kinds === "http5xx,pageerror" && gv.errors.some((e) => /^500 GET /.test(e.text)) && gv.errors.some((e) => /self-test page error/.test(e.text)),
    `gate saw: ${kinds || "nothing"}; collected: ${mine.map((p) => p.kind).join(",") || "nothing"}`);
  const rec = { page: "(self-test)", key: "#st-x", events: [{ kind: "pageerror", text: "boom" }, { kind: "console", text: "warn" }], http: [{ status: 502, method: "POST", url: "/x" }, { status: 404, method: "GET", url: "/y" }] };
  const gc = gateErrors({ problems: [], clicks: [rec], crashes: ["Error: worker threw"] }, []);
  const ga = gateErrors({ problems: [], clicks: [rec], crashes: [] }, [{ kind: "http5xx", text: /^502 POST \/x$/, reason: "self-test" }]);
  step("self-test (error gate): a click's page error, 5xx and a Worker exception fail it; a reasoned allow-list entry excuses; a reasonless one is flagged",
    gc.errors.map((e) => e.kind).sort().join(",") === "crash,http5xx,pageerror" && ga.errors.length === 1 && ga.allowed.length === 1
      && missingReason([{ kind: "http5xx", text: /x/ }, { kind: "csp", text: /x/, reason: "two\nlines" }]).length === 2,
    `click: ${gc.errors.map((e) => e.kind).join(",")}; with allow-list: ${ga.errors.length} error, ${ga.allowed.length} excused`);
  await page.goto("about:blank").catch(() => {});
}
try { await selfTest(); } catch (e) { step("self-test of act() ran", false, String(e.message).split("\n")[0]); }
if (process.env.CLICK_ALL_SELF_TEST_ONLY) { await browser.close(); admin.close(); console.log(`\n${results.length - failed}/${results.length} passed`); process.exit(failed ? 1 : 0); }

try {
  // ---- login (as admin-page.mjs does) ----
  where = "/admin/all (login box)";
  await page.goto(base + "/admin/all");
  await page.waitForSelector("#pc", { timeout: 10000 });
  await inventoryOf(where);
  await page.fill("#pc", admin.passcode);
  await page.fill("#pw", admin.password);
  loggedIn = true;
  await page.click("#go");
  const rows = await until(async () => (await page.locator("#rows tr[data-id]").count()) > 0, 10000);
  const n = await page.locator("#rows tr[data-id]").count().catch(() => 0);
  step("login shows the connections list", rows && n === 3, `${n} rows`);
  if (!rows) throw new Error("login failed - no inventory");

  if (!process.env.CLICK_ALL_NO_CLICK && (CLICK_PAGES.includes('/admin/connections') || CLICK_PAGES.includes('/admin/all'))) {
    const [id, other] = admin.ids;
    const row = key => page.locator(`#rows tr[data-id="${key}"]`);
    const label = page.locator('#cpb [data-k="label"]');
    const limit = page.locator('#cpb [data-k="calls_per_minute"]');
    const save = page.locator('#cpb [data-a="save"]');
    const write = base + '/admin/api/connection', state = base + '/admin/api/state';
    const profile = () => page.evaluate(async key => {
      const response = await fetch('/admin/api/state');
      if (!response.ok) throw new Error('state read failed');
      return (await response.json()).rows.find(r => r.id === key).profile;
    }, id);
    const outcome = pattern => until(async () => {
      const result = row(id).locator('[data-save-outcome]');
      return await result.isVisible() && pattern.test(await result.innerText());
    });
    const saved = /^(?![\s\S]*\b(?:not saved|still unknown)\b)[\s\S]*\bsaved\b/i;
    const start = async () => {
      await openLogged('/admin/connections');
      cur = { events: [], http: [], dialogs: [], sent: [] };
      await row(id).click();
    };
    const reopen = async (key, savedAlready = false) => {
      await settle();
      await page.reload();
      if (savedAlready) await row(key).click();
      else await page.locator(`#cpb[data-id="${key}"] [data-restored-draft]`).waitFor({timeout:5000});
    };
    const banner = page.locator('#cpb [data-restored-draft]');
    const finish = async (name, expected) => {
      await settle();
      await takeCsp();
      if(await page.locator('#cp').isVisible()){
        const mode=dialogMode;dialogMode='accept';
        try {await page.locator('#cpb [data-a="close"]').click();} finally {dialogMode=mode;}
        step(name+': editor closes and clears the draft',!await page.locator('#cp').isVisible() && await page.evaluate(()=>{
          try {return !history.state?.connectionDraft && !Object.keys(sessionStorage).some(k=>k.startsWith('admin:connection-draft:'));}
          catch {return !history.state?.connectionDraft;}
        }));
      }
      const unexpected = cur.events.filter(e => !expected(e));
      step(name + ': no unexpected browser errors', !unexpected.length && cur.http.every(h => h.status === 409 && h.url === '/admin/api/connection'), unexpected.map(e => e.text).join('; '));
      cur = null;
    };
    const original = admin.m.get('profiles');
    try {
      for (const choice of ['mine', 'theirs']) {
        await start();
        const before = await profile(), draft = 'local ' + choice;
        await label.fill(draft);
        await limit.fill('12');
        const data = admin.stored();
        data.connections ||= {};
        data.connections[id] = { ...before, label: 'other tab', calls_per_minute: 45 };
        admin.m.set('profiles', JSON.stringify(data));
        // Refresh as on re-login: the list sees the new row but the draft must keep its opening base.
        await page.evaluate(() => window.load());
        // Both explicit saves still exercise the real 409 response. A reload
        // after that must show the conflict again without a second POST.
        const [response] = await Promise.all([page.waitForResponse(write, { timeout: 5000 }), save.click()]);
        const stale = await response.json(), sent = response.request().postDataJSON();
        const conflict = page.locator('[data-conflict-field="calls_per_minute"]');
        await conflict.waitFor({ timeout: 5000 });
        step('W2-01 ' + choice + ': refreshed draft submits original base and gets current values',
          sent.base.label === before.label && sent.base.calls_per_minute === before.calls_per_minute &&
          response.status() === 409 && stale.code === 'stale' && !!stale.error && stale.current.calls_per_minute === 45 &&
          stale.current.label === 'other tab' && await page.locator('[data-conflict-field]').count() === 2 &&
          (await conflict.innerText()).includes('12') && (await conflict.innerText()).includes('45'));
        if(choice==='theirs'){
          await reopen(id);
          await conflict.waitFor({timeout:5000});
          step('reload immediately opens older-version review without posting',await banner.isVisible() &&
            /restored draft.*your draft was made against an older version/i.test(await banner.innerText()) &&
            await label.inputValue()===draft && await limit.inputValue()==='12' &&
            cur.sent.filter(s=>s==='POST /admin/api/connection').length===1);
        }
        await page.locator('[data-conflict-field="label"] [data-choice="mine"]').click();
        await conflict.locator(`[data-choice="${choice}"]`).click();
        const selected = choice === 'mine' ? 12 : 45;
        step('W2-01 ' + choice + ': choices only update the draft', await label.inputValue() === draft &&
          await limit.inputValue() === String(selected) && (await profile()).label === 'other tab' && cur.sent.filter(s => s === 'POST /admin/api/connection').length === 1);
        const [retry] = await Promise.all([page.waitForResponse(write, { timeout: 5000 }), save.click()]);
        step('W2-01 ' + choice + ': explicit Save rebases and persists both choices', retry.ok() &&
          retry.request().postDataJSON().base.calls_per_minute === 45 && await outcome(saved) &&
          (await profile()).label === draft && (await profile()).calls_per_minute === selected);
        await reopen(id, true);
        step('successful Save clears the matching draft', !await banner.isVisible() && await label.inputValue() === draft);
        await finish('W2-01', e => e.kind === 'console' && /status of 409/.test(e.text));
        if (original === undefined) admin.m.delete('profiles'); else admin.m.set('profiles', original);
      }

      await start();
      const previousLabel = (await profile()).label;
      let sentBuild;
      await page.route(write, async route => {
        const body = route.request().postDataJSON();
        sentBuild = body.page_build;
        await route.continue({postData: JSON.stringify({...body,page_build:'older-worker-version'})});
      });
      try {
        await label.fill('keep this outdated draft');
        const [refusal] = await Promise.all([page.waitForResponse(write,{timeout:5000}),save.click()]);
        step('outdated editor keeps the draft and refuses to write', !!sentBuild && refusal.status()===409 &&
          (await refusal.json()).error==='page outdated - reload' && await outcome(/page outdated - reload/) &&
          await label.inputValue()==='keep this outdated draft' && (await profile()).label===previousLabel);
      } finally { await page.unroute(write); }
      await finish('outdated editor', e=>e.kind==='console' && /status of 409/.test(e.text));

      for (const target of [id, other]) {
        await start();
        const submitted = 'slow ' + target;
        let release, waiting = false;
        const gate = new Promise(resolve => { release = resolve; });
        await page.route(write, async route => {
          const response = await route.fetch();
          waiting = true;
          await gate;
          await route.fulfill({ response });
        });
        try {
          await label.fill(submitted);
          await save.click();
          if (!await until(async () => waiting)) throw new Error('slow Save never reached the fixture');
          if (target !== id) await row(other).locator('code').click();
          await label.fill('newer draft');
          release();
          const shown = await outcome(saved);
          await settle();
          step('W2-08 delayed response preserves draft on ' + (target === id ? 'same' : 'different') + ' connection',
            shown && (await profile()).label === submitted && await page.getAttribute('#cpb', 'data-id') === target &&
            await label.inputValue() === 'newer draft' && (target === id || !/\bsaved\b/i.test((await page.locator('#cpb .m').allTextContents()).join(' '))) &&
            !/\bsaved\b/i.test((await row(other).locator('[data-save-outcome]').allTextContents()).join(' ')));
        } finally { release(); await page.unroute(write); }
        await reopen(target);
        step('delayed Save cannot erase newer tab edits', await banner.isVisible() && await label.inputValue() === 'newer draft');
        await finish('W2-08', () => false);
      }

      for (const [mode, pattern] of [['committed', saved], ['unchanged', /\bnot saved\b/i], ['unreadable', /\bstill unknown\b/i]]) {
        await start();
        const draft = 'lost ' + mode, before = await profile();
        let posts = 0, reads = 0;
        await page.route(write, async route => {
          posts++;
          if (mode === 'committed') await route.fetch();
          await route.abort('failed');
        });
        await page.route(state, async route => {
          if (posts && route.request().method() === 'GET') reads++;
          if (mode === 'unreadable') return route.abort('failed');
          return route.fallback();
        });
        try {
          await label.fill(draft);
          await save.click();
          const shown = await outcome(pattern);
          await settle();
          step('W2-09 lost reply: ' + mode, shown && posts === 1 && reads > 0 && await label.inputValue() === draft &&
            (mode !== 'unreadable' || !/\bnot saved\b/i.test(await row(id).locator('[data-save-outcome]').innerText())));
        } finally { await page.unroute(write); await page.unroute(state); }
        step('W2-09 fixture state: ' + mode, (await profile()).label === (mode === 'committed' ? draft : before.label));
        await finish('W2-09', e => (e.kind === 'console' || e.kind === 'requestfailed') && /ERR_FAILED/.test(e.text));
      }

      const expiry = '2099-05-04T12:34:56.789Z', data = admin.stored();
      data.connections[id] = { ...await profile(), expires_at: expiry };
      admin.m.set('profiles', JSON.stringify(data));
      await start();
      await label.fill('label only');
      await reopen(id);
      step('label draft restored with expiry', await banner.isVisible() && await label.inputValue() === 'label only');
      const [response] = await Promise.all([page.waitForResponse(write, { timeout: 5000 }), save.click()]);
      const sent = response.request().postDataJSON();
      const stored = await profile();
      step('W2-15 label-only save preserves untouched expiry down to milliseconds', response.ok() &&
        sent.base.expires_at === expiry && sent.profile.expires_at === expiry &&
        stored.label === 'label only' && stored.expires_at === expiry && await outcome(saved));
      await finish('W2-15', () => false);

      await start();
      await page.evaluate(() => Object.defineProperty(window, 'sessionStorage', {
        configurable:true, get(){throw new DOMException('Unavailable','SecurityError');}
      }) && true);
      await label.fill('storage blocked');
      step('storage refusal warns without blocking edits', await page.locator('#cpb [data-storage-warning]').isVisible());
      await save.click();
      step('storage refusal still permits Save', await outcome(saved) && (await profile()).label === 'storage blocked');
      await finish('blocked draft storage', () => false);
    } finally {
      cur = null;
      if (original === undefined) admin.m.delete('profiles'); else admin.m.set('profiles', original);
    }
  }

  if (!process.env.CLICK_ALL_NO_CLICK && (CLICK_PAGES.includes('/admin/commands') || CLICK_PAGES.includes('/admin/all'))) {
    const endpoint='**/admin/api/fullapp', savedMode=dialogMode, calls=[];
    await page.route(endpoint,route=>{
      const body=route.request().method()==='POST'?route.request().postDataJSON():null;
      if(['run','graphql'].includes(body?.action)){
        calls.push(body);
        return route.fulfill({json:{text:'{"status":200}'}});
      }
      return route.fulfill({json:commandsFixture(body)});
    });
    try {
      await openLogged('/admin/commands');
      cur={events:[],http:[],dialogs:[],sent:[]};
      await page.fill('#fawords','/issues');
      await page.click('#fafind');
      await page.click('[data-fu="list-issues"]');
      await page.fill('[data-pp="owner"]','example');
      await page.locator('#fagq').evaluate(node=>node.closest('details').open=true);
      await page.fill('#fagq','query { viewer { login } }');
      for(const [action,preview,run,msg] of [['run','#fadry','#fago','#farmsg'],['graphql','#fagdry','#fagrun','#fagmsg']]){
        calls.length=0;
        await page.click(preview);
        step(action+' preview does not authorize execution',await until(async()=> (await page.innerText(msg)).includes('preview ready')) &&
          calls.length===1 && calls[0].dry_run===true && !Object.hasOwn(calls[0],'confirm'));
        cur.dialogs=[];dialogMode='dismiss';
        await page.click(run);
        step(action+' cancel sends nothing and reports cancellation',cur.dialogs.length===1 && calls.length===1 &&
          (await page.innerText(msg))==='Not run - cancelled');
        dialogMode='accept';
        await page.click(run);
        step(action+' accepted execution carries confirm:true',await until(async()=> (await page.innerText(msg))==='done') &&
          cur.dialogs.length===2 && calls.length===2 && calls[1].action===action && calls[1].dry_run===false && calls[1].confirm===true);
      }
      step('App confirmation has no page errors',!cur.events.length&&!cur.http.length);
    } finally {await page.unroute(endpoint);dialogMode=savedMode;cur=null;}
  }
  if (!process.env.CLICK_ALL_NO_CLICK && (CLICK_PAGES.includes('/admin') || CLICK_PAGES.includes('/admin/all'))) {
    const events = base + '/admin/api/events*';
    const cfg = { on: true, repo: 'me/archive', branch: 'main', identity: 'main', rev: 7 };
    const recent = { key: '2026-W51', path: 'events/2026/W51.jsonl' };
    const older = { key: '2021-W10', path: 'events/2021/W10.jsonl' };
    const previousMode = dialogMode;
    let outbox = null, opens = 0, release;
    const gate = new Promise(resolve => { release = resolve; });
    const cursors = [];
    await page.route(events, async route => {
      const req = route.request(), params = new URL(req.url()).searchParams;
      if (req.method() !== 'GET') return route.fulfill({ status: 405 });
      if (params.has('path')) {
        if (params.get('path') !== recent.path) return route.fulfill({ status: 404 });
        const first = ++opens === 1;
        if (first) await gate;
        return route.fulfill({ json: { ...recent, rev: cfg.rev, total: 1, more: false, next: null,
          events: [{ at: '2026-12-15T12:00:00Z', text: first ? 'obsolete reply' : 'current reply' }] } });
      }
      const card = { cfg, outbox, receipts: { kept: 1, dropped: 0 } };
      if (params.has('years_before')) {
        cursors.push(params.get('years_before'));
        return route.fulfill({ json: { ...card, weeks: [recent, older, older] } });
      }
      return route.fulfill({ json: { ...card, weeks: [recent], weeks_more: '2022' } });
    });
    try {
      dialogMode = 'dismiss';
      for (outbox of [null, { count: 1, unqueued: 0, dropped: 0, busy: false }]) {
        await openLogged('/admin');
        cur = { events: [], http: [], dialogs: [], sent: [] };
        await page.locator('#evflush:enabled').click({ timeout: 5000 });
        const status = await page.locator('#evstat').innerText();
        const dialog = cur.dialogs[0];
        step('W2-13 status and Write now agree: ' + (outbox ? 'one waiting' : 'unknown'),
          cur.dialogs.length === 1 && dialog.type === 'confirm' && !cur.sent.includes('POST /admin/api/events') &&
          (outbox ? /\b1 event is waiting/i.test(status) && /^Waiting: 1 event$/im.test(dialog.message) :
            /not known|unknown/i.test(status) && !/nothing is waiting|\d+ events? (is|are) waiting/i.test(status) &&
            /^Waiting: (not known|unknown)$/im.test(dialog.message)));
        step('W2-13 no unexpected browser errors', !cur.events.length && !cur.http.length);
      }

      const weeks = page.locator('#evweeks button[data-evw]'), years = page.locator('#evyears');
      step('W2-12 Older years offered after first page', await weeks.count() === 1 &&
        await weeks.first().getAttribute('data-evw') === recent.path && /older years/i.test(await years.innerText()));
      await years.click({ timeout: 5000 });
      await page.locator(`[data-evw="${older.path}"]`).first().waitFor({ timeout: 5000 });
      const paths = await weeks.evaluateAll(buttons => buttons.map(b => b.dataset.evw));
      step('W2-12 follows years_before and appends unique paths once', cursors.length === 1 && cursors[0] === '2022' &&
        paths.length === 2 && paths[0] === recent.path && paths[1] === older.path && await years.isHidden());

      const week = page.locator(`[data-evw="${recent.path}"]`);
      await week.click();
      if (!await until(async () => opens === 1)) throw new Error('first week request never arrived');
      await week.click();
      await page.locator('#evvl li').filter({ hasText: 'current reply' }).waitFor({ timeout: 5000 });
      const late = page.waitForResponse(r => new URL(r.url()).searchParams.get('path') === recent.path, { timeout: 5000 });
      release();
      await (await late).finished();
      const idle = await settle();
      const rows = await page.locator('#evvl li').allTextContents();
      step('W2-14 reopening the same week ignores the slow first reply and its count', idle && opens === 2 &&
        rows.length === 1 && rows[0].includes('current reply') && /^1 of 1\b/.test(await page.locator('#evvmsg').innerText()));
      await takeCsp();
      step('W2-12/14 no unexpected browser errors', !cur.events.length && !cur.http.length);
    } finally {
      release();
      await page.unroute(events);
      dialogMode = previousMode;
      cur = null;
    }
  }
  if (!process.env.CLICK_ALL_NO_CLICK && (CLICK_PAGES.includes('/admin/server') || CLICK_PAGES.includes('/admin/all'))) {
    const viewport=page.viewportSize();
    const rotate='[data-rotate="pc_inbox"]';
    for(const width of [390,768,1400])for(const colorScheme of ['light','dark']) {
      admin.storageFixture(true);
      await page.setViewportSize({width,height:900});await page.emulateMedia({colorScheme});
      await openLogged('/admin/server');await page.waitForSelector(rotate+':enabled');
      await page.waitForSelector('#lwFlush:enabled');
      const logs=page.locator('#logWrites');
      step('Log writes live counters',await logs.locator('input').count()===9 && (await logs.innerText()).includes('Journal backlog: 3'));
      await logs.locator('#lw-LOG_FLUSH_SECONDS').fill('9');
      await logs.getByText(/frequent writes/).waitFor();
      await logs.locator('#lw-LOG_FLUSH_SECONDS').fill('601');
      await logs.getByText(/over ten minutes/).waitFor();
      await logs.locator('#lw-LOG_FLUSH_SECONDS').fill('60');
      await logs.locator('#lw-LOG_BATCH_FILES').fill('32');
      await logs.locator('#lwSave').click();
      await logs.getByText('Saved. Applies on the next runner pull.').waitFor();
      await logs.locator('#lwRefresh').click();
      await logs.locator('#lwFlush').click();
      await logs.getByText('Flush complete.').waitFor();
      step('Log writes save and audited flush',JSON.parse(admin.m.get('log_writes_v1')).LOG_BATCH_FILES===32 &&
        admin.m.get('admin').includes('owner requested Flush now') && (await logs.innerText()).includes('Journal backlog: 0'));
      const panel=page.locator('#rpstorage');
      const label='Repos '+width+' '+colorScheme;
      step(label+' five roles, size, history and rollover',await panel.locator('button').count()===5 &&
        (await panel.innerText()).includes('801 MB · warn · Previous: me/other · Last rollover: 2023') &&
        await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      for(const role of ['audit','logs','housekeeping','fetch_url','pc_inbox']) {
        const button=page.locator(`[data-rotate="${role}"]`);
        const repo=role==='pc_inbox'?'me/site':'me/'+role;
        const before=admin.rotations.length;
        cur={events:[],http:[],dialogs:[],sent:[]};
        dialogMode='dismiss';await button.click();
        step(label+' '+role+' cancel',cur.dialogs.length===1 && cur.dialogs[0].message.includes(repo) &&
          !cur.sent.length && admin.rotations.length===before);
        dialogMode='accept';await button.click();
        // rpLoad replaces the disabled button after each POST. Wait for that refresh, not a previous success message.
        await page.waitForSelector(`[data-rotate="${role}"]:enabled`);
        const call=admin.rotations[before];
        step(label+' '+role+' confirmed rotation',cur.dialogs.length===2 && cur.sent.join()==='POST /admin/api/repos' &&
          admin.rotations.length===before+1 && call?.role===role && call.repo===repo &&
          (await page.innerText('#rpmsg')).includes('Rotation completed. Runner handover requested.'));
      }
      await page.fill('[data-rp="PC_INBOX_REPO"]','me/other');
      await page.click('[data-rpsave="PC_INBOX_REPO"]');
      step(label+' switch back',await until(async()=>admin.vars.get('PC_INBOX_REPO')==='me/other' &&
        admin.vars.get('PC_INBOX_REPO_OLD')==='me/site'));
      await page.waitForSelector('#rphand');
      cur=null;
    }
    for(const [scenario,error] of [
      ['changed','Repository changed. Refresh first.'],
      ['unconfirmed','Rotation not confirmed. Refresh and check runner status and permissions.'],
      ['pc','Rotate now requires a hosted Actions runner; PC_PROVIDER=on disables runner rotation.'],
      ['pending','A storage change is pending. Refresh first.']
    ]) {
      const save=scenario==='pending';
      admin.storageFixture(true,{confirm:scenario!=='unconfirmed',pending:save?'active':false});
      await openLogged('/admin/server');
      await page.waitForSelector(rotate+(save?':disabled':':enabled'));
      if(save) {
        const panel=page.locator('#rpstorage');
        step('Repos active lease disables Resolve and hides Clear',(await panel.innerText()).includes('lease held') &&
          await panel.getByRole('button',{name:'Resolve pending change'}).isDisabled() &&
          await panel.getByRole('button',{name:/Clear plan/}).count()===0);
      }
      // Change the server behind a ready button to exercise the POST-time guards.
      if(scenario==='changed')admin.vars.set('PC_INBOX_REPO','me/other');
      if(scenario==='pc')admin.env.PC_PROVIDER='on';
      const before=admin.rotations.length,vars=JSON.stringify([...admin.vars]);
      cur={events:[],http:[],dialogs:[]};
      if(save)await page.fill('[data-rp="PC_INBOX_REPO"]','me/other');
      await page.click(save?'[data-rpsave="PC_INBOX_REPO"]':rotate);
      const visible=await until(async()=>await page.isVisible('#rpmsg') && (await page.innerText('#rpmsg'))===error);
      await Promise.all(cur.bodies||[]);
      const denied=cur.http.filter(r=>r.method==='POST' && r.url==='/admin/api/repos');
      const attempts=admin.rotations.slice(before);
      step('Repos refusal: '+scenario,visible && denied.length===1 && denied[0].status===409 && denied[0].said===error &&
        JSON.stringify([...admin.vars])===vars && (scenario==='unconfirmed'?
          attempts.length===1 && attempts[0].role==='pc_inbox' && attempts[0].repo==='me/site':!attempts.length));
      if(scenario==='pc') {
        step('Repos PC provider disables every rotation with a reason',await until(async()=>
          await page.locator('#rpstorage [data-rotate]:disabled').count()===5 && (await page.innerText('#rpstorage')).includes(error)));
        delete admin.env.PC_PROVIDER;
      }
      cur=null;
    }
    for(const action of ['resolve','clear']) {
      admin.storageFixture(true,{pending:true});
      await openLogged('/admin/server');
      const panel=page.locator('#rpstorage'),clear=action==='clear';
      const button=panel.getByRole('button',{name:clear?'Clear plan (keep current pointers)':'Resolve pending change'});
      await button.waitFor();
      const vars=JSON.stringify([...admin.vars]);
      step('Repos pending '+action,(await panel.innerText()).includes('Pending pc_inbox: me/site → me/next') && await button.isEnabled());
      cur={events:[],http:[],dialogs:[],sent:[],prompt:'CLEAR me/next'};
      dialogMode=clear?'accept':'dismiss';
      await button.click();
      step(clear?'Repos wrong Clear source refused':'Repos Resolve dismissed',
        cur.dialogs.map(d=>d.type).join()===(clear?'confirm,prompt':'confirm') &&
        (!clear || cur.dialogs[1].message.includes('CLEAR me/site')) && !cur.sent.length && await button.isEnabled());
      cur.dialogs=[];cur.prompt='CLEAR me/site';dialogMode='accept';
      await button.click();
      const outcome=clear?'cleared; kept live pointers':'already rolled back';
      step('Repos confirmed '+action,await until(async()=>await page.innerText('#rpmsg')===outcome &&
        !(await panel.innerText()).includes('Pending pc_inbox:')) &&
        cur.dialogs.map(d=>d.type).join()===(clear?'confirm,prompt':'confirm') &&
        cur.sent.join()==='POST /admin/api/repos' && !admin.env.WAKE_LOCK.state.plan && JSON.stringify([...admin.vars])===vars);
      cur=null;
    }
    admin.storageFixture(false);
    if(viewport)await page.setViewportSize(viewport);
    await page.emulateMedia({colorScheme:null});await openLogged('/admin/all');
  }

  if (!process.env.CLICK_ALL_NO_CLICK && CLICK_PAGES.includes('/admin/maintenance')) {
    admin.enableInbox();
    await openLogged('/admin/maintenance');
    await page.waitForSelector('#fbSave:enabled');
    const fb=()=>page.innerText('#fbStatus');
    const previous=page.viewportSize();
    for(const width of [390,768,1400])for(const colorScheme of ['light','dark']){
      await page.setViewportSize({width,height:844});await page.emulateMedia({colorScheme});
      step('PC fallback fits '+width+' '+colorScheme,await page.locator('#pcFallback').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    }
    if(previous)await page.setViewportSize(previous);
    await page.emulateMedia({colorScheme:null});
    step('PC fallback default OFF',!(await page.isChecked('#fbOn')) && (await fb()).includes('unavailable'));
    cur={events:[],http:[],dialogs:[]};dialogMode='dismiss';
    await page.check('#fbOn');await page.click('#fbSave');
    step('PC fallback warning cancelled',cur.dialogs.length===1 && await page.isChecked('#fbOn'));
    dialogMode='accept';await page.click('#fbSave');
    step('PC fallback refuses early enable',!(await page.isChecked('#fbOn')) && (await fb()).includes('Refused'));
    await page.click('#fbSave');
    step('PC fallback saves OFF',await until(async()=> (await fb()).includes('Saved. OFF')));
    await page.check('#fbOn');await page.click('#fbReload');
    step('PC fallback reloads OFF',await until(async()=> !(await page.isChecked('#fbOn')) && (await fb()).includes('by admin')));
    admin.m.set('pc_actions_fallback','bad');
    await page.click('#fbReload');
    step('PC fallback unreadable',await until(async()=> (await fb()).includes('Cannot read') && await page.isDisabled('#fbSave')));
    admin.m.delete('pc_actions_fallback');await page.click('#fbReload');
    await page.waitForSelector('#fbSave:enabled');cur=null;
    await page.waitForSelector('#ibAbandon:enabled');
    const viewport=page.viewportSize();
    for(const [width,height,colorScheme] of [[390,844,'dark'],[1400,900,'light']]) {
      await page.setViewportSize({width,height});await page.emulateMedia({colorScheme});
      step('PC inbox: '+colorScheme+' fits '+width,await page.locator('#pcInbox').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    }
    if(viewport)await page.setViewportSize(viewport);
    await page.emulateMedia({colorScheme:null});
    const message=()=>page.locator('#ibMessage').innerText();
    step('PC inbox: pending seal blocks edits',await page.isDisabled('#ibSave') && (await page.innerText('#ibWarning')).includes('BLOCKED'));
    await page.click('#ibRefresh');
    await page.waitForSelector('#ibNow:enabled');
    await page.click('#ibNow');
    step('PC inbox: archive now',await until(async()=> (await message()).includes('Archive requested')));
    cur={events:[],http:[],dialogs:[]};dialogMode='dismiss';
    await page.click('#ibAbandon');
    step('PC inbox: cancellation retains the seal',!admin.inboxCalls.includes('abandon'));
    dialogMode='accept';await page.click('#ibAbandon');
    await page.waitForSelector('#ibSave:enabled');
    step('PC inbox: confirmed abandon',admin.inboxCalls.includes('abandon') && (await message()).includes('Records retained'));
    await page.fill('#ibDays','9');await page.click('#ibSave');
    step('PC inbox: save and conflict warning',await until(async()=> (await message()).includes('Settings saved') && (await page.innerText('#ibWarning')).includes('override')));
    await page.reload();await page.waitForSelector('#ibReset:enabled');
    step('PC inbox: persisted settings',await page.inputValue('#ibDays')==='9');
    await page.click('#ibReset');
    step('PC inbox: restore deployment settings',await until(async()=> (await message()).includes('Deployment settings restored') && await page.inputValue('#ibDays')==='7'));
    cur=null;admin.disableInbox();
    await openLogged('/admin/all');
  }

  if (!process.env.CLICK_ALL_NO_CLICK && CLICK_PAGES.includes('/admin')) {
    const original = admin.m.get('profiles');
    const result = () => page.locator('#policyResult').innerText();
    await page.click('#policyCheck');
    step('Policy store: unseeded comparison',await until(async()=> (await result()).includes('identical: no')));
    cur={events:[],http:[],dialogs:[]};dialogMode='accept';
    await page.click('#policySeed');
    step('Policy store: re-seed and verify',await until(async()=> (await result()).includes('Copy refreshed. All connections identical: yes')));
    await page.click('#policyCheck');
    step('Policy store: compare after seed',await until(async()=> (await result()).startsWith('All connections identical: yes')));
    step('Policy store: no KV row changes',typeof original === 'string' && admin.m.get('profiles') === original);
    step('Policy store: read-only follow diagnostics', (await result()).includes('Follow: off. followed: 0, gap: 0, would_conflict: 0, seed_equal: not checked.'));
    step('Policy store: comparison before re-seed',cur.dialogs.length===1 && cur.dialogs[0].message.includes('identical: no'));
    cur=null;
    admin.env.POLICY_FOLLOW='on';
    await openLogged('/admin');
    step('Policy store: flip initially disabled',await page.isDisabled('#policyFlip'));
    await page.click('#policyCheck');
    await page.waitForSelector('#policyFlip:enabled');
    cur={events:[],http:[],dialogs:[]};dialogMode='accept';
    await page.click('#policySeed');
    step('Policy store: guarded re-seed',await until(async()=> (await result()).includes('Copy already current.')));
    admin.abandonMarker();await page.click('#policyCheck');
    await page.waitForSelector('#policyClear:enabled');
    step('Policy store: one outstanding marker blocks flip',await page.isDisabled('#policyFlip') && (await result()).includes('Outstanding write markers: 1.'));
    step('Policy store: oldest outstanding marker age', (await result()).includes('Oldest marker age: 42 s.'));
    await page.click('#policyClear');
    step('Policy store: clear confirmed marker',await until(async()=> (await result()).includes('Cleared 1 stuck markers.') && await page.isEnabled('#policyFlip')));
    await page.click('#policyFlip');
    step('Policy store: owner flips after comparison',await until(async()=>admin.policyMode()==='book' && (await result()).includes('Mode: book')));
    admin.pendingPolicy();await page.click('#policyCheck');
    await page.waitForSelector('#policyRetry:enabled');
    step('Policy store: pending blocks rollback',await page.isDisabled('#policyBack') && (await result()).includes('saved, not yet in force'));
    await page.click('#policyRetry');await page.waitForSelector('#policyBack:enabled');
    admin.blockPolicy();await page.click('#policyCheck');
    await page.waitForSelector('#policyReconcile:enabled');
    step('Policy store: blocked beats pending', (await result()).includes('BLOCKED') && await page.isDisabled('#policyRetry') && await page.isDisabled('#policySeed'));
    dialogMode='dismiss';await page.click('#policyReconcile');await page.waitForSelector('#policyCheck:enabled');
    step('Policy store: cancelled review preserves both copies', admin.m.get('profiles')===original+' ' && cur.dialogs.at(-1).message.includes('RISKY CHANGE'));
    dialogMode='accept';await page.click('#policyCheck');await page.waitForSelector('#policyReconcile:enabled');
    await page.click('#policyReconcile');await page.waitForSelector('#policyBack:enabled');
    step('Policy store: confirmed review publishes the pending version', (await result()).includes('Both versions archived') && admin.m.get('profiles')===original);
    await page.click('#policyReviews');
    await page.waitForSelector('#policyDownload:enabled');
    step('Policy store: archive lists only metadata',await page.locator('#policyVersion option').count()===2 && !(await page.content()).includes(original));
    for (const [index,side] of ['live','pending'].entries()) {
      await page.selectOption('#policyVersion',{index});
      const [file]=await Promise.all([page.waitForEvent('download',{timeout:10000}),page.click('#policyDownload')]);
      const chunks=[];
      for await (const chunk of await file.createReadStream()) chunks.push(chunk);
      step('Policy store: exact archived '+side+' bytes',file.suggestedFilename().includes('-'+side+'-') &&
        Buffer.concat(chunks).equals(Buffer.from(side==='live'?original+' ':original)) && admin.m.get('profiles')===original);
      await file.delete();
    }
    await page.click('#policyBack');
    step('Policy store: retry and flip back',await until(async()=>admin.policyMode()==='kv' && (await result()).includes('Mode: kv')));
    step('Policy store: confirmations and unchanged profile bytes',cur.dialogs.length===7 && cur.dialogs.some(x=>x.message.includes('stuck write markers')) && !cur.http.length && admin.m.get('profiles')===original);
    cur=null;delete admin.env.POLICY_FOLLOW;
  }

  // ---- every admin page ----
  for (const p of PAGES) {
    where = p;
    if(p==='/admin/apps')await page.route('**/admin/api/rates',r=>r.fulfill({json:{rate:{lines:[
      'Reserve App · installation 9 · 123 left','Full App · 6220612 · contents: write','Connect App · 6158491 · pending'
    ]}}}),{times:1});
    const r = await page.goto(base + p);
    if(p==='/admin/apps')step('Apps: reserve, full and Connect inventory',await until(async()=>{
      const text=await page.locator('#appRates').textContent();
      return text.includes('123 left')&&text.includes('6220612')&&text.includes('contents: write')&&text.includes('6158491')&&text.includes('pending');
    },8000));
    const open = await until(async () => await page.locator("#app").isVisible() && !(await page.locator("#login").isVisible()), 10000);
    const list = open ? await inventoryOf(p) : [];
    step(`${p} opens with the same login and has controls`, !!r && r.status() === 200 && open && list.length > 0, `HTTP ${r ? r.status() : "?"}, ${list.length} controls`);
  }
  if (!process.env.CLICK_ALL_NO_CLICK) for (const p of CLICK_PAGES) await clickPass(p);
  if (!NO_VIEWS) await viewPass();
} catch (e) {
  cur = null;
  step("visits finished", false, String(e.message).split("\n")[0]);
} finally {
  await takeCsp();
  await browser.close();
  admin.close();
}

// ---- report ----
const crashes = servers.flatMap((s) => s.crashes);
const clickTotals = buildFindings();
const logged = inventory.filter((c) => !/login box/.test(c.page));
const count = (f) => logged.filter(f).length;
const totals = { controls: logged.length, visible: count((c) => c.visible), hidden: count((c) => !c.visible), disabled: count((c) => c.disabled),
  buttons: count((c) => c.tag === "button"), links: count((c) => c.tag === "a"), inputs: count((c) => c.tag === "input"), selects: count((c) => c.tag === "select"),
  textareas: count((c) => c.tag === "textarea"), switches: count((c) => c.role === "switch"), summaries: count((c) => c.tag === "summary"),
  dialogs: count((c) => c.tag === "dialog"), dialog_controls: count((c) => c.in_dialog), without_id: count((c) => !c.id),
  distinct: new Set(logged.map((c) => c.key)).size }; // the same control shows on several pages; "distinct" counts it once
const rawJson = JSON.stringify({ made_at: new Date().toISOString(), piece: "3e", worker_module: process.env.WORKER_MODULE || "source", selector: SELECTOR,
  pages, totals, problems, offsite_requests: offsite, server_crashes: crashes, stubbed_outbound: servers.flatMap((s) => s.outbound), server_restarts: restarts,
  blocked_requests: blocked, screenshots_withheld: withheld, click_totals: clickTotals, noise_keys: [...noiseKeys].map((k) => redact(k).slice(0, 80)), findings, views, clicks, controls: inventory }, null, 1);
const leaked = Object.entries(CANARY).filter(([, v]) => rawJson.includes(v)).map(([k]) => k); // detected (the step fails) ...
const json = redact(rawJson); // ... and never written
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT_FILE, json);

console.log("\nCONTROL INVENTORY (after login, all pages): " + Object.entries(totals).map(([k, v]) => `${k}=${v}`).join(" "));
console.log("written: " + OUT_FILE + ` (${json.length} bytes)`);
const kinds = {}; for (const p of problems) kinds[p.kind] = (kinds[p.kind] || 0) + 1;
console.log(`\nPROBLEMS during the visits: ${problems.length}` + (problems.length ? " (" + Object.entries(kinds).map(([k, v]) => `${k}=${v}`).join(" ") + ")" : ""));
for (const p of problems) console.log(`  [${p.kind}] ${p.page}: ${p.text}`);
console.log(`server crashes: ${crashes.length}`); for (const c of crashes) console.log("  " + redact(c));
const { by_page: byPage, ...allPages } = clickTotals;
console.log("\nCLICK PASS (all pages): " + Object.entries(allPages).map(([k, v]) => `${k}=${v}`).join(" "));
for (const [p, t] of Object.entries(byPage)) console.log(`  ${p}: ` + Object.entries(t).map(([k, v]) => `${k}=${v}`).join(" "));
{ const n = new Map(); for (const c of clicks) for (const k of c.state_keys || []) n.set(k, (n.get(k) || 0) + 1); // which stored keys the clicks changed (each one costs a server restart)
  console.log("stored keys changed by clicks: " + ([...n].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, v]) => `${k} x${v}`).join(", ") || "none") + `; ignored (change on a plain reload): ${[...noiseKeys].map((k) => redact(k).slice(0, 60)).join(", ") || "none"}`); }
console.log("FINDINGS (severity | page | what | control | detail | repro):");
for (const f of findings) console.log(oneLine(`  [${f.severity}] ${f.page} | ${f.what} | ${f.control} | ${f.severity === "info" ? f.detail.slice(0, 200) : f.detail}` + (f.severity === "info" ? "" : ` | ${f.repro}`)));
console.log(`requests that left localhost: ${offsite.length}`); for (const u of offsite.slice(0, 20)) console.log("  " + u);
step("inventory is not empty", logged.length > 0, `${logged.length} controls`);
step("inventory file holds no canary secret", leaked.length === 0, leaked.join(", "));
step("the browser only talked to the local server (everything else is blocked)", offsite.length === 0 && blocked.length === 0, `${blocked.length} blocked: ` + [...blocked, ...offsite].slice(0, 3).join(" "));
if (!process.env.CLICK_ALL_NO_CLICK) step("click pass ran", clicks.length > 0, CLICK_PAGES.map((p) => `${p}: ${byPage[p].clicks} clicks`).join(", ") + `; ${findings.length} findings`);
// 3d: coverage must be complete: a control that failed, a control left when the time budget ended, a page with no succeeded use = FAIL.
const skippedList = clicks.filter((c) => c.outcome === "skipped").map((c) => `${c.page} ${c.key} (${c.action})`);
const incomplete = [...clicks.filter((c) => c.outcome === "failed").map((c) => `${c.page} ${c.key} (failed: ${c.error})`), ...notReached.map((q) => `${q.page} ${q.key} (not reached: time budget)`),
  ...CLICK_PAGES.filter((p) => !byPage[p].succeeded).map((p) => `${p} (no control was used on this page)`)];
console.log(`skipped by design (${skippedList.length}): ${skippedList.join("; ") || "none"}`);
console.log(`UNTESTED required controls (${incomplete.length})${incomplete.length ? ":" : ""}`); for (const x of incomplete) console.log("  " + x);
if (!process.env.CLICK_ALL_NO_CLICK && !process.env.CLICK_ALL_ALLOW_INCOMPLETE) step("every required control was used (none failed, none left when the time budget ended)", incomplete.length === 0, `${incomplete.length} untested`);
if (withheld.length) console.log(`screenshots withheld (a made-up secret was visible): ${withheld.join(", ")}`);
if (!NO_VIEWS) { // re-review: EVERY expected page x viewport x theme view must have opened and been measured (1 of 36 was enough before)
  const measured = (v) => v.opened && !v.error && typeof v.overflow_px === "number" && typeof v.contrast_checked === "number";
  const expected = VIEWPORTS.flatMap((vp) => THEMES.flatMap((theme) => PAGES.map((p) => ({ page: p, viewport: `${vp.width}x${vp.height}`, theme }))));
  const missing = expected.filter((x) => views.filter((v) => v.page === x.page && v.viewport === x.viewport && v.theme === x.theme && measured(v)).length !== 1);
  step("viewport / theme pass: every page x viewport x theme view opened and was measured", expected.length > 0 && missing.length === 0 && views.length === expected.length,
    `${expected.length - missing.length}/${expected.length} page views (${VIEWPORTS.map((v) => v.width + "x" + v.height).join(", ")}; ${THEMES.join(", ")})` +
    (missing.length ? "; missing: " + missing.slice(0, 6).map((x) => `${x.page} ${x.viewport} ${x.theme}`).join(", ") : ""));
}
const silentOnes = findings.filter((f) => f.silent);
if (process.env.CLICK_ALL_FAIL_SILENT) step("no silent refusal (every 4xx text of the server is shown on the page)", silentOnes.length === 0,
  silentOnes.length ? `${silentOnes.length}: ` + silentOnes.slice(0, 6).map((f) => `${f.page} ${f.control}`).join("; ") : "");
const gate = gateErrors({ problems, clicks, crashes });
console.log(`\nERROR GATE (page errors, CSP violations, HTTP 5xx, Worker exceptions): ${gate.errors.length}` + (process.env.CLICK_ALL_FAIL_ERRORS ? "" : " (report only: CLICK_ALL_FAIL_ERRORS is not set)"));
for (const e of gate.errors) console.log(oneLine(`  [${e.kind}] ${e.page} | ${e.where} | ${redact(e.text).slice(0, 300)}`));
if (gate.allowed.length) { console.log(`excused by the allow-list (${gate.allowed.length}):`); for (const e of gate.allowed) console.log(oneLine(`  [${e.kind}] ${e.page} | ${e.where} | ${redact(e.text).slice(0, 200)} | why: ${e.reason}`)); }
if (process.env.CLICK_ALL_FAIL_ERRORS) step("no page error, CSP violation, HTTP 5xx or Worker exception (clicks, visits, views)", gate.errors.length === 0,
  gate.errors.length ? `${gate.errors.length}: ` + gate.errors.slice(0, 6).map((e) => `[${e.kind}] ${e.page} ${e.where}: ${redact(e.text).slice(0, 140)}`).join("; ") : "");
if (process.env.CLICK_ALL_STRICT) step("no high / medium click finding", !findings.some((f) => f.severity === "high" || f.severity === "medium"), `${clickTotals.high} high, ${clickTotals.medium} medium`);
if (process.env.CLICK_ALL_STRICT) step("no console / page / CSP / request problems, no server crash", problems.length === 0 && crashes.length === 0, `${problems.length} problems, ${crashes.length} crashes`);

const seconds = Math.round((Date.now() - RUN_T0) / 1000);
try { const n = writeReport({ worker: process.env.WORKER_MODULE ? "bundle (as deployed)" : "source", results, failed, seconds, totals, clickTotals, byPage, pages, problems, crashes, offsite, leaked });
  console.log(`report: ${join(OUT_DIR, "admin-click-all-report.md")} (${n} bytes)`); } catch (e) { step("report written", false, String(e.message).split("\n")[0]); }
console.log(`run time: ${seconds} s`);
{ // 3d: no canary in ANY file this run wrote (JSON, report, screenshots, the teed log); a tainted file is deleted (log.txt is left to the workflow step)
  const tainted = [], vals = Object.values(CANARY);
  const scan = (f) => { const st = statSync(f); if (st.isDirectory()) { for (const e of readdirSync(f)) scan(join(f, e)); return; }
    const b = readFileSync(f); if (vals.some((v) => b.includes(v))) { tainted.push(f); if (!/log\.txt$/.test(f)) rmSync(f, { force: true }); } };
  try { for (const f of process.env.OUT_DIR ? [OUT_DIR] : [OUT_FILE, join(OUT_DIR, "admin-click-all-report.md"), SHOT_DIR]) if (existsSync(f)) scan(f); } catch (e) { tainted.push("scan failed: " + String(e.message).split("\n")[0]); }
  step("no canary secret in any written file", tainted.length === 0, tainted.join(", "));
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
