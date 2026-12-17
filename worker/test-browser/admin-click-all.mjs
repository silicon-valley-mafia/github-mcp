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
// Exit code: 1 if the login fails, a page does not open or the inventory is empty; CLICK_ALL_STRICT=1 also fails on any collected problem.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdmin, CANARY } from "./click-all-server.mjs";

const OUT_DIR = process.env.OUT_DIR || process.env.SHOT_DIR || tmpdir();
const OUT_FILE = join(OUT_DIR, "admin-click-all-inventory.json");
const PAGES = ["/admin", "/admin/connections", "/admin/tokens", "/admin/apps", "/admin/commands", "/admin/server", "/admin/maintenance", "/admin/usage", "/admin/all"];
const SELECTOR = "button, a, input, select, textarea, summary, dialog, [role=switch], [role=button], [role=tab], [role=checkbox], [role=menuitem], [role=link], [contenteditable=''], [contenteditable=true]";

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

const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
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
  if (cur) { if (s >= 400) { let u = r.url(); try { const x = new URL(u); u = x.pathname + x.search; } catch {} const h = { status: s, method: r.request().method(), url: u.slice(0, 200), said: "", said_visible: false }; cur.http.push(h);
      r.text().then((t) => { let m = t; try { const j = JSON.parse(t); m = j.error || j.message || t; } catch {} h.said = String(typeof m === "string" ? m : JSON.stringify(m)).replace(/\s+/g, " ").trim().slice(0, 300); }).catch(() => {}); } }
  else if (s >= 500) problem("http5xx", `${s} ${r.request().method()} ${r.url()}`);
});
const offsite = []; // the browser must only ever talk to our local server
page.on("request", (r) => { const u = r.url(); if (!u.startsWith("http://localhost:") && !/^(data|blob|about):/.test(u)) offsite.push(u.slice(0, 200)); });
page.on("dialog", (d) => {
  if (cur) { cur.dialogs.push({ type: d.type(), message: String(d.message()).slice(0, 600) });
    (dialogMode === "accept" ? d.accept(d.type() === "prompt" ? "click-all test" : undefined) : d.dismiss()).catch(() => {}); return; }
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
    const k0 = rec.id ? "#" + rec.id : `${tag}${type ? "[" + type + "]" : ""}:${rec.name || rec.text || rec.aria_label || rec.title || rec.placeholder || rec.href || ""}@${rec.section_id || rec.section}`;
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
const redact = (s) => { let t = String(s ?? ""); for (const v of Object.values(CANARY)) t = t.split(v).join("[CANARY]"); return t; };
const canariesIn = (s) => Object.entries(CANARY).filter(([, v]) => String(s).includes(v)).map(([k]) => k);
const BAD_TEXT = /\bundefined\b|\bNaN\b|\[object Object\]/;
const ENDS_SESSION = /log\s*out|sign\s*out|turn\b.*\boff\b|switch\b.*\boff\b|disable (the )?admin|admin (page )?off/i;
const BUDGET_MS = 1000 * Number(process.env.CLICK_ALL_BUDGET_S || 900); // one run, all pages
const CLICK_PAGES = (process.env.CLICK_ALL_PAGES || "").split(",").map((x) => x.trim()).filter(Boolean).length
  ? process.env.CLICK_ALL_PAGES.split(",").map((x) => x.trim()).filter(Boolean) : PAGES; // /admin/all last: it repeats every section
let deadline = 0;
const usedKeys = new Set(); // control keys already used on an earlier page
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();
const noClock = (l) => l.replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?Z?/g, "<time>").replace(/\b\d{1,2}:\d\d(:\d\d)?\b/g, "<time>"); // a status line that only shows a new time is not a message
const MAX_DEPTH = 2; // a control may need up to 2 earlier clicks to show
const clicks = [], findings = [], restarts = [], notReached = [];
const live = () => page.evaluate(collect, SELECTOR);
const usable = (c) => c.visible && !c.disabled && c.tag !== "dialog";
const visibleText = () => page.evaluate(() => (document.body ? document.body.innerText : "")).catch(() => "");
const stateFp = () => JSON.stringify([admin.m.get("profiles") || "", [...admin.vars], [...admin.evFiles].map(([k, v]) => [k, v.length])]);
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
  await settle(3000);
  return true;
};
const valueFor = (c) => {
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
const NO_FILL = new Set(["checkbox", "radio", "file", "hidden", "button", "submit", "reset", "image", "range", "color"]);
// Use one control. record=false: a replayed earlier click (only its outcome matters).
const act = async (key) => {
  const list = await live();
  const c = list.find((x) => x.key === key);
  if (!c) return { ok: false, why: "control not found after reload" };
  if (!usable(c)) return { ok: false, why: c.visible ? "control is disabled after reload" : "control is not visible after reload", c };
  const loc = page.locator(SELECTOR).nth(c.index);
  const out = { ok: true, c, action: "click", filled: [] };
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
        if (!f || !usable(f) || f.read_only || !f.empty || NO_FILL.has(f.type) || OPTIONAL_BOX.test(f.placeholder) || out.filled.length >= 12) continue;
        try { await page.locator(SELECTOR).nth(i).fill(valueFor(f), { timeout: 2000 }); out.filled.push(f.key); } catch {}
      }
    }
    await loc.click({ timeout: 3000 });
  } catch (e) { out.ok = false; out.why = "could not be used: " + String(e.message).split("\n")[0].slice(0, 200); }
  return out;
};

async function useOnce(path, item, mode, known, queue) {
  const rec = { n: clicks.length + 1, page: path, key: item.key, pass: mode, path: item.path, kind: "", section: "", text: "", action: "", filled: [], ms: 0,
    events: [], http: [], dialogs: [], sent: [], message_shown: false, new_text: [], bad_text: [], canary_visible: [], navigated: "", popup: "", busy_ms: 0,
    state_changed: false, session_ended: false, crashes: 0, revealed: 0, skipped: false, error: "" };
  clicks.push(rec);
  if (!(await openLogged(path))) { rec.error = "could not open the page logged in"; return rec; }
  for (const k of item.path) { // replay the clicks that make this control show
    cur = { events: [], http: [], dialogs: [] }; dialogMode = "accept";
    const r = await act(k); await settle(3000); cur = null;
    if (!r.ok) { rec.error = `earlier click ${k}: ${r.why}`; return rec; }
  }
  const before = await visibleText(), fp = stateFp(), url0 = page.url(), crashes0 = admin.crashes.length, srv = admin;
  const t0 = Date.now();
  cur = rec; dialogMode = mode;
  const r = await act(item.key);
  if (r.c) { rec.kind = r.c.tag + (r.c.type ? `[${r.c.type}]` : ""); rec.section = r.c.section; rec.text = redact(r.c.text || r.c.label || r.c.aria_label || r.c.title || r.c.placeholder); }
  rec.action = r.action || ""; rec.filled = r.filled || []; rec.skipped = !!r.skipped;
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
  await sleep(50); // let the 4xx bodies arrive
  const flat = after.replace(/\s+/g, " ");
  for (const h of rec.http) h.said_visible = h.said.length >= 4 && flat.includes(h.said.slice(0, 40));
  rec.canary_visible = canariesIn(after).filter((k) => !canariesIn(before).includes(k));
  const rel = (u) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
  if (rel(page.url()) !== rel(url0)) rec.navigated = redact(rel(page.url())).slice(0, 200);
  rec.session_ended = !rec.navigated && (await page.locator("#login").isVisible().catch(() => false));
  rec.crashes = srv.crashes.length - crashes0;
  rec.state_changed = stateFp() !== fp;
  if (queue && !rec.navigated && !rec.session_ended && item.path.length < MAX_DEPTH) { // controls this click made show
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
  for (const c of clicks.slice(n0)) usedKeys.add(c.key);
  cur = null; where = "(after the click pass)";
  console.log(`click pass on ${path}: ${clicks.length - n0} clicks in ${Math.round((Date.now() - t0) / 1000)} s, ${restarts.length - r0} server restarts, ${notReached.filter((q) => q.page === path).length} not reached`);
}

function buildFindings() {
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
      else add(h.status >= 500 ? "high" : h.said_visible || rec.message_shown ? "low" : "medium",
        h.status >= 500 ? "server error (5xx)" : h.said_visible ? "4xx answer, page shows what the server said" : rec.message_shown ? "4xx answer, page showed other new text" : "4xx answer, page showed NO message",
        rec, `${h.status} ${h.method} ${h.url}; server said: ${h.said || "(nothing)"}; ${said}`);
    if (rec.pass === "dismiss" && rec.dialogs.length && (rec.sent.length || rec.state_changed)) add("high", "Cancel on the dialog still sent a request or changed what is stored", rec, `${rec.sent.join(", ") || "no request seen"}; stored state changed: ${rec.state_changed}`);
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
  const order = { high: 0, medium: 1, low: 2, info: 3 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.click - b.click);
  const n = (s) => findings.filter((f) => f.severity === s).length;
  const by_page = Object.fromEntries(CLICK_PAGES.map((p) => { const cs = clicks.filter((c) => c.page === p), fs = findings.filter((f) => f.page === p), k = (s) => fs.filter((f) => f.severity === s).length;
    return [p, { clicks: cs.length, controls_used: new Set(cs.map((c) => c.key)).size, with_dialog: cs.filter((c) => c.pass === "accept" && c.dialogs.length).length, state_changing: cs.filter((c) => c.state_changed).length,
      not_reached: notReached.filter((q) => q.page === p).length, findings: fs.length, high: k("high"), medium: k("medium"), low: k("low"), info: k("info") }]; }));
  return { by_page, clicks: clicks.length, controls_used: new Set(clicks.map((c) => c.key)).size, with_dialog: clicks.filter((c) => c.pass === "accept" && c.dialogs.length).length,
    state_changing: clicks.filter((c) => c.state_changed).length, server_restarts: restarts.length, not_reached: notReached.length,
    findings: findings.length, high: n("high"), medium: n("medium"), low: n("low"), info: n("info") };
}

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

  // ---- every admin page ----
  for (const p of PAGES) {
    where = p;
    const r = await page.goto(base + p);
    const open = await until(async () => await page.locator("#app").isVisible() && !(await page.locator("#login").isVisible()), 10000);
    const list = open ? await inventoryOf(p) : [];
    step(`${p} opens with the same login and has controls`, !!r && r.status() === 200 && open && list.length > 0, `HTTP ${r ? r.status() : "?"}, ${list.length} controls`);
  }
  if (!process.env.CLICK_ALL_NO_CLICK) for (const p of CLICK_PAGES) await clickPass(p);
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
const json = JSON.stringify({ made_at: new Date().toISOString(), piece: "2c", worker_module: process.env.WORKER_MODULE || "source", selector: SELECTOR,
  pages, totals, problems, offsite_requests: offsite, server_crashes: crashes, stubbed_outbound: servers.flatMap((s) => s.outbound), server_restarts: restarts,
  click_totals: clickTotals, findings, clicks, controls: inventory }, null, 1);
const leaked = Object.entries(CANARY).filter(([, v]) => json.includes(v)).map(([k]) => k);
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
console.log("FINDINGS (severity | page | what | control | detail | repro):");
for (const f of findings) console.log(oneLine(`  [${f.severity}] ${f.page} | ${f.what} | ${f.control} | ${f.severity === "info" ? f.detail.slice(0, 200) : f.detail}` + (f.severity === "info" ? "" : ` | ${f.repro}`)));
console.log(`requests that left localhost: ${offsite.length}`); for (const u of offsite.slice(0, 20)) console.log("  " + u);
step("inventory is not empty", logged.length > 0, `${logged.length} controls`);
step("inventory file holds no canary secret", leaked.length === 0, leaked.join(", "));
step("the browser only talked to the local server", offsite.length === 0, offsite.slice(0, 3).join(" "));
if (!process.env.CLICK_ALL_NO_CLICK) step("click pass ran", clicks.length > 0, CLICK_PAGES.map((p) => `${p}: ${byPage[p].clicks} clicks`).join(", ") + `; ${findings.length} findings`);
if (process.env.CLICK_ALL_STRICT) step("no high / medium click finding", !findings.some((f) => f.severity === "high" || f.severity === "medium"), `${clickTotals.high} high, ${clickTotals.medium} medium`);
if (process.env.CLICK_ALL_STRICT) step("no console / page / CSP / request problems, no server crash", problems.length === 0 && crashes.length === 0, `${problems.length} problems, ${crashes.length} crashes`);

console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
