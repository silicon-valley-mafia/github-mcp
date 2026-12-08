// #154 (owner request 2026-12-08): list fields on the admin page are pick-or-type. The text box stays the source of
// truth; the picker edits the text. Choices come from GET /admin/api/suggest (session only).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { sha256hex, _resetSuggestCache } from "../src/admin.js";
import { pickList, pickToggle, PICK_FIELDS, PICK_STATIC, PRESET_FIELDS } from "../src/admin-status.js";
import { parseWorkflowWrites, parseExtraTokens } from "../src/profiles.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
let gh = [];
let ghStatus = 200;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith("https://api.github.com/user/repos")) {
    gh.push({ u, auth: (init.headers || {}).authorization });
    if (ghStatus !== 200) return new Response("{}", { status: ghStatus });
    const page = Number(new URL(u).searchParams.get("page"));
    const n = page === 1 ? 100 : 7; // 107 repositories over two pages
    return new Response(JSON.stringify(Array.from({ length: n }, (_, i) => ({ full_name: `${i % 2 ? "me" : "org"}/r${page}-${i}` }))), { status: 200 });
  }
  return new Response(null, { status: 204 });
};
const setup = () => { _resetMemory(); _resetSettings(); _resetSuggestCache(); gh = []; ghStatus = 200;
  return { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", STATE: kv() }; };
const ctx = { waitUntil() {} };
async function call(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
async function loggedIn(env) {
  await call(env, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  return (lg.r.headers.get("set-cookie") || "").split(";")[0];
}

test("pickList: commas and new lines, trimmed, no empties, no duplicates, order kept", () => {
  assert.deepEqual(pickList(" a, b,,c\nd , a "), ["a", "b", "c", "d"]);
  assert.deepEqual(pickList(""), []);
  assert.deepEqual(pickList(null), []);
});

test("pickToggle: add, remove, exclusive values stand alone", () => {
  assert.equal(pickToggle("", "me/a"), "me/a");
  assert.equal(pickToggle("me/a", "me/b"), "me/a, me/b");
  assert.equal(pickToggle("me/a, me/b", "me/a"), "me/b", "clicking a chosen one removes it");
  assert.equal(pickToggle("me/a,  me/a ,", "x"), "me/a, x", "typed duplicates and blanks are tidied");
  const ex = PICK_FIELDS.workflow_writes.exclusive;
  assert.equal(pickToggle("me/a, !me/b", "on", ex), "on", "on replaces a list");
  assert.equal(pickToggle("on", "!me/prod", ex), "!me/prod", "an entry replaces on/off");
  assert.equal(pickToggle("off", "off", ex), "", "clicking the chosen one clears it (empty = off on save)");
  const et = PICK_FIELDS.extra_tokens.exclusive;
  assert.equal(pickToggle("friend", "none", et), "none");
  assert.equal(pickToggle("all", "friend", et), "friend");
});

test("what the picker produces is valid for the saving checks", () => {
  for (const v of ["on", "off", pickToggle("", "me/a"), pickToggle("me/*", "!me/prod", PICK_FIELDS.workflow_writes.exclusive)]) assert.notEqual(parseWorkflowWrites(v), undefined, v);
  for (const v of ["default", "all", "none", pickToggle("friend", "work", PICK_FIELDS.extra_tokens.exclusive)]) assert.notEqual(parseExtraTokens(v), undefined, v);
  for (const r of PICK_STATIC.api) assert.match(r, /^\S+\s+\S/, "API rule shape METHOD PATH");
  for (const k of Object.keys(PICK_FIELDS)) assert.ok(PRESET_FIELDS.includes(k), `${k} is a real profile list field`);
});

test("GET /admin/api/suggest: session only; repos (owners first), tools, extra-token names, static choices; cached", async () => {
  const env = setup();
  env.STATE.m.set("tools", JSON.stringify({ hash: "h", tools: [{ name: "patch_text" }, { name: "get_me" }, { name: "patch_text" }, {}], at: 1 }));
  const cookie = await loggedIn(env);
  assert.equal((await call(env, "/admin/api/suggest", { method: "GET" })).r.status, 401, "no session");
  const { r, d } = await call(env, "/admin/api/suggest", { method: "GET", cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(d.repos.slice(0, 2).sort(), ["me/*", "org/*"]);
  assert.equal(d.repos.length, 2 + 107, "both pages");
  assert.ok(d.workflows.includes("me/r1-1") && d.workflows.includes("!me/r1-1"));
  assert.deepEqual(d.tools, ["get_me", "patch_text"]);
  assert.deepEqual(d.tokens, []);
  assert.deepEqual(d.branches, PICK_STATIC.branches);
  assert.equal(d.repos_error, null);
  assert.equal(gh[0].auth, "Bearer pat");
  assert.ok(!JSON.stringify(d).includes("pat\""), "no token in the reply");
  const before = gh.length;
  await call(env, "/admin/api/suggest", { method: "GET", cookie });
  assert.equal(gh.length, before, "second call within 5 min uses the cache");
});

test("GitHub error -> empty repo list + a reason; the page still works", async () => {
  const env = setup();
  ghStatus = 401;
  const cookie = await loggedIn(env);
  const { r, d } = await call(env, "/admin/api/suggest", { method: "GET", cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(d.repos, []);
  assert.match(d.repos_error, /HTTP 401/);
});

test("page: picker code is in the script, parses, and the injected helpers behave like the module", async () => {
  const env = setup();
  await loggedIn(env);
  const html = await (await worker.fetch(new Request("https://x.workers.dev/admin"), env, ctx)).text();
  const js = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(js));
  for (const s of ["function pickToggle", "function pickList", "/admin/api/suggest", "pkSync(box)", "data-pkv", "data-pkx"]) assert.ok(js.includes(s), s);
  assert.ok(!/ style="/.test(html), "no inline style attributes (CSP)");
  const fns = new Function(js.match(/function pickList[\s\S]*?\n\}/)[0] + "\n" + js.match(/function pickToggle[\s\S]*?\n\}/)[0] + "\nreturn {pickList, pickToggle};")();
  assert.equal(fns.pickToggle("me/a", "on", ["on", "off"]), "on");
  assert.deepEqual(fns.pickList("a,b\nc"), ["a", "b", "c"]);
});
