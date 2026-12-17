// "Click every button" check for the admin pages - piece 1b: login + CONTROL INVENTORY (no clicking yet; that is piece 2).
//   PW_DIR=<folder with node_modules/playwright> OUT_DIR=<folder> node worker/test-browser/admin-click-all.mjs
// Starts the in-memory admin server (click-all-server.mjs: stubbed GitHub + runner, made-up CANARY secrets), opens
// Chromium, logs in the way admin-page.mjs does, visits every admin page and lists every control on it:
// button, a, input, select, textarea, [role=switch] (and other role controls), summary, and the controls inside dialogs.
// Per control: page, section heading, id / text, visible?, disabled?. The list is written to
// <OUT_DIR>/admin-click-all-inventory.json (default OUT_DIR: SHOT_DIR, else the system temp folder) and counted on stdout.
// Console errors, page errors, CSP violations, failed requests and HTTP 5xx seen during the visits are collected and printed.
// Input VALUES are never recorded (only their length), so the inventory holds no secret; it is searched for the canaries anyway.
// Exit code: 1 if the login fails, a page does not open or the inventory is empty; CLICK_ALL_STRICT=1 also fails on any collected problem.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdmin, CANARY } from "./click-all-server.mjs";

const OUT_DIR = process.env.OUT_DIR || process.env.SHOT_DIR || tmpdir();
const OUT_FILE = join(OUT_DIR, "admin-click-all-inventory.json");
const PAGES = ["/admin", "/admin/all", "/admin/commands", "/admin/usage"];
const SELECTOR = "button, a, input, select, textarea, summary, dialog, [role=switch], [role=button], [role=tab], [role=checkbox], [role=menuitem], [role=link], [contenteditable=''], [contenteditable=true]";

console.log("worker module: " + (process.env.WORKER_MODULE || "source"));
const results = [];
let failed = 0;
const step = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`); if (!ok) failed++; console.log(results.at(-1)); };
const until = async (fn, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn().catch(() => false)) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

const admin = await startAdmin();
const { base } = admin;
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
const problem = (kind, text) => problems.push({ kind, page: where, text: String(text).slice(0, 500) });
page.on("pageerror", (e) => problem("pageerror", e.message));
page.on("console", (msg) => {
  const t = msg.text();
  if (/Content Security Policy|Content-Security-Policy/i.test(t)) return problem("csp", t);
  if (msg.type() === "error" && !(!loggedIn && /status of 401/.test(t))) problem("console", t);
});
page.on("requestfailed", (r) => { const f = r.failure(); if (!f || !/ERR_ABORTED/.test(f.errorText)) problem("requestfailed", `${r.method()} ${r.url()} ${f ? f.errorText : ""}`); });
page.on("response", (r) => { if (r.status() >= 500) problem("http5xx", `${r.status()} ${r.request().method()} ${r.url()}`); });
const offsite = []; // the browser must only ever talk to our local server
page.on("request", (r) => { const u = r.url(); if (!u.startsWith(base) && !/^(data|blob|about):/.test(u)) offsite.push(u.slice(0, 200)); });
page.on("dialog", (d) => { problem("dialog", `unexpected ${d.type()} while only visiting: ${d.message()}`); d.dismiss().catch(() => {}); });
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
    for (let a = el.parentElement; a; a = a.parentElement)
      for (const h of a.querySelectorAll(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > legend, :scope > summary, :scope > header h1, :scope > header h2, :scope > header h3"))
        if (h !== el && !h.contains(el) && (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return clean(h.textContent, 100);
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
      read_only: !!el.readOnly,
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
} catch (e) {
  step("visits finished", false, String(e.message).split("\n")[0]);
} finally {
  await takeCsp();
  await browser.close();
  admin.close();
}

// ---- report ----
const logged = inventory.filter((c) => !/login box/.test(c.page));
const count = (f) => logged.filter(f).length;
const totals = { controls: logged.length, visible: count((c) => c.visible), hidden: count((c) => !c.visible), disabled: count((c) => c.disabled),
  buttons: count((c) => c.tag === "button"), links: count((c) => c.tag === "a"), inputs: count((c) => c.tag === "input"), selects: count((c) => c.tag === "select"),
  textareas: count((c) => c.tag === "textarea"), switches: count((c) => c.role === "switch"), summaries: count((c) => c.tag === "summary"),
  dialogs: count((c) => c.tag === "dialog"), dialog_controls: count((c) => c.in_dialog), without_id: count((c) => !c.id),
  distinct: new Set(logged.map((c) => c.key)).size }; // the same control shows on several pages; "distinct" counts it once
const json = JSON.stringify({ made_at: new Date().toISOString(), piece: "1b", worker_module: process.env.WORKER_MODULE || "source", selector: SELECTOR,
  pages, totals, problems, offsite_requests: offsite, server_crashes: admin.crashes, stubbed_outbound: admin.outbound, controls: inventory }, null, 1);
const leaked = Object.entries(CANARY).filter(([, v]) => json.includes(v)).map(([k]) => k);
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT_FILE, json);

console.log("\nCONTROL INVENTORY (after login, all pages): " + Object.entries(totals).map(([k, v]) => `${k}=${v}`).join(" "));
console.log("written: " + OUT_FILE + ` (${json.length} bytes)`);
const kinds = {}; for (const p of problems) kinds[p.kind] = (kinds[p.kind] || 0) + 1;
console.log(`\nPROBLEMS during the visits: ${problems.length}` + (problems.length ? " (" + Object.entries(kinds).map(([k, v]) => `${k}=${v}`).join(" ") + ")" : ""));
for (const p of problems) console.log(`  [${p.kind}] ${p.page}: ${p.text}`);
console.log(`server crashes: ${admin.crashes.length}`); for (const c of admin.crashes) console.log("  " + c);
console.log(`requests that left localhost: ${offsite.length}`); for (const u of offsite.slice(0, 20)) console.log("  " + u);
step("inventory is not empty", logged.length > 0, `${logged.length} controls`);
step("inventory file holds no canary secret", leaked.length === 0, leaked.join(", "));
step("the browser only talked to the local server", offsite.length === 0, offsite.slice(0, 3).join(" "));
if (process.env.CLICK_ALL_STRICT) step("no console / page / CSP / request problems, no server crash", problems.length === 0 && admin.crashes.length === 0, `${problems.length} problems, ${admin.crashes.length} crashes`);

console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
