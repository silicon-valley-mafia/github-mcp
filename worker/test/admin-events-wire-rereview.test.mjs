// Weekly admin-event files: gaOA01's re-review of 0aa20e51 (PR #435).
//   R1  a change on the token page counts AT ONCE: the newest copy (the lock object's, not a lagging KV read) is
//       asked before a token is used, after an App signed in and right before every write; when that copy cannot
//       be asked, no token is used.
//   R2  every cached App token of an identity goes when the identity may not be used any more; the cache is
//       bounded; a name that left the token page is not repeated; "Contents: read" for a read token.
//   R3  each line is scrubbed right before it is written (events queued by an older version).
//   R4  who applied settings is one of a few known labels, never the caller's words.
//   R5  one time format in the viewer and its cursor; the last result is built from known fields; tunnel hosts
//       without https://, credentials that are not strings, "Basic" in any case.
//   R6  a repeated id on lines with different times keeps all lines; ties are ordered and paged by id.
// Sentinels are inert test values, never real secrets.
import { parseWeek, planFlush } from "../src/admin-events.js";
import { APP_CACHE_MAX } from "../src/admin-events-io.js";
import { settingsSource } from "../src/admin.js";
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash } from "node:crypto";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex } from "../src/admin.js";
import { EVENTS_CFG_KEY, queueEvents, eventsIdle, _resetEventsMemory } from "../src/admin-events-routes.js";
import { AuthGuard } from "../src/auth-guard.js";
import { scrubEvent, outboxAdd, REDACTED } from "../src/admin-events.js";
import { resolveIdentity, inScope } from "../src/admin-events-io.js";
import { inScope as runnerInScope } from "../../runner/extra-tokens.mjs";
import { sealToken } from "../src/extra-tokens.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const PAT = "main-pat-value-that-must-never-leak", EXTRA = "extra-pat-value-0123456789", REPO = "owner1/config";
const ctx = { waitUntil() {} };
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
async function raw(env, path, { method = "POST", body, cookie } = {}) {
  const h = {};
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await r.clone().text();
  let d = null; try { d = JSON.parse(text); } catch {}
  return { s: r.status, d, text };
}
async function setup() {
  _resetMemory(); _resetEventsMemory();
  const STATE = kv();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: PAT, STATE, AUTH_GUARD: guard(STATE), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off" };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  await eventsIdle();
  return { env, cookie: (lg.headers.get("set-cookie") || "").split(";")[0] };
}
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
const outboxOf = (env) => JSON.parse(Q(env));
const save = (env, cookie, identity = "main") => raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: REPO, branch: "main", identity }, cookie });
const flush = (env, cookie) => raw(env, "/admin/api/events", { body: { action: "flush" }, cookie });
const timer = async (env, cookie, minutes) => { await raw(env, "/admin/api/timer", { body: { minutes }, cookie }); await eventsIdle(); };

// One repo, one branch, the contents API + App sign-in (installation 77 on the account "Owner1").
function github() {
  const g = { files: new Map(), calls: [], auth: [], bodies: [], n: 0 };
  const res = (code, obj) => new Response(obj === null ? null : JSON.stringify(obj), { status: code, headers: { "content-type": "application/json" } });
  g.fetch = async (u, init = {}) => {
    const url = new URL(String(u));
    const method = init.method || "GET";
    const hdr = new Headers(init.headers || {});
    if (url.hostname !== "api.github.com") return res(404, {});
    g.calls.push(`${method} ${url.pathname}`);
    g.auth.push(hdr.get("authorization") || "");
    const p = decodeURIComponent(url.pathname);
    if (p === `/repos/${REPO}/installation`) return res(200, { id: 77, account: { login: "Owner1" } });
    if (p === "/app/installations/77/access_tokens" && method === "POST") { g.bodies.push(JSON.parse(init.body)); return res(201, { token: `ghs_installationtoken${g.bodies.length}x0123456789abcdef`, expires_at: new Date(Date.now() + 3600000).toISOString() }); }
    if (p === `/repos/${REPO}/branches/main`) return res(200, { name: "main" });
    if (p === `/repos/${REPO}`) return res(200, { full_name: REPO });
    const pre = `/repos/${REPO}/contents/`;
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
  g.mints = () => g.calls.filter((c) => /access_tokens/.test(c)).length;
  return g;
}
const realFetch = globalThis.fetch;
test.beforeEach(() => { globalThis.fetch = async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
// the token page as stored: [{ name, secret, app?, scope?, approved?, use?, added_at? }]
const page = async (list, version = 1) => JSON.stringify({ version, tokens: await Promise.all(list.map(async (t) => ({ name: t.name, ...(t.app ? { kind: "app", app_id: t.app } : {}), ...(await sealToken(RUNNER_KEY, t.secret)),
  ...(t.scope ? { scope: t.scope } : {}), ...(t.approved ? { approved: t.approved } : {}), ...(t.use ? { use: t.use } : {}), added_at: t.added_at || "2026-12-01T00:00:00Z" }))) });

// ---------------------------------------------------------------- B1


const obj = (env, body) => env.AUTH_GUARD.get().fetch("https://auth-guard/", { method: "POST", body: JSON.stringify(body) }).then((r) => r.json());
const puts = (g) => g.calls.filter((c) => c.startsWith("PUT ")).length;
const APPROVED = { 77: { account: "owner1" } };
const TUNNEL = "https://quick-brown-fox-jumps.trycloudflare.com";

// ---------------------------------------------------------------- R1

test("R1: the lock object's newer copy of the token page wins over a lagging KV read (token removed / list made smaller)", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }]));
  assert.equal((await save(env, cookie, "cfgbot")).s, 200);
  await eventsIdle();
  const before = Q(env);
  // the owner narrows the token; the save reached the object, but this edge's KV still shows the old page
  await obj(env, { op: "doc_put", name: "extra_tokens", text: await page([{ name: "cfgbot", secret: EXTRA, scope: ["friend/*"] }], 2) });
  const f = await flush(env, cookie);
  assert.equal(f.s, 403, f.text);
  assert.deepEqual(g.calls, [], "the old token was not used at all");
  assert.equal(Q(env), before);
  // ... and removed: same thing
  await obj(env, { op: "doc_put", name: "extra_tokens", text: await page([], 3) });
  const f2 = await flush(env, cookie);
  assert.equal(f2.s, 502, f2.text);
  assert.deepEqual(g.calls, []);
  assert.equal((await raw(env, "/admin/api/events?path=events/2026/W51.jsonl", { method: "GET", cookie })).s, 502);
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.deepEqual(list.d.identities, ["main"], "the list of names comes from the newest copy too");
  assert.deepEqual(g.calls, []);
});

test("R1: when the newest copy cannot be asked, no token of the token page is used (the main token still works)", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }]));
  assert.equal((await save(env, cookie, "cfgbot")).s, 200);
  await eventsIdle();
  const before = Q(env);
  const real = env.AUTH_GUARD.get;
  env.AUTH_GUARD.get = () => { const s = real(); return { fetch: (u, init) => (JSON.parse(init.body).op === "doc_get" && JSON.parse(init.body).name === "extra_tokens" ? Promise.reject(new Error("down")) : s.fetch(u, init)) }; };
  const f = await flush(env, cookie);
  assert.equal(f.s, 502, f.text);
  assert.match(f.d.error, /could not be read or checked/);
  assert.equal(f.text.includes("cfgbot"), false);
  assert.deepEqual(g.calls, []);
  assert.equal(Q(env), before);
  env.AUTH_GUARD.get = real;
  assert.equal((await flush(env, cookie)).s, 200, "back again: the same flush works");
});

test("R1: a token taken away while a flush is running stops the flush BEFORE the write; the events stay", async () => {
  const { env, cookie } = await setup();
  const g = github();
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }]));
  assert.equal((await save(env, cookie, "cfgbot")).s, 200);
  await eventsIdle();
  const before = Q(env);
  let n = 0;
  // the flush has its token and reads the week file; at that moment the owner removes the token
  globalThis.fetch = async (u, init = {}) => { if (!init.method || init.method === "GET") { n += 1; env.STATE.m.set("extra_tokens", await page([], 2)); } return g.fetch(u, init); };
  const f = await flush(env, cookie);
  assert.ok(n > 0);
  assert.equal(puts(g), 0, "nothing was written");
  assert.notEqual(f.s, 200);
  assert.match(f.d.error, /changed or removed on the token page/);
  assert.equal(f.text.includes(EXTRA), false);
  assert.equal(Q(env), before, "every event is still waiting");
  // the same with a smaller repository list instead of a removal, and with the change seen only by the object
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }], 3));
  globalThis.fetch = async (u, init = {}) => { if (!init.method || init.method === "GET") await obj(env, { op: "doc_put", name: "extra_tokens", text: await page([{ name: "cfgbot", secret: EXTRA, scope: ["friend/*"] }], 4) }); return g.fetch(u, init); };
  await timer(env, cookie, 5);
  const f2 = await flush(env, cookie);
  assert.equal(puts(g), 0);
  assert.match(f2.d.error, /changed or removed on the token page/);
  // an unrelated save of the token page (another token added) does NOT stop a flush
  await obj(env, { op: "doc_put", name: "extra_tokens", gone: false, text: await page([{ name: "cfgbot", secret: EXTRA }], 5) });
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }], 5));
  globalThis.fetch = async (u, init = {}) => { if (!init.method || init.method === "GET") env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }, { name: "other", secret: "other-pat-000000000000" }], 6)); return g.fetch(u, init); };
  await obj(env, { op: "doc_put", name: "extra_tokens", text: "x".repeat(1600000) }); // too big for the object: it forgets its copy, KV counts
  const f3 = await flush(env, cookie);
  assert.equal(f3.s, 200, f3.text);
  assert.ok(puts(g) > 0);
});

test("R1: an approval taken back while the App signs in: the fresh token is neither used nor kept", async () => {
  const { env, cookie } = await setup();
  const g = github();
  env.STATE.m.set("extra_tokens", await page([{ name: "histapp", secret: PEM, app: "12345", approved: APPROVED }]));
  assert.equal((await save(env, cookie, "histapp")).s, 200);
  await eventsIdle();
  const before = Q(env);
  globalThis.fetch = async (u, init = {}) => { if (/access_tokens/.test(String(u))) env.STATE.m.set("extra_tokens", await page([{ name: "histapp", secret: PEM, app: "12345", approved: {} }], 2)); return g.fetch(u, init); };
  const f = await flush(env, cookie);
  assert.equal(f.s, 403, f.text);
  assert.equal(g.mints(), 1);
  assert.equal(g.auth.some((a) => /ghs_/.test(a)), false, "the token GitHub gave was never sent anywhere");
  assert.equal(puts(g), 0);
  assert.equal(Q(env), before);
  // approved again: a NEW sign-in is made (nothing was cached from the refused one)
  globalThis.fetch = g.fetch;
  env.STATE.m.set("extra_tokens", await page([{ name: "histapp", secret: PEM, app: "12345", approved: APPROVED }], 3));
  assert.equal((await flush(env, cookie)).s, 200);
  assert.equal(g.mints(), 2);
});

// ---------------------------------------------------------------- R2

test("R2: a refusal drops every cached token of that identity (all repositories, all permissions); the cache is bounded", async () => {
  const g = github();
  const cache = new Map();
  const deps = { fetch: async (u, init) => { const p = new URL(String(u)).pathname; if (/\/installation$/.test(p)) return new Response(JSON.stringify({ id: 77, account: { login: "Owner1" } }), { status: 200 }); return g.fetch(u, init); }, now: () => Date.now() };
  const rec = (over = {}) => ({ kind: "app", app_id: "12345", key: "k", scope: [], approved: [{ id: "77", account: "owner1" }], rev: "r1", ...over });
  const run = (name, repo, r, permission = "write") => resolveIdentity({}, name, repo, deps, { cache, permission, appJwt: async () => "jwt", loadToken: async () => r });
  for (const repo of [REPO, "owner1/other"]) for (const perm of ["read", "write"]) assert.equal(typeof (await run("histapp", repo, rec(), perm)).token, "string");
  assert.equal(typeof (await run("second", REPO, rec())).token, "string");
  assert.equal(cache.size, 5);
  const no = await run("histapp", REPO, rec({ scope: ["elsewhere/*"] }));
  assert.equal(no.status, 403);
  assert.deepEqual([...cache.keys()].map((k) => k.split("|")[0]), ["second"], "only the other identity's token is left");
  // approvals emptied: the same
  await run("second", "owner1/other", rec());
  assert.equal((await run("second", REPO, rec({ approved: [] }))).status, 403);
  assert.equal(cache.size, 0);
  // gone from the token page, or unreadable: the same
  await run("histapp", REPO, rec());
  assert.equal((await run("histapp", REPO, null)).gone, true);
  assert.equal(cache.size, 0);
  await run("histapp", REPO, rec());
  const bad = await resolveIdentity({}, "histapp", REPO, deps, { cache, appJwt: async () => "jwt", loadToken: async () => { throw new Error("x"); } });
  assert.equal(bad.unreadable, true);
  assert.equal(cache.size, 0);
  // a new revision drops the old revision's tokens for every repository and permission
  await run("histapp", REPO, rec()); await run("histapp", "owner1/other", rec(), "read");
  await run("histapp", REPO, rec({ rev: "r2" }));
  assert.deepEqual([...cache.keys()].map((k) => k.split("|")[4]), ["r2"]);
  // bounded
  for (let i = 0; i < APP_CACHE_MAX + 15; i += 1) await run(`n${i}`, REPO, rec());
  assert.equal(cache.size, APP_CACHE_MAX);
  assert.ok(cache.has([...cache.keys()].pop()) && [...cache.keys()].pop().startsWith(`n${APP_CACHE_MAX + 14}|`), "the newest are kept");
});

test("R2: an identity that left the token page is not named in any answer; a read sign-in refused with 422 asks for 'Contents: read'", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const NAME = "sentinel-gone-name-zz";
  env.STATE.m.set("extra_tokens", await page([{ name: NAME, secret: EXTRA }]));
  assert.equal((await save(env, cookie, NAME)).s, 200);
  await eventsIdle();
  env.STATE.m.set("extra_tokens", await page([], 2));
  const f = await flush(env, cookie);
  assert.equal(f.s, 502);
  assert.equal(f.text.includes(NAME), false, f.text);
  assert.match(f.d.error, /not on the token page any more/);
  const v = await raw(env, "/admin/api/events?path=events/2026/W51.jsonl", { method: "GET", cookie });
  assert.equal(v.s, 502); assert.equal(v.text.includes(NAME), false);
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(list.s, 200);
  assert.match(list.d.weeks_error, /not on the token page any more/);
  assert.equal(JSON.stringify({ ...list.d, cfg: null }).includes(NAME), false, "only the saved settings still show the name");
  assert.equal(list.d.last.error.includes(NAME), false);
  // 422 wording
  const deps = { now: () => Date.now(), fetch: async (u, init = {}) => (/access_tokens/.test(String(u)) ? new Response(JSON.stringify({ message: "x" }), { status: 422 }) : g.fetch(u, init)) };
  const h = (permission) => ({ cache: new Map(), permission, appJwt: async () => "jwt", loadToken: async () => ({ kind: "app", app_id: "1", key: "k" }) });
  const r = await resolveIdentity({}, "histapp", REPO, deps, h("read"));
  assert.match(r.error, /"Contents: read" on/);
  const w = await resolveIdentity({}, "histapp", REPO, deps, h("write"));
  assert.match(w.error, /"Contents: read and write" on/);
});

// ---------------------------------------------------------------- R3

test("R3: a line is scrubbed right before it is written, also when the queue holds text from an older version", async () => {
  const OLD = `runner at blue-fox-run-fast.trycloudflare.com/mcp {"token":123456789012} authorization: basic c2VudGluZWw6b3BhcXVlMTIz`;
  const plan = planFlush({ seq: 2, dropped: 0, items: [{ seq: 1, at: "2026-12-16T10:00:00.000Z", text: OLD, id: "evt_old_0001" }, { seq: 2, at: "2026-12-16T10:00:01.000Z", text: "plain text stays" }] }, {});
  const lines = plan.flatMap((f) => f.append);
  assert.equal(lines.length, 2);
  for (const leak of ["trycloudflare", "123456789012", "c2VudGluZWw6b3BhcXVlMTIz"]) assert.equal(lines.join("\n").includes(leak), false, leak);
  assert.equal(JSON.parse(lines[1]).text, "plain text stays");
  // end to end: the stored queue is given such an item directly (as an older version left it); the file bytes are clean
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const st = env.AUTH_GUARD.storage.get("ev");
  st.items[0].text = OLD;
  const f = await flush(env, cookie);
  assert.equal(f.s, 200, f.text);
  const bytes = [...g.files.values()].map((x) => x.text).join("\n");
  assert.ok(bytes.length > 0);
  for (const leak of ["trycloudflare", "123456789012", "c2VudGluZWw6b3BhcXVlMTIz"]) assert.equal(bytes.includes(leak), false, leak);
  assert.ok(bytes.includes(REDACTED));
});

// ---------------------------------------------------------------- R4

test("R4: who applied settings is a known label; anything else becomes 'workflow (other)' - in the log, the stored settings and the queue", async () => {
  for (const ok of ["admin page", "workflow", "deploy", "worker-settings workflow", "layout test", "layout test restore", "restore latest", "restore save:before-move_1", `restore commit:${"a".repeat(40)}`]) assert.equal(settingsSource(ok), ok);
  for (const no of ["", null, 5, "Deploy", "deploy ", "x".repeat(500), "restore save:../x", "restore commit:abc", "restore save:a b", `run ${TUNNEL}`, "ops: apply Worker settings (run 123)", "test"]) assert.equal(settingsSource(no === "deploy " ? "deployx" : no), "workflow (other)", String(no));
  assert.equal(settingsSource(" deploy "), "deploy");
  const { env } = await setup();
  const send = (source) => worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "settings", values: {}, ...(source === undefined ? {} : { source }) }) }), env, ctx);
  const SENT = "harmless looking words 4f9a1c7e sentinel";
  assert.equal((await send(SENT)).status, 200);
  await eventsIdle();
  assert.match(JSON.parse(env.STATE.m.get("admin")).log[0].what, /^settings applied \(workflow \(other\)\): /);
  assert.equal(JSON.parse(env.STATE.m.get("settings")).source, "workflow (other)");
  for (const [k, v] of env.STATE.m) assert.equal(String(v).includes("4f9a1c7e"), false, k);
  assert.equal(QA(env).includes("4f9a1c7e"), false);
  assert.equal((await send("deploy")).status, 200);
  await eventsIdle();
  assert.match(JSON.parse(env.STATE.m.get("admin")).log[0].what, /^settings applied \(deploy\): /);
  assert.equal(JSON.parse(env.STATE.m.get("settings")).source, "deploy");
  assert.equal((await send(undefined)).status, 200);
  assert.equal(JSON.parse(env.STATE.m.get("settings")).source, "workflow");
});

// ---------------------------------------------------------------- R5

test("R5: scrubEvent - tunnel hosts without https://, credentials that are not strings, Basic in any case; plain words stay", () => {
  const gone = [
    ["runner at blue-fox-run-fast.trycloudflare.com/mcp ok", "blue-fox"],
    ["runner at HTTPS://Blue-Fox-run-fast.TryCloudflare.com:8443/mcp?x=1 ok", "Blue-Fox"],
    ['{"token":123456789012,"name":"keep"}', "123456789012"],
    ['{"secret":{"a":"inner-sentinel-1"},"password":["inner-sentinel-2"],"key":true}', "inner-sentinel"],
    ["{token: 123456789012, name: 1}", "123456789012"],
    ["authorization: basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["AUTHORIZATION: BASIC dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["sent BASIC dXNlcjpwYXNzd29yZDEyMw== to it", "dXNlcjpwYXNzd29yZDEyMw"],
    ["sent bAsIc dXNlcjpwYXNzd29yZDEyMw== to it", "dXNlcjpwYXNzd29yZDEyMw"],
  ];
  for (const [text, leak] of gone) { const out = scrubEvent(text); assert.equal(out.includes(leak), false, out); assert.ok(out.includes(REDACTED)); assert.equal(scrubEvent(out), out, "scrubbing twice changes nothing more"); }
  assert.ok(scrubEvent('{"token":1234,"name":"keep"}').includes('"name":"keep"'));
  for (const same of ["basic settings were restored today", "Basic authentication is switched off now", "login mode: basic passwordless1 thing", "token = spaced out, password : colon, secret- dash",
    "the trycloudflare.com tunnel is down", "settings applied (deploy): AUDIT=off", "commit 0123456789abcdef0123456789abcdef01234567 key rotation done", "list: a, key: none given"]) assert.equal(scrubEvent(same), same);
});

test("R5: the viewer gives every time in one form, takes only its own cursor, and the last result holds known fields only", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const P = "events/2026/W51.jsonl";
  g.files.set(P, { text: [
    '{"at":"2026-12-16T10:00:00+00:00","text":"a","seq":1}',
    '{"at":"Wed, 16 Dec 2026 11:00:00 GMT","text":"b","seq":2}',
    '{"at":"2026-12-16T12:00:00.000Z","text":"c","seq":3}',
  ].join("\n") + "\n" });
  const one = await raw(env, `/admin/api/events?path=${P}&limit=2`, { method: "GET", cookie });
  assert.equal(one.s, 200, one.text);
  assert.deepEqual(one.d.events.map((e) => e.at), ["2026-12-16T12:00:00.000Z", "2026-12-16T11:00:00.000Z"]);
  assert.equal(one.d.next, "2026-12-16T11:00:00.000Z|2");
  for (const e of one.d.events) assert.deepEqual(Object.keys(e), ["at", "text", "seq"]);
  const two = await raw(env, `/admin/api/events?path=${P}&limit=2&before=${encodeURIComponent(one.d.next)}`, { method: "GET", cookie });
  assert.deepEqual(two.d.events.map((e) => [e.at, e.seq]), [["2026-12-16T10:00:00.000Z", 1]]);
  for (const bad of ["x", "2026-12-16T11:00:00.000Z|x", "2026-12-16T11:00:00.000Z|2|bad id!", "2026-12-16T11:00:00.000Z|2|evt_aaaaaa|more", `${"9".repeat(60)}`]) {
    const r = await raw(env, `/admin/api/events?path=${P}&before=${encodeURIComponent(bad)}`, { method: "GET", cookie });
    assert.equal(r.s, 400, bad);
  }
  // the last result, as stored by whatever version: only known fields come out, each in its own form
  const st = env.AUTH_GUARD.storage.get("ev");
  st.last = { at: "Wed, 16 Dec 2026 11:00:00 GMT", ms: 5, by: "<b>x</b>", dest: "sentinel-dest", ok: "yes", wrote: ["events/2026/W51.jsonl", "../../etc/x", 7, "events/2026/W51.jsonl?x"], error: `failed at ${TUNNEL}/x`, extra: "sentinel-extra" };
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.deepEqual(Object.keys(list.d.last), ["at", "by", "ok", "wrote", "error"]);
  assert.deepEqual(list.d.last, { at: "2026-12-16T11:00:00.000Z", by: "page", ok: false, wrote: ["events/2026/W51.jsonl"], error: list.d.last.error });
  assert.equal(list.text.includes("sentinel-"), false);
  assert.equal(list.d.last.error.includes("trycloudflare"), false);
  st.last = { at: "not a time", ok: true, by: "cron" };
  assert.deepEqual((await raw(env, "/admin/api/events", { method: "GET", cookie })).d.last, { at: null, by: "cron", ok: true, wrote: [], error: null });
});

// ---------------------------------------------------------------- R6

test("R6: a repeated id on lines with different times keeps every line; the same id AND time is one event", () => {
  const text = [
    '{"at":"2026-12-16T10:00:00.000Z","text":"first","seq":1,"id":"evt_same_0001"}',
    '{"at":"2026-12-16T10:00:05.000Z","text":"second, other time","seq":2,"id":"evt_same_0001"}',
    '{"at":"2026-12-16T10:00:05.000Z","text":"second again","seq":2,"id":"evt_same_0001"}',
    '{"at":"2026-12-16T10:00:07.000Z","text":"old style","seq":3}',
  ].join("\n");
  const p = parseWeek(text);
  assert.deepEqual(p.events.map((e) => e.text), ["old style", "second, other time", "first"]);
  assert.equal(p.total, 3);
  // writing: an event whose id AND time are in the file is not appended again; the same id at another time is
  const plan = planFlush({ seq: 9, dropped: 0, items: [
    { seq: 1, at: "2026-12-16T10:00:00.000Z", text: "first", id: "evt_same_0001" },
    { seq: 8, at: "2026-12-16T10:00:09.000Z", text: "third", id: "evt_same_0001" },
  ] }, { "events/2026/W51.jsonl": text + "\n" });
  assert.deepEqual(plan.flatMap((f) => f.append).map((l) => JSON.parse(l).text), ["third"]);
});

test("R6: events with the same time and seq are ordered by id and each is on exactly one page, whatever the page size", () => {
  const at = "2026-12-16T10:00:00.000Z";
  const ids = ["evt_tie_000c", "evt_tie_000a", "evt_tie_000e", "evt_tie_000b", "evt_tie_000d"];
  const lines = ids.map((id) => JSON.stringify({ at, text: id, seq: 4, id }));
  lines.push(JSON.stringify({ at, text: "noid", seq: 4 }), JSON.stringify({ at: "2026-12-16T09:00:00.000Z", text: "older", seq: 9, id: "evt_older_01" }), JSON.stringify({ at: "2026-12-16T11:00:00.000Z", text: "newer", seq: 1 }));
  const want = ["newer", "evt_tie_000e", "evt_tie_000d", "evt_tie_000c", "evt_tie_000b", "evt_tie_000a", "noid", "older"];
  for (const order of [lines, [...lines].reverse()]) {
    const text = order.join("\n");
    assert.deepEqual(parseWeek(text).events.map((e) => e.text), want, "the order does not depend on the order in the file");
    for (const limit of [1, 2, 3, 7]) {
      const got = [];
      let before;
      for (let i = 0; i < 20; i += 1) {
        const p = parseWeek(text, { limit, before, canonical: true });
        got.push(...p.events.map((e) => e.text));
        if (!p.more) break;
        before = p.next;
      }
      assert.deepEqual(got, want, `limit ${limit}`);
    }
  }
  assert.equal(parseWeek(lines.join("\n"), { limit: 2 }).next, `${at}|4|evt_tie_000e`);
  // the older cursor form still works
  assert.deepEqual(parseWeek(lines.join("\n"), { before: `${at}|4` }).events.map((e) => e.text), ["older"]);
});
