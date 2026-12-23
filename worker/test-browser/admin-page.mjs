// Real-browser check of the admin page (TODO #142). Not part of `node --test` (needs Chromium):
//   PW_DIR=<folder with node_modules/playwright> SHOT_DIR=<folder> node worker/test-browser/admin-page.mjs
// Serves the Worker in this Node process (in-memory KV, GitHub stubbed) on http://localhost and drives Chromium
// through the owner's clicks: log in, open a row, preset, save, earlier versions + Load, the big red warning,
// Test a call (saved and unsaved values), the edit-conflict guard, emergency stop/resume, self-check table, extra
// tokens (add / prefer / duplicate / remove), tools listed directly, runner settings, auto-off timer, log out (#143).
// Any page error or console error fails the run. WORKER_MODULE=<file> runs it against a bundled Worker. SERVE_ONLY=1 checks the server + login API without a browser.
import http from "node:http";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
// WORKER_MODULE=<bundle.mjs>: test the Worker as deployed (esbuild bundle with keepNames, see admin-browser.yml);
// default: the source. 2026-12-08 the source passed while the bundled page failed ("__name is not defined").
const W = await import(process.env.WORKER_MODULE ? pathToFileURL(process.env.WORKER_MODULE).href : "../src/index.js");
const worker = W.default, { _resetMemory, _resetSettings } = W;
console.log("worker module: " + (process.env.WORKER_MODULE || "source"));
import { sha256hex } from "../src/admin.js";
import { keyId } from "../src/profiles.js";

const KEYS = ["client-key-aaaaaaaaaaaaaaaa", "client-key-bbbbbbbbbbbbbbbb", "client-key-cccccccccccccccc"];
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
const SHOTS = process.env.SHOT_DIR || ".";
mkdirSync(SHOTS, { recursive: true });

const m = new Map();
const kv = { async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
  async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
_resetMemory(); _resetSettings();
const env = { MCP_KEY: KEYS.join(","), RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: MASTER,
  AUDIT: "off", PROFILE_SNAPSHOTS: "off", STATE: kv };
const ctx = { waitUntil() {} };

// GitHub and the runner are stubbed; only our own server is reached for real.
const realFetch = globalThis.fetch;
const vars = new Map();
const evSha = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex"); // the sha GitHub lists for a file
// an older week already in the repository: 120 events, so the week viewer has three pages
const evFiles = new Map([["events/2026/W01.jsonl", Array.from({ length: 120 }, (_, i) => JSON.stringify({ at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), text: "old event " + i, seq: i + 1 })).join("\n") + "\n"]]);
globalThis.fetch = async (url, init) => {
  const u = String(url instanceof Request ? url.url : url);
  if (u.startsWith("http://localhost")) return realFetch(url, init);
  if (u.includes("/actions/workflows/") && u.includes("/runs")) return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || "");
  // #154: the repository list behind the pick-or-type choices.
  if (u.startsWith("https://api.github.com/user/repos")) return new Response(JSON.stringify([{ full_name: "me/site" }, { full_name: "me/other" }]), { status: 200 });
  if (u === "https://api.github.com/user") return new Response(JSON.stringify({ login: auth.endsWith(" pat") ? "owner" : "friend" }),
    { status: 200, headers: { "github-authentication-token-expiration": "2027-01-31 00:00:00 UTC" } });
  // Repo variables (runner settings, listed tools): a tiny in-memory store with GitHub's status codes.
  const vm = u.match(/\/actions\/variables(?:\/([A-Z_]+))?/);
  if (vm) {
    const method = (init && init.method) || "GET";
    const body = init && init.body ? JSON.parse(init.body) : {};
    if (!vm[1] && method === "GET") return new Response(JSON.stringify({ variables: [...vars].map(([name, value]) => ({ name, value })) }), { status: 200 });
    if (!vm[1] && method === "POST") { vars.set(body.name, body.value); return new Response(null, { status: 201 }); }
    if (method === "PATCH") { if (!vars.has(vm[1])) return new Response(null, { status: 404 }); vars.set(vm[1], body.value); return new Response(null, { status: 204 }); }
    if (method === "DELETE") return new Response(null, { status: vars.delete(vm[1]) ? 204 : 404 });
  }
  // Weekly event files (the card under Recent admin events): the contents API of me/site, in memory.
  if (u === "https://api.github.com/repos/me/public-events") return Response.json({private:false});
  if (u === "https://api.github.com/repos/me/site") return Response.json({private:true,default_branch:"main"});
  const em = u.match(/^https:\/\/api\.github\.com\/repos\/me\/site(?:\/(contents|branches)\/([^?]*))?/);
  if (em) {
    const method = (init && init.method) || "GET";
    const J = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { "content-type": "application/json" } });
    if (em[1] !== "contents") return J(200, { name: "main" });
    const path = decodeURIComponent(em[2]);
    if (method === "PUT") { const b = JSON.parse(init.body); evFiles.set(path, Buffer.from(b.content, "base64").toString("utf8")); return J(201, { content: { path } }); }
    if (evFiles.has(path)) return /raw/.test(String((init && init.headers && init.headers.accept) || "")) ? new Response(evFiles.get(path), { status: 200 }) : J(200, { type: "file", path, sha: evSha(evFiles.get(path)) });
    const kids = new Map();
    for (const [fp, text] of evFiles) if (fp.startsWith(path + "/")) { const rest = fp.slice(path.length + 1), name = rest.split("/")[0];
      kids.set(name, rest.includes("/") ? { type: "dir", name, path: path + "/" + name } : { type: "file", name, path: fp, sha: evSha(text), size: text.length }); }
    return kids.size ? J(200, [...kids.values()]) : J(404, { message: "Not Found" });
  }
  return new Response(null, { status: 204 });
};

let base = "";
const DROP = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "upgrade"]);
const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !DROP.has(k)));
    const r = await worker.fetch(new Request(base + req.url, { method: req.method, headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks) }), env, ctx);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) { res.writeHead(500); res.end(String((e && e.stack) || e)); }
});
await new Promise((ok) => server.listen(0, "localhost", ok));
base = `http://localhost:${server.address().port}`;

const results = [];
let failed = 0;
const step = (name, ok, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`); if (!ok) failed++; console.log(results.at(-1)); };
const stored = () => JSON.parse(m.get("profiles") || "{}");
const until = async (fn, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

// Admin ON (what the workflow "admin: turn admin page ON" does), then the owner logs in.
const on = await worker.fetch(new Request(base + "/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY },
  body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
step("admin page switched on", on.status === 200, `HTTP ${on.status}`);
const id = await keyId(KEYS[0]);

if (process.env.SERVE_ONLY) {
  const page = await realFetch(base + "/admin");
  step("GET /admin through the local server", page.status === 200 && (await page.text()).includes('id="cpb"'));
  const lg = await realFetch(base + "/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1", origin: base },
    body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) });
  step("login API through the local server", lg.status === 200 && /gm_admin=/.test(lg.headers.get("set-cookie") || ""), `HTTP ${lg.status}`);
  server.close();
  process.exit(failed ? 1 : 0);
}

const { chromium } = createRequire((process.env.PW_DIR || process.cwd()) + "/")("playwright");
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
let loggedIn = false; // before login the page's first state call answers 401 by design (that is how it shows the login box)
let expect409 = false; // the edit-conflict step provokes one 409 on purpose
let expect400 = false; // the bad-rule step provokes one 400 on purpose
let publicRefusal = false;
const eventsUrl = base + "/admin/api/events";
page.on("console", (msg) => {
  const t = msg.text();
  if (msg.type() !== "error") return;
  if (publicRefusal && msg.location().url === eventsUrl &&
      t === "Failed to load resource: the server responded with a status of 400 (Bad Request)") {
    publicRefusal = false; // consume at most one Chromium diagnostic
    return;
  }
  if (!(!loggedIn && /status of 401/.test(t)) && !(expect409 && /status of 409/.test(t)) && !(expect400 && /status of 400/.test(t))) errors.push("console: " + t);
});
const dialogs = [];
let dismiss = 0; // admin Phase 1 review F5: >0 = press Cancel on the next dialog(s)
page.on("dialog", (d) => { dialogs.push(d.message()); if (dismiss > 0) { dismiss--; d.dismiss(); } else d.accept(); });
const reqs = []; // every request the page sends (url + body), to prove a Cancel sends nothing
page.on("request", (r) => reqs.push(r.url() + " " + (r.postData() || "")));
const cancelled = async (fn, route, body = "") => { const r0 = reqs.length, d0 = dialogs.length; dismiss = 1; await fn(); await until(async () => dialogs.length > d0); await page.waitForTimeout(400); dismiss = 0;
  return { asked: dialogs.length > d0 ? dialogs.at(-1) : "", sent: reqs.slice(r0).filter((u) => u.includes(route) && u.includes(body)) }; };
const shot = (n) => page.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: false });
const P = (sel) => page.locator("#cpb " + sel);

try {
  await page.goto(base + "/admin/all"); // every section (the page split hides the others)
  await page.fill("#pc", PASSCODE);
  await page.fill("#pw", MASTER);
  loggedIn = true;
  await page.click("#go");
  await page.waitForSelector("#rows tr[data-id]", { timeout: 10000 });
  step("login shows the connections list", (await page.locator("#rows tr[data-id]").count()) === 3);
  await shot("01-list");

  await page.click(`#rows tr[data-id="${id}"]`);
  await page.waitForSelector("#cp", { state: "visible" });
  const legends = await page.locator("#cpb legend").allTextContents();
  step("side panel opens with its groups", ["Preset", "Access", "Limits", "Tools", "Lifetime", "Test a call", "Earlier versions"].every((l) => legends.includes(l)), legends.join(" | "));
  step("seeded key starts at full", (await P('[data-k="tier"]').inputValue()) === "full");
  step("no earlier versions yet", (await P("ol.hv li").count()) === 0);

  // #154 pick-or-type list fields: choose from clickable choices or type; the text box stays what is saved.
  const PK = (k, sel = "") => P(`.pk[data-for="${k}"] ${sel}`);
  step("a picker under every list field", (await P(".pk").count()) === 9, String(await P(".pk").count()));
  await PK("repos", "[data-pko]").click();
  step("repo choices load from GitHub", await until(async () => (await PK("repos", '[data-pkv="me/site"]').count()) === 1));
  step("account wildcard offered first", (await PK("repos", "[data-pkv]").first().getAttribute("data-pkv")) === "me/*");
  await PK("repos", '[data-pkv="me/site"]').click();
  step("picking fills the text box", (await P('[data-k="repos"]').inputValue()) === "me/site", await P('[data-k="repos"]').inputValue());
  step("picked value shows as a chip, choice highlighted", (await PK("repos", ".chip").count()) === 1 && (await PK("repos", '[data-pkv="me/site"].on').count()) === 1);
  await PK("repos", "[data-pq]").fill("oth");
  step("filter narrows the choices", await until(async () => (await PK("repos", "[data-pkv]").count()) === 1));
  await P('[data-k="repos"]').fill("me/site, typed/repo");
  step("typing updates the chips", await until(async () => (await PK("repos", ".chip").count()) === 2));
  await PK("repos", '[data-pkx="typed/repo"]').click();
  step("x removes it from the text", (await P('[data-k="repos"]').inputValue()) === "me/site", await P('[data-k="repos"]').inputValue());
  await PK("workflow_writes", "[data-pko]").click();
  await PK("workflow_writes", '[data-pkv="!me/site"]').waitFor({ timeout: 5000 });
  await PK("workflow_writes", '[data-pkv="on"]').click();
  await PK("workflow_writes", '[data-pkv="!me/site"]').click();
  step("workflows: an exclusion replaces on", (await P('[data-k="workflow_writes"]').inputValue()) === "!me/site", await P('[data-k="workflow_writes"]').inputValue());
  await PK("workflow_writes", '[data-pkv="on"]').click();
  step("workflows: on stands alone", (await P('[data-k="workflow_writes"]').inputValue()) === "on");
  await shot("01b-picker");
  // back to the saved values, so the steps below start from the same form
  await P('[data-k="repos"]').fill("");
  await P('[data-k="workflow_writes"]').fill("off");
  step("chips follow the restored text", (await PK("repos", ".chip").count()) === 0 && (await PK("workflow_writes", ".chip").count()) === 1);

  // Test a call on the saved values: full may delete.
  await P("[data-tt]").fill("delete_file"); await P("[data-tr]").fill("me/repo"); await P("[data-tb]").fill("main"); await P("[data-tp]").fill("a.txt");
  await P('[data-a="test"]').click();
  step("Test a call: full may delete_file", await until(async () => /ALLOWED/.test(await P("[data-tres]").innerText())), await P("[data-tres]").innerText());

  // Preset -> read-only, unsaved values in the tester, then Save (narrowing: no question).
  await P("[data-p]").selectOption("b:Risk 1: Reviewer (read-only)");
  step("preset list is grouped (risk ladder first)", (await P("[data-p] optgroup").first().getAttribute("label") || "").startsWith("Risk ladder"));
  step("presets table on the main page lists the ladder", /Risk 1: Reviewer/.test(await page.locator("#pstab").innerText()));
  step("preset note shows the risk level", /Risk 1 of 7/.test(await P("[data-pnote]").innerText()), await P("[data-pnote]").innerText());
  await P('[data-a="preset"]').click();
  step("preset fills tier read-only", (await P('[data-k="tier"]').inputValue()) === "read-only");
  await P('[data-a="test"]').click();
  step("Test a call uses the unsaved values (REFUSED)", await until(async () => /REFUSED/.test(await P("[data-tres]").innerText())), await P("[data-tres]").innerText());
  step("nothing saved by preset or tester", stored().connections?.[id]?.tier === "full");
  await shot("02-panel-preset");
  const d0 = dialogs.length;
  await P('[data-a="save"]').click();
  step("narrowing save goes through", await until(() => stored().connections?.[id]?.tier === "read-only"));
  step("narrowing save asked nothing", dialogs.length === d0, dialogs.slice(d0).join(" / "));
  step("panel shows 1 earlier version", await until(async () => (await P("ol.hv li").count()) === 1));
  await shot("03-earlier-versions");

  // Load the earlier version (full) and save: the big red warning must appear first.
  await P('[data-a="hload"][data-i="0"]').click();
  step("Load fills tier full", (await P('[data-k="tier"]').inputValue()) === "full");
  await P('[data-a="save"]').click();
  await page.waitForSelector("#rwarn", { state: "visible", timeout: 5000 }).catch(() => {});
  step("risky save shows the big red warning", await page.locator("#rwarn").isVisible(), await page.locator("#rwlist").innerText().catch(() => ""));
  step("nothing saved before Yes", stored().connections?.[id]?.tier === "read-only");
  await shot("04-risky-warning");
  await page.click("#rwyes");
  step("Yes, save anyway saves", await until(() => stored().connections?.[id]?.tier === "full"));
  const h = stored().history?.[id] || [];
  step("history: 2 versions, newest 'before loading...'", h.length === 2 && /^before loading the version of /.test(h[0].reason), h.map((e) => e.reason).join(" | "));

  // Edit-conflict guard: change the stored profile behind the page, then save.
  await until(async () => (await P("ol.hv li").count()) === 2);
  const p = stored(); p.connections[id].label = "changed in another tab"; m.set("profiles", JSON.stringify(p));
  await P('[data-k="calls_per_minute"]').fill("30");
  expect409 = true;
  await P('[data-a="save"]').click();
  step("stale save offers the changed label only", await until(async () =>
    await P('[data-conflict-field="label"]').isVisible() && await P('[data-conflict-field]').count() === 1));
  expect409 = false;
  await P('[data-conflict-field="label"] [data-choice="theirs"]').click();
  step("Take theirs keeps my unrelated limit without saving", await P('[data-k="label"]').inputValue() === "changed in another tab" &&
    await P('[data-k="calls_per_minute"]').inputValue() === "30" && !stored().connections[id].calls_per_minute);

  // admin Phase 1 D11 (review F5): Reset asks first; Cancel sends nothing and keeps the stored settings.
  const rsC = await cancelled(() => P('[data-a="reset"]').click(), "/admin/api/connection");
  step("Reset asks first; Cancel sends nothing", /Reset this connection/.test(rsC.asked) && rsC.sent.length === 0 && !!stored().connections?.[id], rsC.asked + " | sent " + rsC.sent.length);

  // Unsaved-changes guard on close.
  await P('[data-k="calls_per_minute"]').fill("10");
  const d1 = dialogs.length;
  await P('[data-a="close"]').click();
  step("closing with unsaved changes asks first", dialogs.length === d1 + 1 && /unsaved/i.test(dialogs.at(-1) || ""));
  step("panel closed", !(await page.locator("#cp").isVisible()));

  // Emergency stop and resume (confirm dialogs accepted).
  await page.click("#stop");
  step("emergency stop switches all off", await until(() => Object.values(stored().connections || {}).every((c) => c.enabled === false) && !!stored().paused));
  await until(async () => /stopped/.test(await page.locator("#smsg").innerText()));
  await page.click("#stop");
  step("resume switches them back on", await until(() => !stored().paused && Object.values(stored().connections || {}).every((c) => c.enabled !== false)));
  step("stop/resume added no earlier versions", (stored().history?.[id] || []).length === 2);

  step("self-check table lists 4 suites", await until(async () => (await page.locator("#trows tr").count()) === 4));
  await shot("05-status");

  // Extra GitHub tokens: add (GitHub /user stubbed), change preference, remove. The token never comes back.
  const FRIEND = "ghp_" + "f".repeat(36);
  await page.fill("#xname", "friend1"); await page.fill("#xtok", FRIEND); await page.click("#xadd");
  step("extra token added", await until(async () => /added friend1 \(friend\)/.test(await page.locator("#xmsg").innerText())), await page.locator("#xmsg").innerText());
  step("token row shows account, never the token", await until(async () => (await page.locator('#xrows tr[data-x="friend1"]').count()) === 1)
    && !(await page.content()).includes(FRIEND) && (await page.locator("#xtok").inputValue()) === "");
  await page.locator('#xrows tr[data-x="friend1"] [data-xp]').selectOption("this");
  step("token preference changed", await until(async () => /friend1 prefers this/.test(await page.locator("#xmsg").innerText())));
  expect409 = true;
  await page.fill("#xname", "friend1"); await page.fill("#xtok", FRIEND); await page.click("#xadd");
  step("duplicate name refused", await until(async () => /exists/.test(await page.locator("#xmsg").innerText())), await page.locator("#xmsg").innerText());
  expect409 = false;
  await shot("06-tokens");
  await page.locator('#xrows tr[data-x="friend1"] [data-xa="remove"]').click();
  step("extra token removed", await until(async () => (await page.locator('#xrows tr[data-x="friend1"]').count()) === 0));

  // #156 token rules per repository: add a line with the helper, save, bad name refused. #157 internal actions.
  step("rule token choices: main, reserve", (await page.locator("#rtok option").allInnerTexts()).join(",").startsWith("main,reserve"));
  await page.fill("#rrepo", "me/site"); await page.selectOption("#rtok", "reserve"); await page.check("#ronly"); await page.click("#radd");
  step("Add line writes the rule text", (await page.inputValue("#rrules")).trim() === "me/site = reserve only", await page.inputValue("#rrules"));
  await page.click("#rsave");
  step("rules saved", await until(async () => /1 rule\(s\) saved/.test(await page.locator("#rmsg").innerText())), await page.locator("#rmsg").innerText());
  expect400 = true;
  await page.fill("#rrules", "me/site = nobody"); await page.click("#rsave");
  step("unknown token in a rule refused", await until(async () => /no extra token named "nobody"/.test(await page.locator("#rmsg").innerText())), await page.locator("#rmsg").innerText());
  expect400 = false;
  await page.selectOption("#it_audit", "reserve"); await page.click("#iset");
  step("internal actions saved", await until(async () => /internal actions: audit=reserve,labels=auto,guards=auto/.test(await page.locator("#imsg").innerText())), await page.locator("#imsg").innerText());
  await shot("06b-token-rules");

  // Tools listed directly: none, then back to default (repo variable written / deleted).
  await page.click("#lnone");
  step("listed tools: none saved + repo variable", await until(async () => /saved \(none\)/.test(await page.locator("#lsmsg").innerText()) && vars.get("LISTED_TOOLS") === "none"), await page.locator("#lsmsg").innerText());
  await page.click("#ldef");
  step("listed tools: back to default", await until(async () => /saved \(default\)/.test(await page.locator("#lsmsg").innerText()) && !vars.has("LISTED_TOOLS")), await page.locator("#lsmsg").innerText());

  // #158: the owner's exact steps on a row stored in the OLD shape (like a live row saved before #154/#155: no
  // api_rules / listing / workflow_writes keys): workflow writes "on", then "on" + one repo, Save, red warning, Yes.
  // Each save must store the value AND show "saved" on the submitted connection row.
  {
    const oldShape = { allow_tools: [], calls_per_minute: null, deny_paths: [], deny_tools: [], enabled: true, expires_at: null, label: "old-shape row", repos: [], tier: "full", write_branches: [] };
    const p0 = stored(); p0.connections = { ...(p0.connections || {}), [id]: oldShape }; m.set("profiles", JSON.stringify(p0));
    for (const variant of ["on", "repo"]) {
      await page.goto(base + "/admin/all"); // every section (the page split hides the others)
      await page.waitForSelector(`#rows tr[data-id="${id}"]`, { timeout: 10000 });
      await page.click(`#rows tr[data-id="${id}"]`);
      await page.waitForSelector("#cp", { state: "visible" });
      const WK = (sel) => P(`.pk[data-for="workflow_writes"] ${sel}`);
      await WK("[data-pko]").click();
      await WK('[data-pkv="on"]').click();
      if (variant === "repo") await WK('[data-pkv="me/site"]').click();
      const want = await P('[data-k="workflow_writes"]').inputValue();
      await P('[data-a="save"]').click();
      const warned = await until(() => page.locator("#rwarn").isVisible());
      step(`#158 ${variant}: red warning before saving "${want}"`, warned);
      if (warned) await page.click("#rwyes");
      const result = page.locator(`#rows tr[data-id="${id}"] [data-save-outcome]`);
      const ok = await until(async () => {
        if (!await result.isVisible()) return false;
        const text = await result.innerText();
        return /\bsaved\b/i.test(text) && !/not saved|still unknown/i.test(text);
      });
      const got = ((stored().connections || {})[id] || {}).workflow_writes;
      step(`#158 ${variant}: stored and "saved" shown`, ok && JSON.stringify(got) === JSON.stringify(variant === "on" ? "on" : ["me/site"]), `stored=${JSON.stringify(got)} msg=${(await result.allTextContents()).join(' ')}`);
      await shot(`06b-save-${variant}`);
      const p1 = stored(); p1.connections[id] = { ...p1.connections[id], workflow_writes: "off" }; m.set("profiles", JSON.stringify(p1));
    }
    await page.goto(base + "/admin/all"); // every section (the page split hides the others)
    await page.waitForSelector("#rows tr", { timeout: 10000 });
  }

  // Runner settings: set the first row to "off" and save; then clear it again.
  await until(async () => (await page.locator("#rsrows input").count()) > 0);
  const rsIn = page.locator("#rsrows input").first();
  const rsName = await rsIn.getAttribute("data-rs");
  await rsIn.fill("off"); await page.click("#rssave");
  step(`runner setting ${rsName}=off saved`, await until(async () => /saved:/.test(await page.locator("#rsmsg").innerText()) && vars.get(rsName) === "off"), await page.locator("#rsmsg").innerText());
  await until(async () => (await page.locator("#rsrows input").first().inputValue()) === "off");
  await page.locator("#rsrows input").first().fill(""); await page.click("#rssave");
  step(`runner setting ${rsName} back to default`, await until(() => !vars.has(rsName)), await page.locator("#rsmsg").innerText());

  // Auto-off timer: set, then clear.
  await page.fill("#mins", "90"); await page.click("#tset");
  step("auto-off timer set", await until(async () => /auto-off: 20\d\d-/.test(await page.locator("#info").innerText())), await page.locator("#info").innerText());
  await page.click("#tclr");
  step("auto-off timer cleared", await until(async () => /auto-off: none/.test(await page.locator("#info").innerText())), await page.locator("#info").innerText());
  // admin Phase 1 D12 (review F5): empty box refused; 0 asks, and Cancel keeps the timer.
  await page.fill("#mins", ""); await page.click("#tset");
  step("timer: empty box refused", await until(async () => /type the minutes first/.test(await page.locator("#tmsg").innerText())), await page.locator("#tmsg").innerText());
  await page.fill("#mins", "90"); await page.click("#tset");
  await until(async () => /auto-off: 20\d\d-/.test(await page.locator("#info").innerText()));
  await page.fill("#mins", "0");
  const tmC = await cancelled(() => page.click("#tset"), "/admin/api/timer");
  step("timer 0 asks; Cancel sends nothing and keeps the timer", /Remove the auto-off timer/.test(tmC.asked) && tmC.sent.length === 0 && /auto-off: 20\d\d-/.test(await page.locator("#info").innerText()), tmC.asked + " | sent " + tmC.sent.length);
  await page.click("#tclr");
  await until(async () => /auto-off: none/.test(await page.locator("#info").innerText()));
  await shot("07-settings");

  // Weekly event files (the card under Recent admin events): settings, Write now, older weeks, the week viewer.
  await page.locator("#evcard").scrollIntoViewIfNeeded();
  step("events card: shown, off, the main token first", await until(async () => /^Off/.test(await page.locator("#evstat").innerText())) && !(await page.locator("#evon").isChecked())
    && (await page.locator("#evwith").innerText()) === "the main token" && (await page.locator("#evid").count()) === 0 && await page.locator("#evflush").isDisabled(), await page.locator("#evstat").innerText());
  step("events card: repository choices from the page's list", await until(async () => (await page.locator('#evrepos option[value="me/site"]').count()) === 1) && (await page.locator('#evrepos option[value="me/*"]').count()) === 0);
  await page.locator("#evon").check();
  await page.fill("#evrepo", "me/public-events");
  publicRefusal = true;
  try {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === eventsUrl && r.request().method() === "POST" &&
        r.request().postDataJSON()?.repo === "me/public-events"),
      page.click("#evsave")
    ]);
    step("events card: public repository refused without saving", response.status() === 400 &&
      await until(async () => /must be a private repository/.test(await page.locator("#evmsg").innerText())) &&
      !m.has("events_cfg"));
  } finally { publicRefusal = false; }
  await page.fill("#evrepo", "me/site");
  const evC = await cancelled(() => page.click("#evsave"), "/admin/api/events", '"action":"config"');
  step("events card: switching on asks; Cancel sends nothing", /Write every admin event to me\/site/.test(evC.asked) && evC.sent.length === 0 && !m.has("events_cfg"), evC.asked + " | sent " + evC.sent.length);
  await page.click("#evsave");
  step("events card: settings saved", await until(async () => /saved/.test(await page.locator("#evmsg").innerText()) && JSON.parse(m.get("events_cfg") || "{}").on === true && JSON.parse(m.get("events_cfg")).repo === "me/site"), await page.locator("#evmsg").innerText());
  step("events card: the save shows in Recent admin events", await until(async () => /event files: ON, repo me\/site/.test(await page.locator("#log").innerText())));
  await page.fill("#evbranch", "other");
  step("events card: Write now is off while the form has unsaved changes", await until(async () => await page.locator("#evflush").isDisabled()) && /Save first/.test(await page.locator("#evnote").innerText()), await page.locator("#evnote").innerText());
  await page.fill("#evbranch", "main");
  step("events card: Write now is on again when the form shows what is saved", await until(async () => !(await page.locator("#evflush").isDisabled())));
  const evF = await cancelled(() => page.click("#evflush"), "/admin/api/events", '"action":"flush"');
  step("events card: Write now asks first and names the saved place; Cancel sends nothing", /Repository: me\/site\nBranch: main\nWaiting: \d+ events?/.test(evF.asked) && /kept forever/.test(evF.asked) && !/password/i.test(evF.asked) && evF.sent.length === 0, evF.asked + " | sent " + evF.sent.length);
  await page.click("#evflush");
  step("events card: Write now writes this week's file", await until(async () => /written to events\/\d{4}\/W\d{2}\.jsonl/.test(await page.locator("#evmsg").innerText())) && evFiles.size === 2, await page.locator("#evmsg").innerText());
  step("events card: nothing left waiting", await until(async () => /nothing is waiting/.test(await page.locator("#evstat").innerText())), await page.locator("#evstat").innerText());
  step("events card: older weeks listed, newest first", await until(async () => (await page.locator("#evweeks button").count()) === 2) && (await page.locator("#evweeks button").last().innerText()) === "2026-W01");
  await page.locator('#evweeks button[data-evw="events/2026/W01.jsonl"]').click();
  step("events card: a week opens, newest first, 50 at a time", await until(async () => (await page.locator("#evvl li").count()) === 50 && /50 of 120/.test(await page.locator("#evvmsg").innerText()))
    && await page.locator("#evview").isVisible() && /old event 119/.test(await page.locator("#evvl li").first().innerText()), await page.locator("#evvmsg").innerText());
  await page.click("#evmore");
  await until(async () => (await page.locator("#evvl li").count()) === 100);
  await page.click("#evmore");
  step("events card: Show older pages to the end", await until(async () => (await page.locator("#evvl li").count()) === 120 && !(await page.locator("#evmore").isVisible())), await page.locator("#evvmsg").innerText());
  await page.locator("#evcard").screenshot({ path: `${SHOTS}/07b-events-card.png` });
  await page.emulateMedia({ colorScheme: "dark" });
  const evDark = await page.evaluate(() => { const c = getComputedStyle(document.getElementById("evcard")), i = getComputedStyle(document.getElementById("evrepo")); return [c.backgroundColor, c.color, i.backgroundColor, i.color]; });
  step("events card: dark colours in dark mode", evDark[0] === "rgb(13, 17, 23)" && evDark[1] === "rgb(230, 237, 243)" && evDark[2] === "rgb(21, 27, 35)" && evDark[3] === "rgb(230, 237, 243)", evDark.join(" | "));
  await page.locator("#evcard").screenshot({ path: `${SHOTS}/07c-events-card-dark.png` });
  await page.emulateMedia({ colorScheme: "light" });
  for (const [w, h, name] of [[360, 740, "a small phone"], [430, 932, "a big phone"], [820, 1180, "a tablet"], [1920, 1080, "1080p"], [2560, 1440, "2K"]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(150);
    const fit = await page.evaluate(() => { const card = document.getElementById("evcard"), cr = card.getBoundingClientRect(), out = [];
      for (const x of card.querySelectorAll("*")) { const r = x.getBoundingClientRect(); if (r.width && (r.right > cr.right + 1 || r.left < cr.left - 1)) out.push(x.id || x.tagName.toLowerCase()); }
      return { out, right: Math.round(cr.right), screen: document.documentElement.clientWidth, width: Math.round(cr.width) }; });
    step(`events card fits ${name} (${w} px)`, fit.out.length === 0 && fit.right <= fit.screen + 1 && fit.width <= 961, `card ${fit.width} px, right edge ${fit.right} of ${fit.screen}${fit.out.length ? "; sticking out: " + fit.out.join(", ") : ""}`);
    if (w === 360) await page.locator("#evcard").screenshot({ path: `${SHOTS}/07d-events-card-phone.png` });
  }
  await page.setViewportSize({ width: 1400, height: 900 });

  // Usage dashboard (2026-12-09): the runner is not part of this test, so the page's usage call gets sample data.
  const U = { enabled: true, days: ["2026-12-07", "2026-12-08"], missing: ["2026-12-06"], test_calls: { calls: 4, errors: 2, included: false },
    totals: { calls: 412, errors: 37, refused: 3, writes: 96, gh: 1530, avg_ms: 1840, p50: "<=1 s", p95: "<=10 s" },
    by_tool: [{ tool: "patch_text", calls: 120, errors: 9, error_kinds: { stale_head: 2, bad_args: 7 }, p50: "<=1 s" }, { tool: "get_file_contents", calls: 90, errors: 20, error_kinds: { not_found: 20 } }, { tool: "commit_files", calls: 60, errors: 0 }, { tool: "a_very_long_tool_name_that_should_not_push_the_layout_sideways_on_a_phone", calls: 12, errors: 1, error_kinds: { other: 1 } }],
    by_conn: [{ conn: id, calls: 300, errors: 30 }, { conn: "abc123", calls: 112, errors: 7 }],
    by_source: [{ source: "app", calls: 200 }, { source: "primary (internal:audit)", calls: 10 }],
    gh_by_source: { app: 900, primary: 500, "app/mcp": 100, "extra:friend": 30 },
    repos: [{ repo: "silicon-valley-mafia/TDrive", calls: 200, writes: 40 }, { repo: "silicon-valley-mafia/github-mcp", calls: 150, writes: 50 }],
    series: { unit: "day", points: [{ t: "2026-12-06", calls: 0, errors: 0, internal_gh: 0 }, { t: "2026-12-07", calls: 200, errors: 30, internal_gh: 3 }, { t: "2026-12-08", calls: 212, errors: 7, internal_gh: 0 }] },
    slowest: [{ at: "2026-12-08T10:22:01Z", tool: "git_push", repo: "o/r", ms: 65000 }],
    rate_low: { primary: { min: 600, limit: 5000, at: "2026-12-08T10" }, app: { min: 7000, limit: 7600, at: "2026-12-08T01" } } };
  await page.route("**/admin/api/usage**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(U) }));
  // Worker 0.35.0 (owner request 2026-12-09): usage lives on its own page; the settings page no longer shows it.
  step("settings page hides usage", !(await page.locator("#uout").isVisible()) && (await page.locator("#rows").isVisible()));
  await page.click("nav.tabs a[href='/admin/usage']");
  step("usage page opens with the same login", await until(async () => /\/admin\/usage$/.test(page.url()) && await page.locator("#app").isVisible() && !(await page.locator("#rows").isVisible())));
  step("usage dashboard draws (loads by itself on its page)", await until(async () => (await page.locator("#uout .uv-verdict").count()) === 1));
  step('no analytics token: quota setup hint remains visible', (await page.locator('#cfquota').innerText()).includes('Account Analytics:Read'));
  step("usage verdict in plain words", /412 tool calls .* 9% of them failed/.test(await page.locator("#uout .uv-verdict").innerText()));
  step("usage chart has bars", (await page.locator("#uout svg.uv-chart rect.uv-ok").count()) === 3);
  // gaAA01 usage review B1 (2026-12-15): a tap shows the bar's numbers under the chart (phones show no title tooltips)
  await page.locator("#uout svg.uv-chart g[data-tip]").last().click({ force: true });
  step("usage: tapping a bar shows its numbers", /calls, \d+ failed/.test(await page.locator("#uvtip").innerText()));
  step("usage: JSON download button ready", await page.locator("#ujson").isEnabled());
  step("usage tables folded", !(await page.locator("#uout details.uv-det table").first().isVisible()));
  await page.locator("#uout").scrollIntoViewIfNeeded();
  await page.locator("#uout").screenshot({ path: `${SHOTS}/08-usage-desktop.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const wide = await page.evaluate(() => { const e = document.getElementById("uout"); let w = null; for (const x of e.querySelectorAll("*")) { const r = x.getBoundingClientRect(); if (r.width && (!w || r.right > w.r)) w = { r: Math.round(r.right), d: x.tagName.toLowerCase() + "." + String(x.getAttribute("class") || "").replace(/ /g, ".") }; } return [e.scrollWidth, e.clientWidth, document.documentElement.scrollWidth, window.innerWidth, w ? "widest: " + w.d + " right=" + w.r : ""]; });
  step("usage fits a phone (no sideways scrolling)", wide[0] <= wide[1] + 1, wide.join(" "));
  const outs = await page.evaluate(() => { window.scrollTo(0, window.scrollY); const W = window.innerWidth, o = []; for (const x of document.querySelectorAll("body *")) { const r0 = x.getBoundingClientRect(), r = { right: r0.right + window.scrollX }; if (r.right <= W + 1) continue; let sc = false; for (let a = x.parentElement; a && a.id !== "app"; a = a.parentElement) { const ov = getComputedStyle(a).overflowX; if (ov !== "visible") { sc = true; break; } } if (sc) continue; if ([...x.children].some((c) => c.getBoundingClientRect().right + window.scrollX > W + 1)) continue; const p = x.closest("[id]"); o.push(x.tagName.toLowerCase() + (x.id ? "#" + x.id : "") + (x.getAttribute("class") ? "." + x.getAttribute("class").split(" ")[0] : "") + " in #" + (p ? p.id : "?") + " right=" + Math.round(r.right)); } for (const x of document.querySelectorAll("body *")) { if (getComputedStyle(x).overflowX !== "visible") continue; if (x.scrollWidth > x.clientWidth + 1 && x.clientWidth && ![...x.children].some((c) => c.scrollWidth > c.clientWidth + 1)) o.push("text overflow: " + x.tagName.toLowerCase() + (x.id ? "#" + x.id : "") + " " + x.scrollWidth + ">" + x.clientWidth + " '" + (x.textContent || "").trim().slice(0, 40) + "'"); } return o.slice(0, 12); });
  step("whole admin page fits a phone", wide[2] <= wide[3] + 1, `page ${wide[2]} px, screen ${wide[3]} px${outs.length ? "; sticking out: " + outs.join(", ") : ""}`);
  await page.locator("#uout").screenshot({ path: `${SHOTS}/09-usage-phone.png` });
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.unroute("**/admin/api/usage**");
  await page.click("nav.tabs a[href='/admin/connections']");
  step("tab back to the connections page", await until(async () => /\/admin\/connections$/.test(page.url()) && await page.locator("#rows").isVisible()));
  // 2026-12-15 page split (second pass, gaAA01 #3): every page loads with the same login, shows only its own sections
  for (const [v, el] of [["", "#smsg"], ["tokens", "#xmsg"], ["apps", "#acls"], ["commands", "#faon"], ["server", "#rsmsg"], ["maintenance", "#bmsg"]]) {
    await page.goto(base + "/admin" + (v ? "/" + v : ""));
    const okp = await until(async () => await page.locator("#app").isVisible() && await page.locator(el).first().evaluate((x) => !x.closest("section[hidden]")) && !(await page.locator("#rows").isVisible()));
    step(`page /admin${v ? "/" + v : ""} shows its own sections only`, okp);
  }
  await page.goto(base + "/admin/commands");
  step("App commands page fills after load (switch + finder)", await until(async () => (await page.locator("#faapp option").count()) >= 1));
  // admin Phase 1 D13 (review F5): switching App commands ON server-wide asks; Cancel unticks and sends no "set".
  if (!(await page.locator("#faon").isChecked())) {
    await page.locator("#faon").check();
    const faC = await cancelled(() => page.click("#fasave"), "/admin/api/fullapp", '"action":"set"');
    step("App commands ON asks; Cancel unticks and sends nothing", /Switch App commands ON/.test(faC.asked) && faC.sent.length === 0 && !(await page.locator("#faon").isChecked()), faC.asked + " | sent " + faC.sent.length);
  } else step("App commands ON asks; Cancel unticks and sends nothing", false, "switch was already on at the start");
  // chips + live count (second pass): type a policy, a deny chip appears and the count follows
  const fp = page.locator("#fapol tr[data-fc] [data-fp]").first();
  await fp.fill("3 -delete-*");
  await fp.dispatchEvent("input");
  step("App commands: chips + live count", await until(async () => (await page.locator("#fapol [data-fx='-delete-*']").count()) === 1 && / of \d+ commands allowed/.test(await page.locator("#fapol [data-fcnt]").first().innerText())),
    await page.locator("#fapol [data-fcnt]").first().innerText());
  await page.locator("#fapol [data-fx='-delete-*']").first().click();
  step("App commands: x removes the chip from the text", await until(async () => (await fp.inputValue()) === "3"));
  // field form from GitHub's REST description (second pass)
  await page.fill("#fawords", "create an issue");
  await page.click("#fafind");
  await page.waitForSelector("#farows button[data-fu='create-an-issue']", { timeout: 10000 });
  await page.click("#farows button[data-fu='create-an-issue']");
  step("App commands: Use builds a form with the body fields (title required)", await until(async () => (await page.locator("#farparams [data-fbf='title']").count()) === 1 && /title \*/.test(await page.locator("#farparams").innerText())));

  // Use the existing synthetic session throughout, including the classic escape hatch.
  const sessionId = async () => (await page.context().cookies()).find(c=>c.name==='gm_admin')?.value;
  const originalSession = await sessionId();
  for (const [width,height] of [[320,640],[390,844],[768,1024],[1024,1366],[1366,768],[1920,1080],[2560,1440]]) {
    await page.setViewportSize({width,height});
    for (const colorScheme of ['light','dark']) {
      await page.emulateMedia({colorScheme});
      const classic = await page.goto(base+'/admin');
      await page.getByText('Try the new admin page',{exact:true}).waitFor();
      await page.click('#uiSwitch');
      await page.click('#uiApply');
      await page.waitForURL(base+'/admin/next/home');
      const modern = await page.goto(base+'/admin/connections');
      await page.waitForURL(base+'/admin/next/agents');
      const clean = async () => {
        const html = await page.content();
        return ![...KEYS,MASTER,PASSCODE,RUNNER_KEY].some(value=>html.includes(value));
      };
      const ok = !classic.request().redirectedFrom() &&
        (await modern.request().redirectedFrom().response()).status()===302 && await clean();
      await page.getByText('Back to classic',{exact:true}).click();
      await page.waitForURL(base+'/admin/classic');
      await page.click('nav.tabs a[href="/admin/classic/server"]');
      await page.selectOption('#uiChoice',{label:'classic'});
      await page.click('#uiSettings');
      await page.click('#uiApply');
      await page.waitForSelector('#uiSwitch:text-is("Make new the default")');
      step(`Classic switch and return ${width}x${height} ${colorScheme}`,ok && !!originalSession &&
        originalSession===await sessionId() && await clean());
    }
  }
  // Log out: back to the login box.
  loggedIn = false; // the reload after logout answers 401 by design
  await page.click("#out");
  step("log out shows the login box", await until(async () => await page.locator("#login").isVisible() && !(await page.locator("#app").isVisible())));
} catch (e) {
  step("no exception in the browser run", false, String((e && e.message) || e));
  await shot("99-failure").catch(() => {});
}
step("no page or console errors", errors.length === 0, errors.slice(0, 5).join(" / "));
await browser.close();
server.close();
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
