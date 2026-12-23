// Weekly admin-event files, pieces 5 and 6 (first review S8, S9, S12 server side; B5 permit).
//   S8  one budget of calls to other servers for a whole cron run: the older jobs come first, the event files use
//       what is left (Cloudflare Free: 50 per run). Counted through a fetch that is handed to the jobs - nothing
//       global; unknown -> only the event files are skipped.
//   S9  the size of the file as it would be is checked BEFORE the PUT; the raw read is cut at the limit; a week
//       that is full is set aside while the other weeks are written; nothing is ever deleted.
//   B5  the queue records a permit when it clears a write, apart from the claim; a settings change after that says
//       how many writes to the old place may still start.
//   S12 Save carries the settings revision the page showed.
// Sentinels are inert test values, never real secrets.
import fs from "node:fs";
import { evInit, evApply, isoWeek, EV_PERMIT_MS, EV_PERMIT_USE_MS, EV_FULL_RETRY_MS } from "../src/admin-events.js";
import { evCall } from "../src/auth-guard.js";
import { _setCronUncounted, CRON_UNCOUNTED } from "../src/index.js";
import { eventsTick, eventsFlush, cronCalls, CRON_EXTERNAL_MAX, CRON_KEEP_FREE, CRON_MIN_CALLS } from "../src/admin-events-routes.js";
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

test("S8: the cron starts no write when the run has too few calls left - and does not use up its 10 minutes; a write never makes more calls than it was given", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await twoWeeks(env);
  await eventsIdle();
  const before = Q(env);
  assert.deepEqual(g.calls.splice(0),[`GET /repos/${REPO}`],"save verifies privacy before cron starts");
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

// ---------------------------------------------------------------- piece 6: S8 without anything global

test("S8: cronCalls counts only the calls made through ITS fetch - nothing global is replaced, a request served at the same time is not counted", async () => {
  let n = 0;
  const stub = async () => { n++; return new Response("{}"); };
  globalThis.fetch = stub;
  const a = cronCalls(), b = cronCalls();
  assert.equal(globalThis.fetch, stub, "the global fetch is left alone");
  await a.fetch("https://api.github.com/a"); await a.fetch("https://api.github.com/b");
  await fetch("https://example.com/a-live-request"); // e.g. an MCP call served by the same isolate
  await b.fetch("https://api.github.com/c");
  assert.equal(n, 4, "every call goes through unchanged");
  assert.equal(a.used(), 2); assert.equal(b.used(), 1);
  assert.equal(a.left(), CRON_EXTERNAL_MAX - CRON_KEEP_FREE - 2);
  for (let i = 0; i < 60; i++) await a.fetch("https://api.github.com/x");
  assert.equal(a.left(), 0, "never below zero");
  assert.equal(b.left(), CRON_EXTERNAL_MAX - CRON_KEEP_FREE - 1);
  assert.equal(CRON_EXTERNAL_MAX, 50, "Cloudflare Free: 50 calls to other servers per run");
  // errors of the real fetch reach the caller as they are
  globalThis.fetch = async () => { throw new Error("network down"); };
  await assert.rejects(() => cronCalls().fetch("https://api.github.com/a"), /network down/);
  const src = fs.readFileSync(new URL("../src/admin-events-routes.js", import.meta.url), "utf8") + fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.equal(/globalThis\.fetch\s*=/.test(src), false);
});

test("S8: scheduled() hands the counting fetch to every job that calls out; the event files get what they left - written when there is room, skipped when the jobs used the run's calls; a live request at the same time changes nothing", async () => {
  const idx = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const sch = idx.slice(idx.indexOf("async scheduled(event, rawEnv, ctx)"), idx.indexOf("eventsTick(env, { maxCalls:"));
  for (const line of ["adminCleanupTick(env, net.fetch)", "snapshotTick(env, net.fetch)", "housekeepingTick(env, undefined, net.fetch)", "scheduleBackstopTick(env, undefined, net.fetch)", "scheduleWatchTick(env, undefined, net.fetch)", "rerunDroppedTick(env, undefined, net.fetch)"])
    assert.ok(sch.includes(`ctx.waitUntil(${line}.catch(() => {}));`), line);
  assert.equal(sch.split("\n").filter((l) => /^\s*ctx\.waitUntil\(/.test(l)).length, 8, "the seven existing jobs plus the bounded quota sampler");
  assert.ok(sch.includes('Promise.allSettled(jobs).then(()=>quotaTick(env,net))'), 'quota sampler shares the counting fetch after prior jobs');
  assert.deepEqual(CRON_UNCOUNTED, [], "no job is left whose calls cannot be counted");

  const { env, cookie } = await setup();
  const g = github();
  let total = 0, heavy = false;
  const res = (code, obj) => new Response(obj === null ? null : JSON.stringify(obj), { status: code, headers: { "content-type": "application/json" } });
  // 45 CI runs that each need a look at their jobs: the "re-run dropped jobs" job makes 46 calls for them
  const runs = Array.from({ length: 45 }, (_, i) => ({ id: 1000 + i, workflow_id: i + 1, name: "ci", head_branch: "b" + i, head_sha: "s" + i, event: "pull_request", status: "completed", conclusion: "failure", run_attempt: 1,
    pull_requests: [{ number: i }], created_at: new Date(Date.now() - 3600000).toISOString(), updated_at: new Date(Date.now() - 3000000).toISOString() }));
  const counted = async (u, init = {}) => {
    total++;
    const p = new URL(String(u)).pathname;
    if (heavy && p === "/repos/o/r/actions/runs") return res(200, { workflow_runs: runs });
    if (heavy && /^\/repos\/o\/r\/actions\/runs\/\d+\/jobs$/.test(p)) return res(200, { jobs: [{ conclusion: "failure", steps: [{}], runner_name: "x" }] });
    return g.fetch(u, init);
  };
  globalThis.fetch = counted;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const waiting = queue(env).items.length;
  assert.ok(waiting > 0);
  const filesCalls = () => g.calls.filter((c) => c.includes("/repos/" + REPO + "/")).length;
  const sched = async (extra) => { const jobs = []; await worker.scheduled({}, env, { waitUntil: (p) => jobs.push(p) }); if (extra) jobs.push(extra()); await Promise.allSettled(jobs); assert.equal(globalThis.fetch, counted, "the global fetch is the same function before, during and after"); };
  // (1) the other jobs use the calls of this run -> the event files are not started; everything else ran
  heavy = true; total = 0;
  await sched();
  assert.ok(total >= CRON_EXTERNAL_MAX - CRON_KEEP_FREE - CRON_MIN_CALLS, "the jobs really were busy: " + total + " calls");
  assert.equal(filesCalls(), 0, "no call for the event files: " + g.calls.filter((c) => c.includes(REPO)).join(", "));
  assert.equal(queue(env).items.length, waiting); assert.equal(queue(env).claim, null, "nothing claimed, the 10 minutes not used");
  // (2) the jobs are quiet; a live request makes 40 calls in the same isolate meanwhile -> the events are written
  heavy = false; total = 0;
  env.STATE.m.delete("rerun_dropped"); for (const k of [...env.STATE.m.keys()]) if (/^(rerun|schedule_|housekeeping|hk_|backstop)/.test(k)) env.STATE.m.delete(k);
  await sched(() => Promise.all(Array.from({ length: 40 }, () => fetch("https://example.com/live-request"))));
  assert.equal(queue(env).items.length, 0, "the event files were written although 40 other calls happened in the isolate");
  assert.ok(puts(g).length >= 1);
  assert.ok(total - 40 <= CRON_EXTERNAL_MAX - CRON_KEEP_FREE, "calls of this cron run: " + (total - 40));
  // (3) the mechanism stays: a job named as not counted -> only the event files are skipped
  await save(env, cookie); await raw(env, "/admin/api/timer", { body: { minutes: 30 }, cookie });
  await eventsIdle();
  env.AUTH_GUARD.storage.get("ev").start.cron = 0;
  const n = queue(env).items.length, before = filesCalls();
  assert.ok(n > 0);
  _setCronUncounted(["someLaterJob"]);
  await sched();
  assert.equal(filesCalls(), before); assert.equal(queue(env).items.length, n);
  _setCronUncounted(null);
  await sched();
  assert.equal(queue(env).items.length, 0, "and written again once every job is counted");
});

test("S8: eventsTick with an unknown allowance writes nothing and claims nothing", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const before = Q(env);
  assert.deepEqual(g.calls.splice(0),[`GET /repos/${REPO}`],"save verifies privacy before cron starts");
  for (const maxCalls of [null, undefined, NaN, "40"]) assert.equal(await eventsTick(env, { maxCalls }), "budget_unknown");
  assert.equal(g.calls.length, 0); assert.equal(Q(env), before); assert.equal(queue(env).claim, null);
  assert.equal(await eventsTick(env, { maxCalls: 40 }), "flushed");
});

// ---------------------------------------------------------------- piece 6: B5 permits apart from the claim

test("B5: a permit outlives its claim - no second one while it is open, and a settings change counts every open one (never too low)", () => {
  let st = evInit(null);
  const step = (op) => { const r = evApply(st, { now: 1000, ...op }); st = evInit(JSON.parse(JSON.stringify(r.state))); return r.out; };
  const off = (base, now) => step({ op: "cfg_set", cfg: { on: false, repo: "a/b", branch: "main", identity: "main" }, base, now });
  step({ op: "cfg_set", cfg: { on: true, repo: "a/b", branch: "main", identity: "main" }, base: 0 });
  step({ op: "add", events: [{ id: "evt_p6_000001", at: "2026-12-16T10:00:00.000Z", text: "x" }] });
  // writer A gets its go-ahead; the answer is on its way; A's lease runs out
  const a = step({ op: "claim", by: "page", lease: 1000, new_id: "claim-A-0001" });
  assert.deepEqual(step({ op: "check", claim: a.claim, ids: ["evt_p6_000001"] }), { ok: true });
  assert.equal(st.permits.length, 1);
  const b = step({ op: "claim", by: "page", lease: 60000, new_id: "claim-B-0001", now: 5000 });
  assert.equal(b.claim, "claim-B-0001", "A's lease ran out: B has the job");
  assert.equal(st.permits.length, 1, "A's permit is still on record");
  // B asks while A's permit is open: no second go-ahead
  assert.deepEqual(step({ op: "check", claim: b.claim, ids: ["evt_p6_000001"], now: 6000 }), { stale: true, why: "permit" });
  assert.equal(st.permits.length, 1);
  // the owner switches off now: one write may still start (A's) - not zero, and not two
  let st0 = st;
  assert.equal(off(1, 7000).may_start, 1);
  st = st0;
  // A reports (its claim is gone, but its report settles its permit) -> B may get one
  assert.equal(step({ op: "done", claim: a.claim, ids: [], result: { ok: false }, now: 8000 }).why, "gone");
  assert.equal(st.permits.length, 0);
  assert.deepEqual(step({ op: "check", claim: b.claim, ids: ["evt_p6_000001"], now: 9000 }), { ok: true });
  st0 = st;
  assert.equal(off(1, 9500).may_start, 1);
  st = st0;
  // or: A never reports. Its permit runs out after EV_PERMIT_MS (A may not use a go-ahead older than EV_PERMIT_USE_MS)
  st = evInit(null);
  step({ op: "cfg_set", cfg: { on: true, repo: "a/b", branch: "main", identity: "main" }, base: 0 });
  step({ op: "add", events: [{ id: "evt_p6_000001", at: "2026-12-16T10:00:00.000Z", text: "x" }] });
  const a2 = step({ op: "claim", by: "page", lease: 1000, new_id: "claim-A-0002" });
  step({ op: "check", claim: a2.claim, ids: [] });
  const b2 = step({ op: "claim", by: "page", lease: 300000, new_id: "claim-B-0002", now: 3000 });
  assert.equal(step({ op: "check", claim: b2.claim, ids: [], now: 1000 + EV_PERMIT_MS - 1 }).why, "permit");
  assert.deepEqual(step({ op: "check", claim: b2.claim, ids: [], now: 1000 + EV_PERMIT_MS }), { ok: true });
  assert.equal(off(1, 1000 + EV_PERMIT_MS + 5).may_start, 1, "only B's is open now");
  assert.ok(EV_PERMIT_USE_MS * 2 <= EV_PERMIT_MS, "a go-ahead is usable for much less time than the queue keeps it open");
  // the same writer asking for its next file replaces its own permit (one file at a time)
  st = evInit(null);
  step({ op: "cfg_set", cfg: { on: true, repo: "a/b", branch: "main", identity: "main" }, base: 0 });
  step({ op: "add", events: [{ id: "evt_p6_000001", at: "2026-12-16T10:00:00.000Z", text: "x" }] });
  const c = step({ op: "claim", by: "page", lease: 60000, new_id: "claim-C-0001" });
  step({ op: "check", claim: c.claim, ids: [] }); step({ op: "check", claim: c.claim, ids: [], now: 1500 });
  assert.equal(st.permits.length, 1);
  assert.equal(step({ op: "progress", claim: c.claim, ids: [], now: 1600 }).ok, true);
  assert.equal(st.permits.length, 0);
  assert.equal(off(1, 1700).may_start, 0);
});

test("B5: a go-ahead that arrives late is not used by the writer - no PUT, the events stay; an open permit of an earlier writer stops the next one", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const n = queue(env).items.length;
  const r = await eventsFlush(env, { by: "page", permitUseMs: -1 }); // every answer counts as "too late"
  assert.equal(r.ok, false);
  assert.match(r.errors[0].error, /go-ahead for this write arrived too late to be used/);
  assert.equal(puts(g).length, 0, "nothing was sent");
  assert.equal(queue(env).items.length, n);
  assert.equal(queue(env).permits.length, 0, "the writer's report settled the permit it did not use");
  // an earlier writer's permit is open (its claim is long gone)
  const st = env.AUTH_GUARD.storage.get("ev");
  st.permits = [{ claim: "claim-old-0001", job: 1, at: Date.now(), until: Date.now() + 20000 }];
  const f = await flush(env, cookie);
  assert.equal(f.s, 502, f.text);
  assert.match(f.d.error, /an earlier write may still be sending its last file/);
  assert.equal(puts(g).length, 0);
  const off = await raw(env, "/admin/api/events", { body: { action: "config", on: false, repo: REPO, branch: "main", identity: "main" }, cookie });
  assert.equal(off.s, 200); assert.equal(off.d.may_start, 1, "said although no write is running right now");
  assert.match(off.d.note, /^An earlier write to the old place may not be over, and one file had already been cleared for writing: at most 1 more write to the old place may still start\./);
});

// ---------------------------------------------------------------- piece 6: S9 full weeks never hold up the others

test("S9: the queue hands out the weeks that can be written first; full weeks are set aside and come after them, the one tried longest ago first", () => {
  let st = evInit(null);
  const step = (op) => { const r = evApply(st, { now: 1000, ...op }); st = evInit(JSON.parse(JSON.stringify(r.state))); return r.out; };
  const wk = (i) => `events/2026/W${String(i).padStart(2, "0")}.jsonl`;
  step({ op: "cfg_set", cfg: { on: true, repo: "a/b", branch: "main", identity: "main" }, base: 0 });
  // one event in each of the weeks 2..7 of 2026
  step({ op: "add", events: [2, 3, 4, 5, 6, 7].map((w) => ({ id: "evt_p6_w" + String(w).padStart(5, "0"), at: new Date(Date.UTC(2026, 0, 7 + (w - 2) * 7, 10)).toISOString(), text: "w" + w })) });
  const weeksOf = (c) => [...new Set(c.items.map((e) => isoWeek(e.at).path))];
  let c = step({ op: "claim", by: "page", lease: 60000, new_id: "claim-s9-001", max_weeks: 4 });
  assert.deepEqual(weeksOf(c), [wk(2), wk(3), wk(4), wk(5)]);
  step({ op: "progress", claim: c.claim, ids: [], full: [wk(2)], now: 1100 });
  step({ op: "progress", claim: c.claim, ids: [], full: [wk(3), "not/a/week", wk(4)], now: 1200 });
  step({ op: "progress", claim: c.claim, ids: [], full: [wk(5)], now: 1300 });
  step({ op: "done", claim: c.claim, ids: [], result: { ok: false }, now: 1400 });
  assert.deepEqual(Object.keys(st.full).sort(), [wk(2), wk(3), wk(4), wk(5)]);
  // the cron: only the weeks that are not set aside
  c = step({ op: "claim", by: "cron", lease: 60000, new_id: "claim-s9-002", max_weeks: 4, now: 2000 });
  assert.deepEqual(weeksOf(c), [wk(6), wk(7)], "the full ones are not handed out again so soon");
  step({ op: "done", claim: c.claim, ids: c.items.map((e) => e.id), result: { ok: true }, now: 2100 });
  assert.equal(step({ op: "claim", by: "cron", lease: 60000, new_id: "claim-s9-003", now: 2200 }).full_only, true, "only full weeks wait: the cron has nothing to do");
  assert.equal(st.claim, null);
  // "Write now" (the owner asked): the full ones too, the one tried longest ago first
  c = step({ op: "claim", by: "page", retry_full: true, lease: 60000, new_id: "claim-s9-004", max_weeks: 2, now: 2300 });
  assert.deepEqual(weeksOf(c), [wk(2), wk(3)]);
  step({ op: "progress", claim: c.claim, ids: [], full: [wk(2), wk(3)], now: 2400 });
  step({ op: "done", claim: c.claim, ids: [], result: { ok: false }, now: 2500 });
  c = step({ op: "claim", by: "page", retry_full: true, lease: 60000, new_id: "claim-s9-005", max_weeks: 2, now: 2600 });
  assert.deepEqual(weeksOf(c), [wk(4), wk(5)], "the next two - not the same two again");
  step({ op: "done", claim: c.claim, ids: [], result: { ok: false }, now: 2700 });
  // the cron after the waiting time
  c = step({ op: "claim", by: "cron", lease: 60000, new_id: "claim-s9-006", max_weeks: 4, now: 1300 + EV_FULL_RETRY_MS });
  assert.deepEqual(weeksOf(c).sort(), [wk(4), wk(5)], "due again: those whose 6 hours are over");
  // a week whose events are gone is no longer listed
  step({ op: "done", claim: c.claim, ids: c.items.map((e) => e.id), result: { ok: true }, now: 1400 + EV_FULL_RETRY_MS });
  step({ op: "claim", by: "page", retry_full: true, lease: 60000, new_id: "claim-s9-007", now: 1500 + EV_FULL_RETRY_MS });
  assert.deepEqual(Object.keys(st.full).sort(), [wk(2), wk(3)]);
  assert.deepEqual(evApply(st, { op: "info", now: 1 }).out.full, [wk(2), wk(3)]);
});

test("S9: four full weeks ahead of a writable one - the writable week is written by the next write; the full ones keep their events and files", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  assert.equal((await flush(env, cookie)).s, 200); // this week's events are out of the way
  const wk = (i) => `events/2026/W${String(i).padStart(2, "0")}.jsonl`;
  const big = bigLine(1999990);
  for (const w of [2, 3, 4, 5]) g.files.set(wk(w), { text: big, sha: "seed" });
  await evCall(env, { op: "add", events: [2, 3, 4, 5, 6].map((w) => ({ id: "evt_p6_w" + String(w).padStart(5, "0"), at: new Date(Date.UTC(2026, 0, 7 + (w - 2) * 7, 10)).toISOString(), text: "w" + w })) });
  const f1 = await flush(env, cookie);
  assert.equal(f1.s, 502, f1.text);
  assert.ok(f1.d.blocked.length >= 3, "blocked: " + f1.d.blocked.join(", "));
  assert.equal(puts(g).length, 1, "nothing was written to a full file");
  const f2 = await flush(env, cookie);
  assert.ok(f2.d.wrote.includes(wk(6)), "the writable week is written now: " + f2.text);
  assert.match(g.files.get(wk(6)).text, /evt_p6_w00006/);
  for (const w of [2, 3, 4, 5]) assert.equal(g.files.get(wk(w)).text, big, "the full file is as it was");
  assert.equal(g.calls.some((c) => c.startsWith("DELETE ")), false);
  await flush(env, cookie);
  assert.deepEqual(queue(env).items.map((e) => e.id), [2, 3, 4, 5].map((w) => "evt_p6_w" + String(w).padStart(5, "0")), "the events of the full weeks are all still waiting");
  assert.deepEqual(Object.keys(queue(env).full).sort(), [2, 3, 4, 5].map(wk));
  // the page says so
  const get = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.deepEqual(get.d.outbox.full, [2, 3, 4, 5].map(wk));
  // the cron leaves them alone for 6 hours (no call to GitHub), then tries again
  const calls = g.calls.length;
  await raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: REPO, branch: "main", identity: "main" }, cookie });
  await eventsIdle();
  await flush(env, cookie);
  const calls2 = g.calls.length;
  env.AUTH_GUARD.storage.get("ev").start.cron = 0;
  assert.equal(await eventsTick(env, { maxCalls: 40 }), "full");
  assert.equal(g.calls.length, calls2, "no call for weeks that are set aside");
  assert.ok(calls2 >= calls);
  // the owner moved one file away: the next "Write now" writes that week
  g.files.delete(wk(3));
  const f3 = await flush(env, cookie);
  assert.ok(f3.d.wrote.includes(wk(3)), f3.text);
  assert.equal(queue(env).items.some((e) => e.id === "evt_p6_w00003"), false);
});
