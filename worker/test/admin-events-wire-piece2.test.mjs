// Weekly admin-event files: fix round 2, piece 2 (PR #435).
//   0   token-page saves keep working when the lock object is down (KV, as before); the page is then marked
//       "unconfirmed" and the event files use no token of the token page until the object knows that version.
//   B3  receipts are kept with the admin doc in their own list, apart from the 50 lines shown; the cron hands them
//       to the queue without anyone opening the page; they stay until the queue confirmed them; counted in GET.
//   B4  a credential field is cut as a whole value however deep it is nested; a restore label can only come from a
//       real restore; the viewer's cursor is a position, nothing from the file.
// Sentinels are inert test values, never real secrets.
import { evInit, planFlush } from "../src/admin-events.js";
import { wrapState, withStateLock, evCall } from "../src/auth-guard.js";
import { tokenPageNow, eventsTick, notePending, PENDING_MAX } from "../src/admin-events-routes.js";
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
const rec = (env) => env.AUTH_GUARD.storage.get("doc:extra_tokens");
const stQ = (env) => evInit(env.AUTH_GUARD.storage.get("ev"));
function blockObj(env, pred) { const real = env.AUTH_GUARD.get; env.AUTH_GUARD.get = () => { const s = real(); return { fetch: (u, init) => (pred(JSON.parse(init.body)) ? Promise.reject(new Error("down")) : s.fetch(u, init)) }; }; return () => { env.AUTH_GUARD.get = real; }; }
const kvFail = (env, pred) => { const put = env.STATE.put; env.STATE.put = async (k, v) => { if (pred(k)) throw new Error("kv down"); return put(k, v); }; return () => { env.STATE.put = put; }; };
const tokDoc = (env) => JSON.parse(env.STATE.m.get("extra_tokens"));
const adminDoc = (env) => JSON.parse(env.STATE.m.get("admin"));

// ---------------------------------------------------------------- 0. token-page saves keep working

test("0: with the lock object down a token-page save still works (KV, as before); it is marked unconfirmed and the event files use no extra token until the object knows it", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const v1 = await page([{ name: "cfgbot", secret: EXTRA }, { name: "other", secret: "other-pat-0000000000000" }], 1);
  await wrapState(env).STATE.put("extra_tokens", v1);
  assert.equal((await save(env, cookie, "cfgbot")).s, 200);
  await eventsIdle();
  // the object cannot record the save
  let back = blockObj(env, (b) => b.op === "doc_put" && b.name === "extra_tokens");
  const r = await raw(env, "/admin/api/tokens", { body: { action: "remove", name: "other" }, cookie });
  assert.equal(r.s, 200, r.text);
  assert.equal(r.d.unconfirmed, true, "the page is told");
  assert.deepEqual(r.d.tokens.map((t) => t.name), ["cfgbot"]);
  assert.deepEqual(tokDoc(env).tokens.map((t) => t.name), ["cfgbot"], "the save happened");
  assert.equal(tokDoc(env).version, 2); assert.equal(tokDoc(env).unconfirmed.why, "unreachable");
  assert.equal(rec(env).ver, 1);
  assert.equal((await raw(env, "/admin/api/tokens", { method: "GET", cookie })).d.unconfirmed, true);
  await eventsIdle();
  const before = Q(env);
  // the event files: no extra token while it is not confirmed; nothing sent to GitHub; events kept; the list says why
  const f = await flush(env, cookie);
  assert.equal(f.s, 502, f.text);
  assert.match(f.d.error, /could not be read or checked/);
  assert.deepEqual(g.calls, []); assert.equal(Q(env), before);
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(list.s, 200); assert.equal(list.d.token_page_unconfirmed, true); assert.match(list.d.identities_error, /not confirmed yet/);
  assert.deepEqual(list.d.identities, ["main"]);
  back();
  // the object answers again: the first use hands it the saved page; from then on it is used
  const ok = await flush(env, cookie);
  assert.equal(ok.s, 200, ok.text);
  assert.equal(rec(env).ver, 2); assert.equal(JSON.parse(rec(env).text).unconfirmed, undefined);
  assert.equal((await raw(env, "/admin/api/events", { method: "GET", cookie })).d.token_page_unconfirmed, undefined);
  // the next save of the token page under the lock starts from the KV-only save (not from the object's older copy) and clears the mark
  env.AUTH_GUARD.storage.set("doc:extra_tokens", { text: v1, at: Date.now(), ver: 1 });
  const r2 = await raw(env, "/admin/api/tokens", { body: { action: "class", name: "cfgbot", use: "read" }, cookie });
  assert.equal(r2.s, 200, r2.text); assert.equal(r2.d.unconfirmed, undefined);
  assert.deepEqual(tokDoc(env).tokens.map((t) => t.name), ["cfgbot"], "the removal was not undone");
  assert.equal(tokDoc(env).version, 3); assert.equal(tokDoc(env).unconfirmed, undefined);
  assert.equal(rec(env).ver, 3);
  // main token: never affected
  back = blockObj(env, (b) => b.name === "extra_tokens");
  assert.equal((await save(env, cookie, "main")).s, 200);
  await eventsIdle();
  assert.equal((await flush(env, cookie)).s, 200);
  back();
});

test("0: a KV failure after the object took the save is told to the object; an older version arriving late is saved as before but stays unconfirmed", async () => {
  const { env } = await setup();
  const e = wrapState(env);
  const mk = (v, scope) => page([{ name: "cfgbot", secret: EXTRA, ...(scope ? { scope } : {}) }], v);
  const v1 = await mk(1);
  await e.STATE.put("extra_tokens", v1);
  assert.equal(rec(env).ver, 1); assert.equal(rec(env).text, v1);
  const kvBack = kvFail(env, (k) => k === "extra_tokens");
  await assert.rejects(async () => e.STATE.put("extra_tokens", await mk(2)), /kv down/);
  kvBack();
  assert.equal(rec(env).ver, 1); assert.equal(rec(env).text, undefined);
  assert.equal((await tokenPageNow(e)).version, 1, "KV shows exactly the version the object remembers: KV is used");
  // v3 saved; then a writer that started from an old copy and does not hold the lock comes with v2
  await e.STATE.put("extra_tokens", await mk(3, ["friend/*"]));
  await e.STATE.put("extra_tokens", await mk(2));
  assert.equal(tokDoc(env).version, 2, "saved, as it always was");
  assert.equal(tokDoc(env).unconfirmed.why, "older");
  assert.equal(rec(env).ver, 3, "the object did not go back");
  await assert.rejects(() => tokenPageNow(e), (err) => err.unconfirmed === true);
  assert.equal(rec(env).ver, 3);
  assert.deepEqual(e.__docNotes, ["extra_tokens"]);
  // a save under the state lock is always taken and confirms the page again
  await withStateLock(e, async (le) => { await le.STATE.put("extra_tokens", await mk(4)); });
  assert.equal(rec(env).ver, 4); assert.equal(tokDoc(env).unconfirmed, undefined);
  assert.equal((await tokenPageNow(e)).version, 4);
  // the record is kept for good: an old KV copy at this edge does not win
  env.AUTH_GUARD.storage.set("doc:extra_tokens", { ...rec(env), at: Date.now() - 7 * 86400000 });
  env.STATE.m.set("extra_tokens", await mk(2));
  assert.equal((await tokenPageNow(e)).version, 4);
});

// ---------------------------------------------------------------- B3

test("B3: 51+ saves while the queue cannot be reached lose nothing: the receipts are kept with the admin doc, apart from the 50 lines shown", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  await eventsIdle();
  const had = stQ(env).items.length;
  const back = blockObj(env, (b) => b.op === "ev" && b.args && b.args.op === "add");
  const N = 60;
  for (let i = 0; i < N; i += 1) assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 5 + (i % 3) }, cookie })).s, 200);
  const doc = adminDoc(env);
  assert.equal(doc.log.length, 50, "the list on the page is still 50 lines");
  assert.equal(doc.pending.length, N, "every one of the saves has its receipt");
  assert.deepEqual(Object.keys(doc.pending[0]).sort(), ["at", "id", "what"]);
  assert.equal(stQ(env).items.length, had, "nothing reached the queue");
  const seen = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(seen.d.outbox.unqueued, N); assert.equal(seen.d.receipts.kept, N); assert.equal(seen.d.receipts.dropped, 0);
  back();
  // nobody opens the page: the cron hands them over (one KV read, no KV write)
  const puts = []; const put = env.STATE.put; env.STATE.put = async (k, v) => { puts.push(k); return put(k, v); };
  const t = await eventsTick(env, { testNow: Date.now() + 3600000 });
  env.STATE.put = put;
  assert.equal(t, "off");
  assert.deepEqual(puts, []);
  assert.equal(stQ(env).items.length, had + N, "all of them are in the queue now");
  assert.equal(stQ(env).dropped, 0);
  assert.deepEqual(stQ(env).items.slice(-N).map((e) => e.id), doc.pending.map((e) => e.id), "in the order they happened");
  // the next save leaves the confirmed receipts out of the admin doc (same isolate knows) - only its own new one stays until confirmed
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 9 }, cookie })).s, 200);
  await eventsIdle();
  assert.ok(adminDoc(env).pending.length <= 1, String(adminDoc(env).pending.length));
  assert.equal((await raw(env, "/admin/api/events", { method: "GET", cookie })).d.outbox.unqueued, 0);
  // offering the same receipts again adds nothing
  const n = stQ(env).items.length;
  await evCall(env, { op: "add", events: doc.pending.map((e) => ({ id: e.id, at: e.at, text: e.what })) });
  assert.equal(stQ(env).items.length, n);
});

test("B3: the receipt list is bounded and what falls out is counted; an older doc starts its list from the log; a doc that expires hands its receipts over first", async () => {
  const s = { log: [{ at: "2026-12-16T10:00:01.000Z", what: "b", id: "evt_old_0002" }, { at: "2026-12-16T10:00:00.000Z", what: "a", id: "evt_old_0001" }, { at: "2026-12-15T10:00:00.000Z", what: "no id" }] };
  notePending(s, s.log[0]);
  assert.deepEqual(s.pending.map((e) => e.id), ["evt_old_0001", "evt_old_0002"], "oldest first, the new line once");
  for (let i = 0; i < PENDING_MAX + 5; i += 1) notePending(s, { id: "evt_n_" + String(i).padStart(5, "0"), at: "2026-12-16T11:00:00.000Z", what: "x" });
  assert.equal(s.pending.length, PENDING_MAX);
  assert.equal(s.pending_dropped, 7);
  assert.equal(s.pending[s.pending.length - 1].id, "evt_n_" + String(PENDING_MAX + 4).padStart(5, "0"), "the newest are kept");
  for (const bad of [null, {}, { id: "x" }]) notePending(s, bad);
  assert.equal(s.pending.length, PENDING_MAX);
  // text budget
  const big = { pending: [] };
  for (let i = 0; i < 100; i += 1) notePending(big, { id: "evt_b_" + String(i).padStart(5, "0"), at: "2026-12-16T11:00:00.000Z", what: "y".repeat(5000) });
  assert.ok(big.pending.length < 100 && big.pending.length * 2000 <= 150000 && big.pending_dropped === 100 - big.pending.length);
  // expiry: the admin doc is deleted, its receipts reach the queue
  const { env, cookie } = await setup();
  await eventsIdle();
  const back = blockObj(env, (b) => b.op === "ev" && b.args && b.args.op === "add");
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 7 }, cookie })).s, 200);
  await eventsIdle();
  back();
  const doc = adminDoc(env);
  const mine = doc.pending[doc.pending.length - 1].id;
  assert.equal(stQ(env).items.some((e) => e.id === mine), false);
  doc.expires_at = new Date(Date.now() - 1000).toISOString();
  env.STATE.m.set("admin", JSON.stringify(doc));
  await obj(env, { op: "doc_put", name: "admin", text: JSON.stringify(doc) });
  globalThis.fetch = async () => new Response(null, { status: 204 });
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 5 }, cookie })).s, 404);
  await eventsIdle();
  assert.equal(env.STATE.m.has("admin"), false);
  assert.equal(stQ(env).items.some((e) => e.id === mine), true);
});

// ---------------------------------------------------------------- B4

test("B4: a credential field is cut as a whole value, however deep it is nested; text around it stays", () => {
  const M = "inert-marker-7c1e";
  const cases = [
    `{"secret":{"a":{"b":["${M}",{"c":"${M}"}]}},"name":"keep"}`,
    `{"token":[["${M}"],{"x":{"y":"${M}"}}],"name":"keep"}`,
    `{"name":"keep","private_key":{"pem":"-----x ${M}","n":{"deep":{"deeper":{"deepest":"${M}"}}}}}`,
    `{name:"keep", password: {a: {b: '${M}'}}}`,
    `{"api_key":{"v":"} ] ${M}"},"name":"keep"}`,
    `{"cookie":{"a":[{"b":"${M}"`,
  ];
  for (const text of cases) {
    const out = scrubEvent(text);
    assert.equal(out.includes(M), false, out);
    assert.ok(out.includes(REDACTED));
    assert.equal(scrubEvent(out), out, "scrubbing twice changes nothing more");
  }
  for (const text of cases.slice(0, 5)) assert.ok(scrubEvent(text).includes("keep"), scrubEvent(text));
  assert.equal(scrubEvent(`{"secret":{"a":{"b":1}},"after":"stays"} and more text`), `{"secret":"${REDACTED}","after":"stays"} and more text`);
  for (const same of ['{"name":{"a":{"b":"kept"}},"list":[[1],[2]]}', "settings applied (deploy): AUDIT=off", "token = spaced out, password : colon, secret- dash", "list: a, key: none given"]) assert.equal(scrubEvent(same), same);
  // also at the last step before a line is written
  const plan = planFlush({ seq: 1, dropped: 0, items: [{ seq: 1, at: "2026-12-16T10:00:00.000Z", text: cases[0], id: "evt_nest_001" }] }, {});
  assert.equal(plan.flatMap((f) => f.append).join("\n").includes(M), false);
});

test("B4: a caller of /admin/control cannot give a restore label; only a real restore makes one", async () => {
  const { env } = await setup();
  const send = (source) => worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "settings", values: {}, source }) }), env, ctx);
  for (const source of ["restore save:made-up-name-4f9a", "restore latest", ` restore commit:${"a".repeat(40)}`, "RESTORE save:made-up-name-4f9a"]) {
    assert.equal((await send(source)).status, 200);
    await eventsIdle();
    assert.match(adminDoc(env).log[0].what, /^settings applied \(workflow \(other\)\): /, source);
    assert.equal(JSON.parse(env.STATE.m.get("settings")).source, "workflow (other)");
  }
  assert.equal(env.STATE.m.get("admin").includes("made-up-name"), false);
  assert.equal(QA(env).includes("made-up-name"), false);
  assert.equal(settingsSource("restore save:real-save_1"), "restore save:real-save_1", "the label a real restore makes is still a known one");
});

test("B4: the viewer's cursor is a position made by the server; nothing from the file comes back in it; every event is on exactly one page", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const P = "events/2026/W51.jsonl";
  const at = "2026-12-16T10:00:00.000Z";
  const lines = ["evt_tie_000c", "evt_tie_000a", "evt_FILE-SENTINEL_e", "evt_tie_000b", "evt_tie_000d"].map((id) => JSON.stringify({ at, text: id, seq: 4, id }));
  lines.push(JSON.stringify({ at: "2026-12-16T09:00:00.000Z", text: "older", seq: 9, id: "evt_older_01" }), JSON.stringify({ at: "2026-12-16T11:00:00.000Z", text: "newer", seq: 1 }));
  g.files.set(P, { text: lines.join("\n") + "\n" });
  const want = ["newer", "evt_tie_000d", "evt_tie_000c", "evt_tie_000b", "evt_tie_000a", "evt_FILE-SENTINEL_e", "older"];
  for (const limit of [1, 2, 3, 7]) {
    const got = [];
    let before = "";
    for (let i = 0; i < 20; i += 1) {
      const r = await raw(env, `/admin/api/events?path=${P}&limit=${limit}${before ? "&before=" + encodeURIComponent(before) : ""}`, { method: "GET", cookie });
      assert.equal(r.s, 200, r.text);
      got.push(...r.d.events.map((e) => e.text));
      assert.deepEqual(Object.keys(r.d).sort(), ["bad", "events", "key", "more", "next", "path", "rev", "size", "total"]);
      if (!r.d.more) { assert.equal(r.d.next, null); break; }
      assert.match(r.d.next, /^o\d+$/);
      assert.equal(JSON.stringify({ ...r.d, events: null }).includes("SENTINEL"), false, "no id from the file outside the event text");
      before = r.d.next;
    }
    assert.deepEqual(got.sort(), want.slice().sort(), `limit ${limit}`);
    assert.equal(got.length, want.length);
  }
  // new events appended while someone reads: the position (counted from the old end) still points at the same place
  const one = await raw(env, `/admin/api/events?path=${P}&limit=3`, { method: "GET", cookie });
  g.files.set(P, { text: lines.join("\n") + "\n" + JSON.stringify({ at: "2026-12-16T12:00:00.000Z", text: "appended", seq: 10, id: "evt_new_0001" }) + "\n" });
  const two = await raw(env, `/admin/api/events?path=${P}&limit=3&before=${one.d.next}`, { method: "GET", cookie });
  assert.deepEqual([...one.d.events, ...two.d.events].map((e) => e.text).includes("appended"), false);
  assert.equal(new Set([...one.d.events, ...two.d.events].map((e) => e.text)).size, 6, "no event twice, none skipped");
  for (const bad of ["x", "2026-12-16T11:00:00.000Z|2", "2026-12-16T11:00:00.000Z|4|evt_tie_000c", "o", "o-1", "o1.5", "o123456789", "5"]) {
    const r = await raw(env, `/admin/api/events?path=${P}&before=${encodeURIComponent(bad)}`, { method: "GET", cookie });
    assert.equal(r.s, 400, bad);
    if (bad.length > 5) assert.equal(r.text.includes(bad), false, "what was sent is not repeated");
  }
});
