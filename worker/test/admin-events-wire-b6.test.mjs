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
    if (p === `/repos/${REPO}`) return res(200, { full_name: REPO, private:true });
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
test.beforeEach(() => { globalThis.fetch = async u => String(u)===`https://api.github.com/repos/${REPO}` ? Response.json({private:true}) : new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
// the token page as stored: [{ name, secret, app?, scope?, approved?, use?, added_at? }]
const page = async (list, version = 1) => JSON.stringify({ version, tokens: await Promise.all(list.map(async (t) => ({ name: t.name, ...(t.app ? { kind: "app", app_id: t.app } : {}), ...(await sealToken(RUNNER_KEY, t.secret)),
  ...(t.scope ? { scope: t.scope } : {}), ...(t.approved ? { approved: t.approved } : {}), ...(t.use ? { use: t.use } : {}), added_at: t.added_at || "2026-12-01T00:00:00Z" }))) });

// ---------------------------------------------------------------- B1


// B6 (gaOA01 review of PR #435): when the auto-off timer has run out, the page goes off under the sign-in lock,
// but the call to GitHub that starts the clean-up workflow is made AFTER the lock was given back. And a GET of the
// event files checks the login against the newest admin doc, not a KV copy that may lag.
const obj = (env, body) => env.AUTH_GUARD.get().fetch("https://auth-guard/", { method: "POST", body: JSON.stringify(body) }).then((r) => r.json());
const lockFree = async (env) => { const got = await obj(env, { op: "lock", name: "state", wait_ms: 1 }); if (got && got.token) await obj(env, { op: "unlock", name: "state", token: got.token }); return !!(got && got.token); };

test("B6: an expired timer switches the page off under the lock; the clean-up call to GitHub runs after the lock is free", async () => {
  const { env, cookie } = await setup();
  const doc = JSON.parse(env.STATE.m.get("admin"));
  doc.expires_at = new Date(Date.now() - 1000).toISOString();
  env.STATE.m.set("admin", JSON.stringify(doc));
  await obj(env, { op: "doc_put", name: "admin", text: JSON.stringify(doc) });
  const seen = [];
  globalThis.fetch = async (u) => { if (/\/dispatches$/.test(String(u))) { seen.push(await lockFree(env)); return new Response(null, { status: 204 }); } return new Response("{}", { status: 404 }); };
  const r = await raw(env, "/admin/api/timer", { body: { minutes: 5 }, cookie });
  assert.equal(r.s, 404, "the page is off: it looks like a missing route");
  assert.equal(env.STATE.m.has("admin"), false);
  assert.deepEqual(seen, [true], "one clean-up call, made while the sign-in lock was free");
  assert.equal(env.STATE.m.has("admin_cleanup"), false, "the call worked, the mark is gone");
  assert.equal(await lockFree(env), true);
});

test("B6: when GitHub hangs on the clean-up call, sign-in and saves of others are not held up; the mark stays for the cron", async () => {
  const { env, cookie } = await setup();
  const doc = JSON.parse(env.STATE.m.get("admin"));
  doc.expires_at = new Date(Date.now() - 1000).toISOString();
  env.STATE.m.set("admin", JSON.stringify(doc));
  await obj(env, { op: "doc_put", name: "admin", text: JSON.stringify(doc) });
  let release; const hang = new Promise((res) => { release = res; });
  let started; const began = new Promise((res) => { started = res; });
  globalThis.fetch = async (u) => { if (/\/dispatches$/.test(String(u))) { started(); await hang; return new Response(null, { status: 500 }); } return new Response("{}", { status: 404 }); };
  const first = raw(env, "/admin/api/timer", { body: { minutes: 5 }, cookie });
  await began;
  assert.equal(await lockFree(env), true, "GitHub has not answered yet and the lock is free");
  const t0 = Date.now();
  const other = await raw(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  assert.ok(Date.now() - t0 < 2000, "another request under the same lock answers at once");
  assert.equal(other.s, 404);
  assert.equal(env.STATE.m.has("admin_cleanup"), true);
  release();
  assert.equal((await first).s, 404);
  assert.equal(JSON.parse(env.STATE.m.get("admin_cleanup")).tries, 1, "the failed try is counted; the cron tries again");
});

test("B6: reading the event files needs a login that is still valid in the NEWEST admin doc (logout seen at once)", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  assert.equal((await raw(env, "/admin/api/events", { method: "GET", cookie })).s, 200);
  // logged out elsewhere: the object has the new admin doc, this edge's KV still shows the session
  const doc = JSON.parse(env.STATE.m.get("admin"));
  await obj(env, { op: "doc_put", name: "admin", text: JSON.stringify({ ...doc, sessions: [] }) });
  const before = g.calls.length;
  for (const path of ["/admin/api/events", "/admin/api/events?path=events/2026/W51.jsonl"]) {
    const r = await raw(env, path, { method: "GET", cookie });
    assert.equal(r.s, 401, path);
  }
  assert.equal(g.calls.length, before, "GitHub was not called for a login that is gone");
  // the page switched off elsewhere: a missing route
  await obj(env, { op: "doc_put", name: "admin", gone: true });
  assert.equal((await raw(env, "/admin/api/events", { method: "GET", cookie })).s, 404);
});
