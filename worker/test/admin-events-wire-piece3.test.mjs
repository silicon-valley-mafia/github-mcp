// Weekly admin-event files, piece 3 (owner decision 2026-12-16): the smaller version first.
//   1  MAIN TOKEN ONLY. The token page is not mirrored into any object and the event files never read it; token-page
//      saves and an OAuth code exchange behave as on main. The event queue lives in its own object instance.
//   2  B3: the queue names the ids it took, offers go in parts, only named receipts leave the admin doc; receipts
//      outlive switching the page off / on and expiry; losses are counted.
//   3  B4: the operation and a count are logged, not editor text; text is cleaned when logged and when shown.
//   4  B5: one check (job, lease, settings, batch) is the last thing waited for before every PUT.
// Sentinels are inert test values, never real secrets.
import fs from "node:fs";
import { evInit, evApply, EV_ADD_MAX } from "../src/admin-events.js";
import { DOC_KEYS, EV_INSTANCE, evCall } from "../src/auth-guard.js";
import { eventsTick, PENDING_MAX, PARKED_KEY, OFFER_CHUNK } from "../src/admin-events-routes.js";
import { _resetOAuth } from "../src/oauth.js";
import { _resetRate } from "../src/profiles.js";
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


const TUNNEL = "https://quick-brown-fox-jumps.trycloudflare.com";

// Two instances of the real AuthGuard class, as on Cloudflare: "auth" (sign-in, refresh, revoke, the state lock)
// and "admin-events" (the event queue). Every request is recorded as "<instance>:<op>[:<name>]".
function twoGuards(STATE) {
  const inst = new Map(), seen = [];
  const make = () => {
    const storage = new Map();
    let chain = Promise.resolve();
    const state = { storage: { get: async (k) => storage.get(k), put: async (k, v) => { storage.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => { storage.delete(k); }, list: async () => storage }, blockConcurrencyWhile: (fn) => (chain = chain.then(fn, fn)) };
    return { storage, obj: new AuthGuard(state, { STATE }) };
  };
  const g = { seen, hang: null, inst, idFromName: (n) => n, get: (id) => {
    if (!inst.has(id)) inst.set(id, make());
    return { fetch: async (u, init) => { let b = {}; try { b = JSON.parse(init.body); } catch {} seen.push(`${id}:${b.op}${b.name ? ":" + b.name : ""}${b.args ? ":" + b.args.op : ""}`);
      if (g.hang === id) await new Promise(() => {}); return inst.get(id).obj.fetch(new Request(u, init)); } };
  } };
  return g;
}
const stQ = (env) => evInit(env.AUTH_GUARD.storage.get("ev"));
const adminDoc = (env) => JSON.parse(env.STATE.m.get("admin"));
function blockObj(env, pred) { const real = env.AUTH_GUARD.get; env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: (u, init) => (pred(JSON.parse(init.body)) ? Promise.reject(new Error("down")) : s.fetch(u, init)) }; }; return () => { env.AUTH_GUARD.get = real; }; }
const addDown = (env) => blockObj(env, (b) => b.op === "ev" && b.args && b.args.op === "add");
const control = (env, body) => worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify(body) }), env, ctx);
const src = (f) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
const MAIN_AUTH_GUARD_SHA256 = "693ba951c0d7f72b413b1d215b189a986d0c1580e4fdb663249434a105ac872d"; // worker/src/auth-guard.js at main 00987b89
// every KV write of one request, in order
const kvPuts = (STATE) => { const log = []; const put = STATE.put, del = STATE.delete; STATE.put = async (k, v, o) => { log.push("put " + k); return put.call(STATE, k, v, o); }; STATE.delete = async (k) => { log.push("delete " + k); return del.call(STATE, k); }; return log; };

// ---------------------------------------------------------------- 1. as on main

test("scope: the token page is not mirrored anywhere and the event files never read it (source)", () => {
  assert.deepEqual(DOC_KEYS, ["profiles", "admin"], "exactly main's list");
  const ag = src("auth-guard.js"), rt = src("admin-events-routes.js"), adm = src("admin.js");
  for (const gone of ["extra_tokens", "DOC_VERSIONED", "doc_now", "unconfirmed", "freshDoc", "confirmDoc", "docVersion"]) assert.equal(ag.includes(gone), false, "auth-guard.js: " + gone);
  for (const gone of ["extra-tokens", "extra_tokens", "loadExtra", "openToken", "app-key", "appJwt", "loadToken", "tokenPageNow"]) assert.equal(rt.includes(gone), false, "admin-events-routes.js: " + gone);
  assert.ok(adm.includes('if (path === "/admin/api/tokens" && request.method === "GET") return j({ ...publicView(await loadExtra(env)), runner: await loadRunnerStatus(env) });'), "the token page route reads as on main");
  assert.equal(adm.includes("__docNotes"), false);
  assert.equal(EV_INSTANCE, "admin-events");
  // auth-guard.js is main's file (00987b89) plus exactly three additions for the event queue: one import, one op
  // of the object, and evCall at the end. With those three cut out, the bytes are main's bytes.
  let a = ag.replace('import { evApply } from "./admin-events.js"; // the admin-event queue: pure steps, applied one at a time\n\n', "");
  a = a.slice(0, a.indexOf("    // Weekly admin-event files: the queue of events not yet in the repository")) + a.slice(a.indexOf('    return Response.json({ error: "bad op" }, { status: 400 });'));
  a = a.slice(0, a.indexOf("\n\n// ---- weekly admin-event files: the queue ----")) + "\n";
  assert.equal(createHash("sha256").update(a).digest("hex"), MAIN_AUTH_GUARD_SHA256, "the lock object, the STATE view (what a save writes where) and the sign-in steps are byte for byte main's");
  assert.match(ag, /env\.AUTH_GUARD\.get\(env\.AUTH_GUARD\.idFromName\("auth"\)\)/, "sign-in and the lock use the instance \"auth\", as on main");
});

test("as on main: a token-page save writes KV only - no call to any object about the token page, not held up by the event queue, nothing added to the document", async () => {
  const { env, cookie } = await setup();
  env.AUTH_GUARD = twoGuards(env.STATE);
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }], 1));
  const g = env.AUTH_GUARD;
  g.hang = "admin-events"; // the event queue never answers
  const writes = kvPuts(env.STATE);
  const t0 = Date.now();
  const r = await raw(env, "/admin/api/tokens", { body: { action: "class", name: "cfgbot", use: "read" }, cookie });
  assert.equal(r.s, 200, r.text);
  assert.ok(Date.now() - t0 < 2000, "the save did not wait for the queue");
  assert.equal("unconfirmed" in r.d, false);
  assert.deepEqual(writes, ["put extra_tokens", "put admin", "put profiles_snapshot", "delete profiles_snapshot"],
    "the KV writes of a token-page save on main: the token page, the admin doc with its log line, the snapshot mark set and cleared - nothing else");
  const doc = JSON.parse(env.STATE.m.get("extra_tokens"));
  assert.deepEqual(Object.keys(doc).sort(), ["tokens", "version"].concat(Object.keys(doc).filter((k) => !["tokens", "version"].includes(k))).sort());
  assert.equal(doc.version, 2); assert.equal(doc.tokens[0].use, "read");
  assert.deepEqual(Object.keys(doc).filter((k) => k === "unconfirmed"), []);
  assert.deepEqual(g.seen.filter((x) => /extra_tokens/.test(x)), [], "no object is asked or told about the token page");
  assert.deepEqual([...new Set(g.seen.filter((x) => x.startsWith("auth:")))].sort(), ["auth:doc_get:admin", "auth:doc_put:admin", "auth:lock:state", "auth:unlock:state"], "the sign-in object sees what it sees on main: the lock and the admin doc");
  assert.ok(g.seen.filter((x) => x.startsWith("admin-events:")).every((x) => x === "admin-events:ev:add"), "the queue instance only gets the event");
  assert.equal(g.inst.get("auth").storage.has("ev"), false, "the queue is not stored in the sign-in object");
  assert.equal(g.inst.get("auth").storage.has("doc:extra_tokens"), false);
  const list = await raw(env, "/admin/api/tokens", { method: "GET", cookie });
  assert.equal(list.s, 200); assert.equal("unconfirmed" in list.d, false);
  // the object of sign-in down for documents: the token page still saves (it never needed it)
  g.hang = null;
  const back = blockObj(env, (b) => b.op === "doc_put" || b.op === "doc_get");
  const r2 = await raw(env, "/admin/api/tokens", { body: { action: "class", name: "cfgbot", use: "full" }, cookie });
  back();
  assert.equal(r2.s, 200, r2.text);
  assert.equal(JSON.parse(env.STATE.m.get("extra_tokens")).version, 3);
});

test("as on main: an OAuth code exchange uses only the sign-in object and makes the same KV writes whether the event queue is fine, stuck, or the archive is on", async () => {
  const HOST = "https://github-mcp.example.workers.dev", CB = "https://claude.ai/api/mcp/auth_callback", PW = "owner-master-password-1";
  const run = async (mode) => {
    _resetMemory(); _resetOAuth(); _resetRate(); _resetEventsMemory();
    const STATE = kv();
    STATE.list = async ({ prefix = "" } = {}) => ({ keys: [...STATE.m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true });
    STATE.m.set("tools", JSON.stringify({ tools: [{ name: "get_file_contents", inputSchema: {} }] }));
    STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }], 1));
    const env = { MCP_KEY: KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "example-owner/github-mcp", STATE, OAUTH: "on", ADMIN_MASTER_PASSWORD: PW, TOOL_LISTING: "full", WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUTH_GUARD: twoGuards(STATE) };
    const g = env.AUTH_GUARD;
    if (mode === "archive on") { await evCall(env, { op: "cfg_set", cfg: { on: true, repo: REPO, branch: "main", identity: "main" }, base: 0 }); await evCall(env, { op: "add", events: [{ id: "evt_oauth_001", at: "2026-12-16T10:00:00.000Z", text: "x" }] }); }
    if (mode === "queue stuck") g.hang = "admin-events";
    const call = (path, init = {}) => worker.fetch(new Request(`${HOST}${path}`, init), env, ctx);
    const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
    const VERIFIER = "verifier-" + "x".repeat(50);
    const challenge = Buffer.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)))).toString("base64url");
    const reg = await (await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CB] }) })).json();
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", state: "st-123", resource: `${HOST}/mcp`, scope: "mcp" });
    const html = await (await call(`/oauth/authorize?${q}`)).text();
    const ap = await call("/oauth/authorize", form({ req: /name="req" value="([^"]+)"/.exec(html)[1], password: PW, decision: "approve" }));
    const code = new URL(ap.headers.get("location")).searchParams.get("code");
    g.seen.length = 0;
    const writes = kvPuts(STATE);
    const tokens = STATE.m.get("extra_tokens");
    const t0 = Date.now();
    const t = await call("/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: reg.client_id, code_verifier: VERIFIER }));
    assert.equal(t.status, 200, mode);
    assert.equal(typeof (await t.json()).access_token, "string");
    assert.ok(Date.now() - t0 < 2000, mode + ": not held up");
    assert.equal(STATE.m.get("extra_tokens"), tokens, "the token page is untouched");
    // key names differ per run (they hold ids): compare their kinds
    return { ops: g.seen.slice(), writes: writes.map((w) => w.replace(/[A-Za-z0-9_-]{16,}/g, "*")) };
  };
  const plain = await run("plain"), stuck = await run("queue stuck"), on = await run("archive on");
  assert.ok(plain.ops.length > 0 && plain.ops.every((x) => x.startsWith("auth:")), JSON.stringify(plain.ops));
  assert.deepEqual(plain.ops.filter((x) => /extra_tokens|:ev/.test(x)), [], "the exchange never touches the token page or the event queue");
  assert.deepEqual(stuck.ops, plain.ops, "the same calls to the sign-in object");
  assert.deepEqual(on.ops, plain.ops);
  assert.deepEqual(stuck.writes, plain.writes, "the same KV writes");
  assert.deepEqual(on.writes, plain.writes);
  assert.equal(plain.writes.some((w) => /extra_tokens|admin_events|events_cfg/.test(w)), false);
});

// ---------------------------------------------------------------- 2. B3

test("B3: the queue names every id it took; more than one call's worth is offered in parts; only named receipts leave the admin doc", async () => {
  // the step itself
  let st = evInit(null);
  const step = (op) => { const r = evApply(st, { now: 1000, new_id: "claim-id-1", ...op }); st = r.state; return r.out; };
  const mk = (i) => ({ id: "evt_p3_" + String(i).padStart(5, "0"), at: new Date(Date.UTC(2026, 11, 16, 10, 0, i % 60, i)).toISOString(), text: "e" + i });
  const many = Array.from({ length: EV_ADD_MAX + 50 }, (_, i) => mk(i));
  const a = step({ op: "add", events: many });
  assert.equal(a.added, EV_ADD_MAX); assert.equal(a.known.length, EV_ADD_MAX);
  assert.equal(a.known.includes(many[EV_ADD_MAX].id), false, "what was not looked at is not named");
  const b = step({ op: "add", events: [many[0], { id: "evt_p3_badtime", at: "not a time", text: "x" }, { id: "bad id!", at: many[0].at, text: "x" }, many[EV_ADD_MAX]] });
  assert.deepEqual(b.known, [many[0].id, many[EV_ADD_MAX].id], "taken earlier or now");
  assert.deepEqual(b.rejected, ["evt_p3_badtime", "bad id!"]);
  // through the real save path: 300 receipts while the queue is unreachable, then it is back
  const { env, cookie } = await setup();
  await eventsIdle();
  const had = stQ(env).items.length;
  const back = addDown(env);
  const doc = adminDoc(env);
  doc.pending = [];
  for (let i = 0; i < PENDING_MAX - 2; i += 1) doc.pending.push({ id: mk(i).id, at: mk(i).at, what: "w" + i });
  doc.pending.push({ id: "evt_p3_badtime", at: "not a time", what: "never valid" });
  env.STATE.m.set("admin", JSON.stringify(doc));
  await env.AUTH_GUARD.get().fetch("https://auth-guard/", { method: "POST", body: JSON.stringify({ op: "doc_put", name: "admin", text: JSON.stringify(doc) }) });
  back();
  const seenAdds = [];
  const real = env.AUTH_GUARD.get; env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: (u, init) => { const b2 = JSON.parse(init.body); if (b2.op === "ev" && b2.args.op === "add") seenAdds.push(b2.args.events.length); return s.fetch(u, init); } }; };
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 6 }, cookie })).s, 200);
  await eventsIdle();
  env.AUTH_GUARD.get = real;
  assert.ok(seenAdds.length >= 3 && seenAdds.every((n) => n <= OFFER_CHUNK), JSON.stringify(seenAdds));
  const q = stQ(env);
  assert.equal(q.items.length, had + PENDING_MAX - 2 + 1, "all 298 valid receipts and the new line are in the queue; none silently missing");
  assert.deepEqual(q.items.slice(had, had + 3).map((e) => e.id), [mk(0).id, mk(1).id, mk(2).id], "in order");
  assert.equal(q.dropped, 0);
  // the next save forgets exactly the confirmed ones; the one the queue refused for good is counted as lost
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 7 }, cookie })).s, 200);
  await eventsIdle();
  const after = adminDoc(env);
  assert.ok(after.pending.length <= 1);
  assert.equal(after.pending_dropped, 1);
  const seen = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(seen.d.receipts.dropped, 1); assert.equal(seen.d.outbox.unqueued, 0);
});

test("B3: a queue that answers without naming ids confirms nothing (the receipts stay)", async () => {
  const { env, cookie } = await setup();
  await eventsIdle();
  const real = env.AUTH_GUARD.get;
  env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: async (u, init) => { const b = JSON.parse(init.body); if (b.op === "ev" && b.args.op === "add") return new Response(JSON.stringify({ ok: true, added: 0 })); return s.fetch(u, init); } }; };
  _resetEventsMemory();
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 6 }, cookie })).s, 200);
  await eventsIdle();
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 7 }, cookie })).s, 200);
  await eventsIdle();
  env.AUTH_GUARD.get = real;
  assert.ok(adminDoc(env).pending.length >= 2, "nothing was pruned on an answer without ids");
});

test("B3: receipts the queue has not confirmed outlive switching the page off, expiry, and switching it on again; what is lost is counted", async () => {
  // ---- off, then the cron
  const { env, cookie } = await setup();
  await eventsIdle();
  let back = addDown(env);
  for (const m of [6, 7, 8]) assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: m }, cookie })).s, 200);
  await eventsIdle();
  const ids = adminDoc(env).pending.map((e) => e.id);
  assert.ok(ids.length >= 3);
  assert.equal((await control(env, { action: "disable" })).status, 200);
  assert.equal(env.STATE.m.has("admin"), false);
  const parked = JSON.parse(env.STATE.m.get(PARKED_KEY));
  assert.deepEqual(parked.pending.map((e) => e.id), ids);
  for (const e of parked.pending) assert.deepEqual(Object.keys(e).sort(), ["at", "id", "what"]);
  for (const secret of ["pass_hash", "salt", "sessions", PASSCODE, SALT]) assert.equal(env.STATE.m.get(PARKED_KEY).includes(secret), false, secret);
  assert.equal(await eventsTick(env, { testNow: Date.now() + 3600000 }), "off");
  assert.equal(env.STATE.m.has(PARKED_KEY), true, "the queue was not reached: kept");
  back();
  assert.equal(await eventsTick(env, { testNow: Date.now() + 7200000 }), "off");
  for (const id of ids) assert.ok(stQ(env).items.some((e) => e.id === id), id);
  assert.equal(env.STATE.m.has(PARKED_KEY), false, "handed over: the key is gone");

  // ---- off, then on again (queue still unreachable): the new admin doc takes them, with the loss count
  const b = await setup();
  await eventsIdle();
  back = addDown(b.env);
  assert.equal((await raw(b.env, "/admin/api/timer", { body: { minutes: 6 }, cookie: b.cookie })).s, 200);
  await eventsIdle();
  const d0 = adminDoc(b.env);
  d0.pending_dropped = 4;
  b.env.STATE.m.set("admin", JSON.stringify(d0));
  await b.env.AUTH_GUARD.get().fetch("https://auth-guard/", { method: "POST", body: JSON.stringify({ op: "doc_put", name: "admin", text: JSON.stringify(d0) }) });
  const ids2 = d0.pending.map((e) => e.id);
  assert.equal((await control(b.env, { action: "disable" })).status, 200);
  assert.equal(JSON.parse(b.env.STATE.m.get(PARKED_KEY)).dropped, 4);
  assert.equal((await control(b.env, { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT })).status, 200);
  await eventsIdle();
  const d1 = adminDoc(b.env);
  assert.deepEqual(d1.pending.map((e) => e.id).slice(0, ids2.length), ids2, "the receipts from before are in the new doc, oldest first");
  assert.equal(d1.pending.length, ids2.length + 1, "plus the line of this switch-on");
  assert.equal(d1.pending_dropped, 4);
  assert.equal(b.env.STATE.m.has(PARKED_KEY), false);
  assert.deepEqual(d1.sessions, [], "nothing else came back with them");
  // on again WITHOUT a switch-off in between (a new passcode): the old doc's receipts are carried over too
  assert.equal((await control(b.env, { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT })).status, 200);
  await eventsIdle();
  assert.equal(adminDoc(b.env).pending.length, ids2.length + 2);
  assert.equal(adminDoc(b.env).pending_dropped, 4);
  back();

  // ---- expiry with the queue unreachable; the loss count reaches the queue's own count
  const c = await setup();
  await eventsIdle();
  back = addDown(c.env);
  assert.equal((await raw(c.env, "/admin/api/timer", { body: { minutes: 6 }, cookie: c.cookie })).s, 200);
  await eventsIdle();
  const d2 = adminDoc(c.env);
  d2.pending_dropped = 2; d2.expires_at = new Date(Date.now() - 1000).toISOString();
  c.env.STATE.m.set("admin", JSON.stringify(d2));
  await c.env.AUTH_GUARD.get().fetch("https://auth-guard/", { method: "POST", body: JSON.stringify({ op: "doc_put", name: "admin", text: JSON.stringify(d2) }) });
  globalThis.fetch = async () => new Response(null, { status: 204 });
  assert.equal((await raw(c.env, "/admin/api/timer", { body: { minutes: 5 }, cookie: c.cookie })).s, 404);
  await eventsIdle();
  assert.equal(c.env.STATE.m.has("admin"), false);
  assert.deepEqual(JSON.parse(c.env.STATE.m.get(PARKED_KEY)).pending.map((e) => e.id), d2.pending.map((e) => e.id));
  back();
  const dropped0 = stQ(c.env).dropped;
  assert.equal(await eventsTick(c.env, { testNow: Date.now() + 3600000 }), "off");
  assert.equal(stQ(c.env).dropped, dropped0 + 2, "the receipts lost earlier are in the queue's count now");
  for (const e of d2.pending) assert.ok(stQ(c.env).items.some((x) => x.id === e.id));
  assert.equal(c.env.STATE.m.has(PARKED_KEY), false);
  // nothing to keep -> no key is written
  const d = await setup();
  await eventsIdle();
  assert.equal((await raw(d.env, "/admin/api/timer", { body: { minutes: 6 }, cookie: d.cookie })).s, 200);
  await eventsIdle();
  assert.equal((await control(d.env, { action: "disable" })).status, 200);
  assert.equal(d.env.STATE.m.has(PARKED_KEY), false);
});

// ---------------------------------------------------------------- 3. B4

test("B4: saving the repository rules logs the operation and a count, never the editor text; event text is cleaned when it is logged and again when it is shown", async () => {
  const { env, cookie } = await setup();
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }], 1));
  const MARK = "editor-only-marker-91c4";
  const r = await raw(env, "/admin/api/tokens", { body: { action: "rules", rules: `# ${MARK} a comment the owner typed\nfriend/* = cfgbot only\n# ${MARK} again`, known: ["cfgbot"] }, cookie });
  assert.equal(r.s, 200, r.text);
  assert.ok(r.d.repo_rules_text.includes(MARK), "the editor keeps the comment (as before)");
  await eventsIdle();
  assert.equal(adminDoc(env).log[0].what, "extra token: repository rules: 1 rule(s) saved");
  assert.equal(env.STATE.m.get("admin").includes(MARK), false, "not in the recent events, not in the receipts");
  assert.equal(QA(env).includes(MARK), false, "not in the queue");
  const none = await raw(env, "/admin/api/tokens", { body: { action: "rules", rules: `# only ${MARK}`, known: ["cfgbot"] }, cookie });
  assert.equal(none.s, 200, none.text);
  assert.equal(adminDoc(env).log[0].what, "extra token: repository rules: 0 rule(s) saved");
  // cleaned at the moment it is logged (admin doc + receipt)
  const send = (source) => control(env, { action: "settings", values: {}, source });
  assert.equal((await send("deploy")).status, 200);
  await eventsIdle();
  // a line an older version stored as it was: cleaned on the way out; the page gets time and text only
  const doc = adminDoc(env);
  doc.log.unshift({ at: "2026-12-16T10:00:00.000Z", what: `runner at ${TUNNEL}/mcp {"token":{"deep":{"deeper":"legacy-marker-55aa"}}}`, id: "evt_legacy_01", extra: "x" });
  env.STATE.m.set("admin", JSON.stringify(doc));
  await env.AUTH_GUARD.get().fetch("https://auth-guard/", { method: "POST", body: JSON.stringify({ op: "doc_put", name: "admin", text: JSON.stringify(doc) }) });
  const st = await raw(env, "/admin/api/state", { method: "GET", cookie });
  assert.equal(st.s, 200);
  for (const e of st.d.log) assert.deepEqual(Object.keys(e), ["at", "what"]);
  assert.equal(st.text.includes("trycloudflare"), false); assert.equal(st.text.includes("legacy-marker"), false);
  assert.ok(st.d.log[0].what.includes(REDACTED));
  assert.match(src("admin.js"), /what: scrubEvent\(what\)\.slice\(0, 2000\), id: newEventId\(\)/);
});

// ---------------------------------------------------------------- 4. B5 and the main token only

test("B5: the question to the queue (job + lease + settings + batch, one step) is the last thing waited for before every PUT", async () => {
  const { env, cookie } = await setup();
  const g = github();
  const order = [];
  const real = env.AUTH_GUARD.get;
  env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: (u, init) => { const b = JSON.parse(init.body); order.push(b.op === "ev" ? "q:" + b.args.op : "o:" + b.op); return s.fetch(u, init); } }; };
  env.STATE.get = ((get) => async (...a) => { order.push("kv:get"); return get(...a); })(env.STATE.get);
  globalThis.fetch = async (u, init = {}) => { order.push(init.method === "PUT" ? "PUT" : "GET"); return g.fetch(u, init); };
  assert.equal((await save(env, cookie)).s, 200);
  // events in two weeks -> two PUTs
  await evCall(env, { op: "add", events: [{ id: "evt_b5_week01", at: "2026-01-07T10:00:00.000Z", text: "january" }] });
  await eventsIdle();
  order.length = 0;
  const f = await flush(env, cookie);
  assert.equal(f.s, 200, f.text);
  const putsAt = order.map((x, i) => (x === "PUT" ? i : -1)).filter((i) => i >= 0);
  assert.equal(putsAt.length, 2);
  for (const i of putsAt) assert.equal(order[i - 1], "q:check", "nothing is waited for between the check and the PUT: " + order.slice(Math.max(0, i - 3), i + 1).join(" > "));
  // and the check is one step that knows all four reasons
  let st = evInit(null);
  const step = (op) => { const r = evApply(st, { now: 1000, new_id: "claim-id-9", ...op }); st = r.state; return r.out; };
  step({ op: "cfg_set", cfg: { on: true, repo: "a/b", branch: "main", identity: "main" }, base: 0 });
  step({ op: "add", events: [{ id: "evt_b5_000001", at: "2026-12-16T10:00:00.000Z", text: "x" }] });
  const c = step({ op: "claim", by: "page", lease: 1000 });
  assert.deepEqual(step({ op: "check", claim: c.claim, ids: ["evt_b5_000001"] }), { ok: true });
  assert.equal(step({ op: "check", claim: "claim-other", ids: [] }).why, "gone");
  assert.equal(step({ op: "check", claim: c.claim, ids: ["evt_b5_other1"] }).why, "batch");
  assert.equal(step({ op: "check", claim: c.claim, ids: [], now: 2000 }).why, "expired");
  step({ op: "cfg_set", cfg: { on: false, repo: "a/b", branch: "main", identity: "main" }, base: 1 });
  assert.equal(step({ op: "check", claim: c.claim, ids: [] }).why, "superseded");
});

test("main token only: no other identity can be saved or used; the list offers only 'main'; a job that was stopped says so in `last`", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }], 1));
  const no = await save(env, cookie, "cfgbot");
  assert.equal(no.s, 400); assert.equal(no.text.includes("cfgbot"), false);
  assert.equal(env.STATE.m.has(EVENTS_CFG_KEY), false);
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.deepEqual(list.d.identities, ["main"]);
  assert.equal("token_page_unconfirmed" in list.d, false); assert.equal("identities_error" in list.d, false);
  // settings that name something else (put there by hand): nothing is written or read with it, and never with a token-page token
  await evCall(env, { op: "cfg_set", cfg: { on: true, repo: REPO, branch: "main", identity: "cfgbot" }, base: 1 });
  const before = Q(env);
  g.calls.length = 0; g.auth.length = 0;
  const f = await flush(env, cookie);
  assert.equal(f.s, 403, f.text);
  assert.match(f.d.error, /main token only/);
  assert.equal((await raw(env, "/admin/api/events?path=events/2026/W51.jsonl", { method: "GET", cookie })).s, 403);
  assert.match((await raw(env, "/admin/api/events", { method: "GET", cookie })).d.weeks_error, /main token only/);
  assert.deepEqual(g.calls, [], "GitHub was not called");
  assert.equal(g.auth.some((a) => a.includes(EXTRA)), false);
  assert.equal(Q(env), before);
  // back to main; a job stopped by a settings change shows as superseded in `last`
  await evCall(env, { op: "cfg_set", cfg: { on: true, repo: REPO, branch: "main", identity: "main" }, base: 2 });
  let did = false;
  globalThis.fetch = async (u, init = {}) => { if (!did && (!init.method || init.method === "GET")) { did = true; await evCall(env, { op: "cfg_set", cfg: { on: false, repo: REPO, branch: "main", identity: "main" }, base: 3 }); } return g.fetch(u, init); };
  assert.notEqual((await flush(env, cookie)).s, 200);
  globalThis.fetch = g.fetch;
  const last = (await raw(env, "/admin/api/events", { method: "GET", cookie })).d.last;
  assert.equal(last.ok, false); assert.equal(last.superseded, true);
  assert.deepEqual(Object.keys(last), ["at", "by", "ok", "wrote", "error", "superseded"]);
});
