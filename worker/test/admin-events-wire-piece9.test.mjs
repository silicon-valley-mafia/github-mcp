// Weekly admin-event files, piece 8b (gaOA01 re-review f3885baf..a5bbba84: S9 forward progress, S12 truthful outcome).
//   S9  every week that still has events queued can carry a "full" marker (as many as the queue can hold), the
//       marker belongs to repo@branch, and the writer works in the order the queue chose: writable weeks first.
//   S12 every "Write now" click carries an id; what it led to is kept under that id in the queue object and can be
//       asked for. The card never concludes anything from the last write of someone else.
// Sentinels are inert test values, never real secrets.
import { evInit, evApply, isoWeek, EV_FULL_MAX, EV_FULL_RETRY_MS, OUTBOX_MAX, EV_OPS_MAX } from "../src/admin-events.js";
import { evCall } from "../src/auth-guard.js";
import { eventsFlush } from "../src/admin-events-routes.js";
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


const queue = (env) => env.AUTH_GUARD.storage.get("ev") || { items: [] };
const puts = (g) => g.calls.filter((c) => c.startsWith("PUT "));
const wk = (i) => `events/2026/W${String(i).padStart(2, "0")}.jsonl`;
const evOf = (w, text = "w" + w) => ({ id: "evt_p9_w" + String(w).padStart(5, "0"), at: new Date(Date.UTC(2026, 0, 7 + (w - 2) * 7, 10)).toISOString(), text }); // one event in week w of 2026 (2..50)
const bigLine = (bytes) => { const head = '{"at":"2026-01-05T00:00:00.000Z","text":"', tail = '","seq":1,"id":"evt_p9_big001"}\n'; return head + "x".repeat(bytes - head.length - tail.length) + tail; };
const CFG_ON = { on: true, repo: "a/b", branch: "main", identity: "main" };

// ---------------------------------------------------------------- S9

test("S9: 64 full weeks ahead of one writable week - every full week gets its marker (no limit below the queue's own), the writable week is written within 17 runs, and afterwards it always comes first", () => {
  let st = evInit(null), n = 0;
  const step = (op) => { const r = evApply(st, { now: 1000, ...op }); st = evInit(JSON.parse(JSON.stringify(r.state))); return r.out; };
  step({ op: "cfg_set", cfg: CFG_ON, base: 0 });
  // 65 different weeks, one event each; the last one is the only week whose file can be written
  const all = Array.from({ length: 65 }, (_, i) => ({ id: "evt_p9_" + String(i).padStart(6, "0"), at: new Date(Date.UTC(2025, 0, 6 + 7 * i, 10)).toISOString(), text: "e" + i }));
  assert.equal(step({ op: "add", events: all }).added, 65);
  const pathOf = (e) => isoWeek(e.at).path;
  const healthy = pathOf(all[64]);
  assert.equal(new Set(all.map(pathOf)).size, 65);
  assert.ok(EV_FULL_MAX >= OUTBOX_MAX, "a marker for every week the queue can hold");
  // the writer: a full week is reported full; the healthy week is written (its events leave the queue)
  const run = (now, by = "cron") => {
    const c = step({ op: "claim", by, lease: 60000, new_id: "claim-p9-" + String(++n).padStart(4, "0"), max_weeks: 4, now });
    if (!c.claim) return c;
    const wrote = [];
    for (const p of c.order) {
      if (p === healthy || wrote.extra === p) { step({ op: "progress", claim: c.claim, ids: c.items.filter((e) => pathOf(e) === p).map((e) => e.id), now: now + 10 }); wrote.push(p); }
      else step({ op: "progress", claim: c.claim, ids: [], full: [p], now: now + 10 });
    }
    step({ op: "done", claim: c.claim, ids: [], result: { ok: wrote.length > 0, wrote }, now: now + 20 });
    return { order: c.order, wrote };
  };
  let runs = 0, t = 1000, done = false;
  while (!done && runs < 40) { runs += 1; t += 600000; done = run(t).wrote.includes(healthy); }
  assert.equal(done, true);
  assert.ok(runs <= 17, "written after " + runs + " runs (4 weeks a run)");
  assert.equal(Object.keys(st.full).length, 64, "all 64 full weeks are marked - none is left to take a slot again and again");
  assert.equal(st.items.length, 64, "their events all still wait");
  // nothing writable waits, nothing is due: the cron has nothing to do
  for (let i = 0; i < 20; i += 1) { t += 600000; const c = step({ op: "claim", by: "cron", lease: 60000, new_id: "claim-p9-idle" + i, max_weeks: 4, now: t }); assert.equal(c.full_only, true); }
  assert.equal(st.items.length, 64);
  // six hours later every marker is due again - and a new event in a new week arrived: that week is FIRST in the order
  const fresh = { id: "evt_p9_fresh01", at: new Date(Date.UTC(2026, 5, 3, 10)).toISOString(), text: "fresh" };
  step({ op: "add", events: [fresh] });
  t += EV_FULL_RETRY_MS;
  const c = step({ op: "claim", by: "cron", lease: 60000, new_id: "claim-p9-due001", max_weeks: 4, now: t });
  assert.equal(c.order[0], pathOf(fresh), "what can be written comes before every retry");
  assert.equal(c.order.length, 4);
  const tried = c.order.slice(1).map((p) => st.full[p].at);
  const others = Object.keys(st.full).filter((p) => !c.order.includes(p)).map((p) => st.full[p].at);
  assert.ok(Math.max(...tried) <= Math.min(...others), "the retries are the weeks tried longest ago");
  assert.deepEqual(c.items.map((e) => pathOf(e)).sort(), [...c.order].sort(), "the job's events are exactly those weeks'");
});

test("S9: a marker belongs to the place the file was full in - another repository or branch starts without it; the same place keeps it", () => {
  let st = evInit(null);
  const step = (op) => { const r = evApply(st, { now: 1000, ...op }); st = evInit(JSON.parse(JSON.stringify(r.state))); return r.out; };
  step({ op: "cfg_set", cfg: CFG_ON, base: 0 });
  step({ op: "add", events: [evOf(2), evOf(7)] });
  let c = step({ op: "claim", by: "cron", lease: 60000, new_id: "claim-p9-d0001" });
  step({ op: "progress", claim: c.claim, ids: [], full: [wk(2)] });
  step({ op: "done", claim: c.claim, ids: [evOf(7).id], result: { ok: true, wrote: [wk(7)] } });
  assert.deepEqual(st.full[wk(2)].dest, "a/b@main");
  assert.deepEqual(evApply(st, { op: "info", now: 2000 }).out.full, [wk(2)]);
  // switching off and on again in the same place: kept
  step({ op: "cfg_set", cfg: { ...CFG_ON, on: false }, base: 1 }); step({ op: "cfg_set", cfg: CFG_ON, base: 2 });
  assert.deepEqual(Object.keys(st.full), [wk(2)]);
  assert.equal(step({ op: "claim", by: "cron", lease: 60000, new_id: "claim-p9-d0002", now: 2000 }).full_only, true);
  // another branch: the marker is gone, the week is handed out at once
  step({ op: "cfg_set", cfg: { ...CFG_ON, branch: "history" }, base: 3 });
  assert.deepEqual(st.full, {});
  assert.equal(evApply(st, { op: "info", now: 2000 }).out.full, undefined);
  c = step({ op: "claim", by: "cron", lease: 60000, new_id: "claim-p9-d0003", now: 3000 });
  assert.deepEqual(c.order, [wk(2)]);
  step({ op: "progress", claim: c.claim, ids: [], full: [wk(2)], now: 3100 });
  step({ op: "done", claim: c.claim, ids: [], result: { ok: false }, now: 3200 });
  assert.equal(st.full[wk(2)].dest, "a/b@history");
  // another repository (also through the KV-copy path "cfg"): gone again
  step({ op: "cfg", cfg: { ...CFG_ON, repo: "a/other", rev: 9 } });
  assert.deepEqual(st.full, {});
  // a marker of another place that is still stored somehow is never used
  st.full[wk(2)] = { at: 1, until: 9e15, n: 1, dest: "a/b@main" };
  c = step({ op: "claim", by: "cron", lease: 60000, new_id: "claim-p9-d0004", now: 4000 });
  assert.deepEqual(c.order, [wk(2)]);
  assert.deepEqual(st.full, {});
  // and one without a place (stored by an older draft) is dropped when the state is read
  assert.deepEqual(evInit({ full: { [wk(3)]: { at: 1, until: 2, n: 1 } } }).full, {});
});

test("S9: with 4 calls left, a due retry of a full week does not take the run - the writable week is written first; nothing is re-sorted on the way to the writer", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  assert.equal((await flush(env, cookie)).s, 200); // this week's events are out of the way
  const big = bigLine(1999990);
  g.files.set(wk(2), { text: big, sha: "seed" });
  await evCall(env, { op: "add", events: [evOf(2)] });
  const f1 = await flush(env, cookie);
  assert.deepEqual(f1.d.blocked, [wk(2)]);
  assert.deepEqual(Object.keys(queue(env).full), [wk(2)]);
  // later: the retry is due, and an event of a later week waits too. The full week sorts BEFORE it by name.
  await evCall(env, { op: "add", events: [evOf(9)] });
  const st = queue(env); st.full[wk(2)].until = 0; st.start.cron = 0;
  g.calls.length = 0;
  const r = await eventsFlush(env, { by: "cron", maxCalls: 4 });
  assert.ok(r.calls <= 4, "calls: " + r.calls);
  assert.deepEqual(r.wrote, [wk(9)], "the writable week was written in this very run: " + JSON.stringify(r).slice(0, 300));
  assert.match(g.files.get(wk(9)).text, /evt_p9_w00009/);
  assert.equal(g.calls.some((c) => c.includes("W02")), false, "the full week was not even looked at before the calls ran out: " + g.calls.join(", "));
  assert.equal(r.more, true, "its retry waits for the next run");
  assert.deepEqual(queue(env).items.map((e) => e.id), [evOf(2).id]);
  assert.equal(g.files.get(wk(2)).text, big);
  // the page shows the full week; choosing another branch makes it an ordinary week again
  assert.deepEqual((await raw(env, "/admin/api/events", { method: "GET", cookie })).d.outbox.full, [wk(2)]);
  const moved = await raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: REPO, branch: "history", identity: "main" }, cookie });
  assert.equal(moved.s, 200, moved.text);
  await eventsIdle();
  assert.equal("full" in (await raw(env, "/admin/api/events", { method: "GET", cookie })).d.outbox, false);
  assert.deepEqual(queue(env).full, {});
});

// ---------------------------------------------------------------- S12: one click, one id

test("S12: what one 'Write now' click led to can be asked by its id - none / nothing / running / done; kept in the queue object, no KV write", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  const ask = (op) => raw(env, "/admin/api/events?op=" + encodeURIComponent(op), { method: "GET", cookie });
  const go = (op) => raw(env, "/admin/api/events", { body: { action: "flush", op }, cookie });
  // ids of the wrong form are refused, nothing happens
  for (const bad of ["", "x", "has space", "a".repeat(65), 7, null, {}]) assert.equal((await go(bad)).s, 400, JSON.stringify(bad));
  for (const bad of ["", "x", "bad id!"]) assert.equal((await ask(bad)).s, 400);
  assert.equal(puts(g).length, 0);
  // never seen
  assert.deepEqual((await ask("op-never-seen-1")).d, { op: "op-never-seen-1", state: "none", known: false }, "no record: NOT known (piece 8c)");
  // a write that ran: asked while it runs, and after
  let during = null, kvPuts = 0;
  const put = env.STATE.put; env.STATE.put = async (k, v, o) => { kvPuts += 1; return put.call(env.STATE, k, v, o); };
  globalThis.fetch = async (u, init = {}) => { if (init.method === "PUT" && !during) during = (await ask("op-click-0001")).d; return g.fetch(u, init); };
  const f = await go("op-click-0001");
  assert.equal(f.s, 200, f.text);
  assert.deepEqual(during, { op: "op-click-0001", state: "running", known: true });
  const done = (await ask("op-click-0001")).d;
  assert.equal(done.state, "done");
  assert.deepEqual(Object.keys(done.result).sort(), ["at", "by", "error", "ok", "wrote"]);
  assert.equal(done.result.ok, true); assert.deepEqual(done.result.wrote, f.d.wrote); assert.equal(done.result.by, "page");
  assert.equal(kvPuts, 0, "no KV write for any of this");
  env.STATE.put = put;
  // nothing was waiting
  const f2 = await go("op-click-0002");
  assert.equal(f2.s, 200); assert.deepEqual(f2.d.wrote, []);
  assert.deepEqual((await ask("op-click-0002")).d, { op: "op-click-0002", state: "nothing", known: true });
  // a write that failed: its own result, not the one before
  await evCall(env, { op: "add", events: [evOf(9)] });
  globalThis.fetch = async (u, init = {}) => (init.method === "PUT" ? new Response(JSON.stringify({ message: "nope" }), { status: 403 }) : g.fetch(u, init));
  const f3 = await go("op-click-0003");
  assert.equal(f3.s, 502);
  const r3 = (await ask("op-click-0003")).d;
  assert.equal(r3.state, "done"); assert.equal(r3.result.ok, false); assert.match(r3.result.error, /403/);
  assert.equal((await ask("op-click-0001")).d.result.ok, true, "the earlier click still has its own answer");
  // a request that was refused before anything started (old revision) leaves no record
  assert.equal((await raw(env, "/admin/api/events", { body: { action: "flush", rev: 99, op: "op-click-0004" }, cookie })).s, 400);
  assert.equal((await ask("op-click-0004")).d.state, "none");
  // the queue cannot be asked: 503, said as "not known" - never as an answer
  const real = env.AUTH_GUARD.get;
  env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: (u, init) => (JSON.parse(init.body).op === "ev" ? Promise.reject(new Error("down")) : s.fetch(u, init)) }; };
  const down = await ask("op-click-0001");
  assert.equal(down.s, 503); assert.equal(down.d.unavailable, true); assert.equal("state" in down.d, false);
  env.AUTH_GUARD.get = real;
  assert.equal(JSON.stringify([done, r3, down.d]).includes(PAT), false);
});

test("S12: a click that joined a running write is tied to THAT job; only the last EV_OPS_MAX clicks are kept; an id whose job is no longer on record is 'unknown', not a guess", () => {
  let st = evInit(null), n = 0;
  const step = (op) => { const r = evApply(st, { now: 1000, ...op }); st = evInit(JSON.parse(JSON.stringify(r.state))); return r.out; };
  const click = (id) => evApply(st, { op: "info", for: id, now: 5000 }).out.click;
  step({ op: "cfg_set", cfg: CFG_ON, base: 0 });
  step({ op: "add", events: [evOf(2), evOf(3)] });
  const a = step({ op: "claim", by: "page", lease: 60000, new_id: "claim-p9-j0001", click: "op-first-0001" });
  assert.equal(step({ op: "claim", by: "page", lease: 60000, new_id: "claim-p9-j0002", click: "op-second-001" }).busy, true);
  assert.deepEqual(click("op-second-001"), { state: "running" });
  step({ op: "done", claim: a.claim, ids: a.items.map((e) => e.id), result: { ok: true, wrote: [wk(2), wk(3)] }, now: 2000 });
  assert.equal(click("op-first-0001").state, "done"); assert.equal(click("op-first-0001").joined, undefined);
  const j = click("op-second-001");
  assert.equal(j.state, "done"); assert.equal(j.joined, true); assert.equal(j.result.job, a.job);
  assert.deepEqual(click("op-nobody-0001"), { state: "none" });
  assert.equal(evApply(st, { op: "info", now: 5000 }).out.click, undefined, "only when asked for");
  // a claim without an id notes nothing (the cron, older pages)
  const before = st.ops.length;
  step({ op: "claim", by: "cron", lease: 60000, new_id: "claim-p9-j0003", now: 3000 });
  assert.equal(st.ops.length, before);
  // a writer that never reported: its lease runs out -> "expired" until the next claim records it
  step({ op: "add", events: [evOf(4)], now: 3000 });
  step({ op: "claim", by: "page", lease: 1000, new_id: "claim-p9-j0004", click: "op-third-0001", now: 3000 });
  assert.deepEqual(evApply(st, { op: "info", for: "op-third-0001", now: 3500 }).out.click, { state: "running" });
  assert.deepEqual(evApply(st, { op: "info", for: "op-third-0001", now: 9000 }).out.click, { state: "expired" });
  // EV_OPS_MAX more clicks push the oldest out; more jobs push the first job's result out
  assert.equal(EV_OPS_MAX, 64);
  for (let i = 0; i < EV_OPS_MAX; i += 1) step({ op: "claim", by: "page", lease: 1000, new_id: "claim-p9-k" + String(i).padStart(4, "0"), click: "op-more-" + String(i).padStart(4, "0"), now: 10000 + i * 5000 });
  assert.equal(st.ops.length, EV_OPS_MAX);
  assert.deepEqual(click("op-first-0001"), { state: "none" });
  assert.equal(evApply(st, { op: "info", for: "op-more-0000", now: 10000 + EV_OPS_MAX * 5000 + 100000 }).out.click.state, "unknown", "its job's result is no longer kept: not known");
});
