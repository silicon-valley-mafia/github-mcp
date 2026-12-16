// Weekly admin-event files, piece 5 (first review S8, S9, S12 server side; B5 permit).
//   S8  one budget of calls to other servers for a whole cron run: the older jobs come first, the event files use
//       what is left (Cloudflare Free: 50 per run).
//   S9  the size of the file as it would be is checked BEFORE the PUT; the raw read is cut at the limit; a week
//       that is full waits while the other weeks are written; nothing is ever deleted.
//   B5  the queue records a permit when it clears a write; a settings change after that says how many writes to
//       the old place may still start.
//   S12 Save carries the settings revision the page showed.
// Sentinels are inert test values, never real secrets.
import { evInit, evApply } from "../src/admin-events.js";
import { evCall } from "../src/auth-guard.js";
import { eventsTick, eventsFlush, cronBudget, CRON_EXTERNAL_MAX, CRON_KEEP_FREE, CRON_MIN_CALLS } from "../src/admin-events-routes.js";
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


// ---------------------------------------------------------------- helpers of this file
const queue = (env) => env.AUTH_GUARD.storage.get("ev") || { items: [] };
const puts = (g) => g.calls.filter((c) => c.startsWith("PUT "));
const W02 = "events/2026/W02.jsonl", W07 = "events/2026/W07.jsonl";
const twoWeeks = (env) => evCall(env, { op: "add", events: [
  { id: "evt_p5_week02", at: "2026-01-07T10:00:00.000Z", text: "january" },
  { id: "evt_p5_week07", at: "2026-02-11T10:00:00.000Z", text: "february" }] });
// one valid line of exactly `bytes` bytes (with its line break)
const bigLine = (bytes) => { const head = '{"at":"2026-01-05T00:00:00.000Z","text":"', tail = '","seq":1,"id":"evt_p5_big001"}\n'; return head + "x".repeat(bytes - head.length - tail.length) + tail; };

// ---------------------------------------------------------------- S8

test("S8: cronBudget counts every call to another server while a cron run is on and puts fetch back afterwards", async () => {
  let n = 0;
  const stub = async () => { n++; return new Response("{}"); };
  globalThis.fetch = stub;
  const b = cronBudget();
  assert.notEqual(globalThis.fetch, stub, "a counting pass-through is in place");
  await fetch("https://api.github.com/a"); await fetch("https://api.github.com/b"); await fetch("https://api.github.com/c");
  assert.equal(n, 3, "the calls go through unchanged");
  assert.equal(b.used(), 3);
  assert.equal(b.left(), CRON_EXTERNAL_MAX - CRON_KEEP_FREE - 3);
  // two runs at once (two cron invocations in one isolate): both count, the first to end does not take the counter away
  const b2 = cronBudget();
  await fetch("https://api.github.com/d");
  assert.equal(b.used(), 4); assert.equal(b2.used(), 1);
  b.end();
  await fetch("https://api.github.com/e");
  assert.equal(b2.used(), 2);
  b2.end();
  assert.equal(globalThis.fetch, stub, "put back");
  for (let i = 0; i < 60; i++) { /* nothing */ }
  const b3 = cronBudget();
  for (let i = 0; i < 60; i++) await fetch("https://api.github.com/x");
  assert.equal(b3.left(), 0, "never below zero");
  b3.end();
  assert.equal(CRON_EXTERNAL_MAX, 50, "Cloudflare Free: 50 calls to other servers per run");
});

test("S8: the cron starts no write when the run has too few calls left - and does not use up its 10 minutes; a write never makes more calls than it was given", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await twoWeeks(env);
  await eventsIdle();
  const before = Q(env);
  assert.equal(await eventsTick(env, { maxCalls: CRON_MIN_CALLS - 1 }), "budget");
  assert.equal(g.calls.length, 0, "no call to GitHub");
  assert.equal(Q(env), before); assert.equal(queue(env).claim, null, "nothing claimed");
  // with a small allowance (the same 10 minutes - they were not used up): within it, the rest waits for the next run
  const r = await eventsFlush(env, { by: "cron", maxCalls: 5 });
  assert.equal(r.skipped, undefined, "it ran: " + JSON.stringify(r).slice(0, 200));
  assert.ok(r.calls <= 5, "calls made: " + r.calls);
  assert.ok(g.calls.length <= 5);
  assert.ok(r.wrote.length >= 1, "it wrote what fitted");
  assert.equal(r.more, true, "and says there is more");
  assert.ok(queue(env).items.length > 0);
  // the full allowance (next run, 10 minutes later): everything is written
  const st = env.AUTH_GUARD.storage.get("ev"); st.start.cron = 0;
  assert.equal(await eventsTick(env, { maxCalls: 40 }), "flushed");
  assert.equal(queue(env).items.length, 0);
});

test("S8: scheduled() runs the event files after the other jobs, with the calls they left - other jobs that used the run's calls leave none for it", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const sch = src.slice(src.indexOf("async scheduled(event, rawEnv, ctx)"), src.indexOf("budget.end()"));
  const lines = sch.split("\n").filter((l) => /^\s*ctx\.waitUntil\(/.test(l));
  assert.equal(lines.length, 7, "the seven older jobs are started as before, through ctx.waitUntil");
  assert.ok(sch.includes("ctx = { waitUntil: (p) => { jobs.push(p); ctx0.waitUntil(p); } };"), "every one of them is also remembered");
  assert.ok(sch.includes("ctx0.waitUntil(Promise.allSettled(jobs).then(() => eventsTick(env, { maxCalls: budget.left() }))"), "the event files wait for them and get what is left");

  const { env, cookie } = await setup();
  const g = github();
  let total = 0;
  const counted = async (...a) => { total++; return g.fetch(...a); };
  globalThis.fetch = counted;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const waiting = queue(env).items.length;
  assert.ok(waiting > 0);
  // run 1: another job of the same run makes 40 calls (here: started with the first job) -> the event files do nothing
  total = 0;
  let burned = false;
  const jobs = [];
  await worker.scheduled({}, env, { waitUntil: (p) => { jobs.push(p); if (!burned) { burned = true; jobs.push(Promise.all(Array.from({ length: 40 }, () => fetch("https://example.com/other-job")))); } } });
  await Promise.allSettled(jobs);
  assert.equal(puts(g).length, 0, "no write: " + g.calls.join(", "));
  assert.equal(queue(env).items.length, waiting, "the events wait for the next run");
  assert.ok(total <= CRON_EXTERNAL_MAX, "calls in this run: " + total);
  assert.equal(globalThis.fetch, counted, "the counter is gone after the run");
  // run 2: the other jobs are quiet -> the events are written, and the whole run stays under the limit
  total = 0;
  const jobs2 = [];
  await worker.scheduled({}, env, { waitUntil: (p) => jobs2.push(p) });
  await Promise.allSettled(jobs2);
  assert.equal(queue(env).items.length, 0, "written now");
  assert.ok(puts(g).length >= 1);
  assert.ok(total <= CRON_EXTERNAL_MAX - CRON_KEEP_FREE, "calls in this run: " + total);
  assert.equal(globalThis.fetch, counted);
});

// ---------------------------------------------------------------- S9

test("S9: a week file that would pass 2,000,000 bytes is not written to - checked before the PUT; the other weeks are written; nothing is deleted", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  const big = bigLine(1999990); // 10 bytes short of the limit: readable, but one more event does not fit
  assert.equal(Buffer.byteLength(big), 1999990);
  g.files.set(W02, { text: big, sha: "seed" });
  await twoWeeks(env);
  await eventsIdle();
  const f = await flush(env, cookie);
  assert.equal(f.s, 502, f.text);
  assert.deepEqual(f.d.blocked, [W02]);
  assert.match(f.d.error, /would have \d+ bytes, more than this server reads in one go \(2000000\); nothing was written/);
  assert.equal(g.calls.filter((c) => c.startsWith("PUT ") && c.endsWith("/W02.jsonl")).length, 0, "no PUT for the full week");
  assert.equal(g.files.get(W02).text, big, "the file is as it was");
  assert.ok(f.d.wrote.includes(W07), "the later week was written all the same: " + f.d.wrote.join(", "));
  assert.match(g.files.get(W07).text, /evt_p5_week07/);
  assert.equal(g.calls.some((c) => c.startsWith("DELETE ")), false, "never a delete");
  assert.deepEqual(queue(env).items.map((e) => e.id), ["evt_p5_week02"], "only the event of the full week is still waiting");
  // exactly at the limit is fine
  const { env: e2, cookie: c2 } = await setup();
  const g2 = github();
  globalThis.fetch = g2.fetch;
  assert.equal((await save(e2, c2)).s, 200);
  await evCall(e2, { op: "add", events: [{ id: "evt_p5_week02", at: "2026-01-07T10:00:00.000Z", text: "january" }] });
  const one = '{"at":"2026-01-07T10:00:00.000Z","text":"january","seq":1,"id":"evt_p5_week02"}\n';
  g2.files.set(W02, { text: bigLine(2000000 - Buffer.byteLength(one)), sha: "seed" });
  // seq may differ; a first try tells the real size of the new line
  const f2 = await flush(e2, c2);
  const size = g2.files.get(W02) ? Buffer.byteLength(g2.files.get(W02).text) : 0;
  assert.ok(size <= 2000000, "never a file over the limit: " + size);
  if (f2.s === 200) assert.equal(size, 2000000 - Buffer.byteLength(one) + Buffer.byteLength(g2.files.get(W02).text.split("\n").at(-2) + "\n"));
});

test("S9: a week file that turns out bigger than announced is not read to its end; it is left alone and the other weeks go on", async () => {
  const { env, cookie } = await setup();
  const g = github();
  let pulled = 0, cancelled = false;
  const chunk = new Uint8Array(65536).fill(120);
  globalThis.fetch = async (u, init = {}) => {
    const raw = /raw/.test(new Headers(init.headers || {}).get("accept") || "");
    if (raw && decodeURIComponent(new URL(String(u)).pathname).endsWith(W02)) {
      g.calls.push("GET raw " + W02);
      return new Response(new ReadableStream({ pull(c) { pulled += chunk.length; c.enqueue(chunk); }, cancel() { cancelled = true; } }, { highWaterMark: 0 }), { status: 200 }); // no content-length, never ends
    }
    return g.fetch(u, init);
  };
  assert.equal((await save(env, cookie)).s, 200);
  g.files.set(W02, { text: "small\n", sha: "seed" }); // the listing says: small
  await twoWeeks(env);
  await eventsIdle();
  const f = await flush(env, cookie);
  assert.equal(f.s, 502, f.text);
  assert.deepEqual(f.d.blocked, [W02]);
  assert.ok(pulled > 2000000 && pulled <= 2000000 + 3 * chunk.length, "read stopped right after the limit: " + pulled);
  assert.equal(cancelled, true, "the rest of the body was given up");
  assert.equal(puts(g).filter((c) => c.endsWith("/W02.jsonl")).length, 0);
  assert.ok(f.d.wrote.includes(W07));
  assert.deepEqual(queue(env).items.map((e) => e.id), ["evt_p5_week02"]);
  // a size announced in the header: not read at all
  const { gh: _unused, ...io } = await import("../src/admin-events-io.js");
  let read = false;
  const deps = { now: () => Date.now(), maxBytes: 2000000, fetch: async (u, init = {}) => /raw/.test(new Headers(init.headers || {}).get("accept") || "")
    ? new Response(new ReadableStream({ pull(c) { read = true; c.enqueue(chunk); c.close(); } }, { highWaterMark: 0 }), { status: 200, headers: { "content-length": "3000000" } })
    : new Response(JSON.stringify([{ type: "file", name: "W02.jsonl", path: W02, sha: "0".repeat(40), size: 10 }]), { status: 200, headers: { "content-type": "application/json" } }) };
  const r = await io.readWeek({ repo: REPO, branch: "main" }, "tok", W02, deps);
  assert.equal(r.too_big, true, JSON.stringify(r).slice(0, 200));
  assert.equal(r.size, 3000000);
  assert.equal(read, false, "the body was not read");
});

// ---------------------------------------------------------------- B5 permit

test("B5: the queue writes down a permit when it says yes to a write; a settings change after that names how many writes may still start (0 or 1)", () => {
  const mk = () => {
    let st = evInit(null);
    const step = (op) => { const r = evApply(st, { now: 1000, new_id: "claim-id-5", ...op }); st = evInit(JSON.parse(JSON.stringify(r.state))); return r.out; }; // through storage every time
    step({ op: "cfg_set", cfg: { on: true, repo: "a/b", branch: "main", identity: "main" }, base: 0 });
    step({ op: "add", events: [{ id: "evt_p5_000001", at: "2026-12-16T10:00:00.000Z", text: "x" }, { id: "evt_p5_000002", at: "2026-01-07T10:00:00.000Z", text: "y" }] });
    return { step, c: step({ op: "claim", by: "page", lease: 60000 }), state: () => st };
  };
  const off = { op: "cfg_set", cfg: { on: false, repo: "a/b", branch: "main", identity: "main" }, base: 1 };
  // no write was cleared yet: none can start
  let q = mk();
  let r = q.step(off);
  assert.equal(r.revoked, true); assert.equal(r.may_start, 0);
  assert.equal(q.step({ op: "check", claim: q.c.claim, ids: ["evt_p5_000001"] }).why, "superseded", "and the next question is answered no");
  // one write was cleared: exactly one may still start, no second one
  q = mk();
  assert.deepEqual(q.step({ op: "check", claim: q.c.claim, ids: ["evt_p5_000002"] }), { ok: true });
  assert.equal(q.state().claim.permit, true, "the permit is stored with the claim");
  r = q.step(off);
  assert.equal(r.revoked, true); assert.equal(r.may_start, 1);
  assert.equal(q.step({ op: "check", claim: q.c.claim, ids: ["evt_p5_000001"] }).why, "superseded");
  // that write was done and checked in: none is open
  q = mk();
  q.step({ op: "check", claim: q.c.claim, ids: ["evt_p5_000002"] });
  assert.equal(q.step({ op: "progress", claim: q.c.claim, ids: ["evt_p5_000002"] }).stale, undefined);
  assert.notEqual(q.state().claim.permit, true);
  r = q.step(off);
  assert.equal(r.may_start, 0);
  // a refused question gives no permit
  q = mk();
  assert.equal(q.step({ op: "check", claim: q.c.claim, ids: ["evt_p5_other1"] }).why, "batch");
  assert.notEqual(q.state().claim.permit, true);
  // no write running at all: nothing to say
  let st = evInit(null);
  const a = evApply(st, { now: 1, op: "cfg_set", cfg: { on: true, repo: "a/b", branch: "main", identity: "main" }, base: 0 });
  assert.equal(a.out.revoked, false); assert.equal(a.out.may_start, 0);
});

test("B5: switching off / another repository while a write runs tells the owner in the answer how many writes to the old place may still start", async () => {
  // (a) the save lands while a PUT is on its way: that one write was cleared before
  {
    const { env, cookie } = await setup();
    const g = github();
    let off = null, n = 0;
    globalThis.fetch = async (u, init = {}) => {
      if (init.method === "PUT" && !off) { n++; off = await raw(env, "/admin/api/events", { body: { action: "config", on: false, repo: REPO, branch: "main", identity: "main" }, cookie }); }
      return g.fetch(u, init);
    };
    assert.equal((await save(env, cookie)).s, 200);
    await twoWeeks(env);
    await eventsIdle();
    const f = await flush(env, cookie);
    assert.equal(off.s, 200, off.text);
    assert.equal(off.d.may_start, 1);
    assert.match(off.d.note, /^A write to the old place was still running, and one file had already been cleared for writing: at most 1 more write to the old place may still start\. Nothing after that\./);
    assert.equal(f.s, 502); assert.equal(f.d.superseded, true);
    assert.equal(puts(g).length, 1, "exactly the one write that was cleared, no second one: " + puts(g).join(", "));
  }
  // (b) the save lands while the write is still reading: nothing was cleared, nothing is written
  {
    const { env, cookie } = await setup();
    const g = github();
    let off = null;
    assert.equal((await save(env, cookie)).s, 200);
    await twoWeeks(env);
    await eventsIdle();
    globalThis.fetch = async (u, init = {}) => {
      if (!off) off = await raw(env, "/admin/api/events", { body: { action: "config", on: false, repo: REPO, branch: "main", identity: "main" }, cookie });
      return g.fetch(u, init);
    };
    const f = await flush(env, cookie);
    assert.equal(off.s, 200, off.text);
    assert.equal(off.d.may_start, 0);
    assert.match(off.d.note, /^A write to the old place was still running\. It starts no further write\./);
    assert.equal(f.s, 502);
    assert.equal(puts(g).length, 0, "no write at all after the switch-off");
  }
  // (c) no write running: no note
  {
    const { env, cookie } = await setup();
    const a = await save(env, cookie);
    assert.equal(a.s, 200);
    assert.equal("note" in a.d, false); assert.equal("may_start" in a.d, false);
  }
});

// ---------------------------------------------------------------- S12 (server side)

test("S12: Save sends the settings revision the page showed; the server compares it and changes nothing when another one is saved by now", async () => {
  const { env, cookie } = await setup();
  const cfg = { action: "config", on: true, repo: REPO, branch: "main", identity: "main" };
  for (const rev of ["1", -1, 1.5, null, {}]) {
    const bad = await raw(env, "/admin/api/events", { body: { ...cfg, rev }, cookie });
    assert.equal(bad.s, 400, JSON.stringify(rev));
    assert.match(bad.d.error, /rev must be the settings revision shown on the page/);
  }
  assert.equal(env.STATE.m.has(EVENTS_CFG_KEY), false);
  const first = await raw(env, "/admin/api/events", { body: { ...cfg, rev: 0 }, cookie });
  assert.equal(first.s, 200, first.text);
  assert.equal(first.d.cfg.rev, 1);
  await eventsIdle();
  const before = env.STATE.m.get(EVENTS_CFG_KEY), q = JSON.stringify(queue(env).cfg);
  const stale = await raw(env, "/admin/api/events", { body: { ...cfg, on: false, rev: 0 }, cookie }); // a page that still shows revision 0
  assert.equal(stale.s, 400, stale.text);
  assert.equal(stale.d.changed, true); assert.equal(stale.d.rev, 1);
  assert.match(stale.d.error, /The saved settings changed since this page loaded them\. Nothing was changed\./);
  await eventsIdle();
  assert.equal(env.STATE.m.get(EVENTS_CFG_KEY), before); assert.equal(JSON.stringify(queue(env).cfg), q);
  const ok = await raw(env, "/admin/api/events", { body: { ...cfg, on: false, rev: 1 }, cookie });
  assert.equal(ok.s, 200); assert.equal(ok.d.cfg.rev, 2); assert.equal(ok.d.cfg.on, false);
  // without rev (older page, scripts): as before
  assert.equal((await raw(env, "/admin/api/events", { body: cfg, cookie })).s, 200);
});
