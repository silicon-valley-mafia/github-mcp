// Weekly admin-event files: the wiring (admin-events-routes.js + the hooks in admin.js / index.js).
// Outbox in its own KV key, config in events_cfg, GET / POST /admin/api/events, the cron flush.
// GitHub is an in-memory contents API; nothing here talks to the network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import worker, { _resetMemory } from "../src/index.js";
import { sha256hex, adminLockFree } from "../src/admin.js";
import { OUTBOX_KEY, EVENTS_CFG_KEY, FLUSH_KEY, FLUSH_GAP_MS, noteEvent, queueEvents, eventsIdle, eventsTick, eventsFlush, loadEventsCfg, normEventsCfg, _resetEventsMemory } from "../src/admin-events-routes.js";
import { outboxAdd, OUTBOX_MAX } from "../src/admin-events.js";
import { sealToken } from "../src/extra-tokens.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa", RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx", PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff", MASTER = "master-password-long-enough";
const PAT = "main-pat-value-that-must-never-leak", REPO = "owner1/config";
const ctx = { waitUntil() {} };

// KV with optional faults: fail(key, op) -> true makes that call throw; hang(key, op) -> true makes it never answer.
function kv() {
  const m = new Map();
  const k = { m, fail: () => false, hang: () => false, puts: [],
    async get(key, t) { if (k.hang(key, "get")) await new Promise(() => {}); if (k.fail(key, "get")) throw new Error("KV get failed"); const v = m.get(key); return v === undefined ? null : (t === "json" || (t && t.type === "json") ? JSON.parse(v) : v); },
    async put(key, v) { if (k.hang(key, "put")) await new Promise(() => {}); if (k.fail(key, "put")) throw new Error("KV put failed"); k.puts.push(key); m.set(key, v); },
    async delete(key) { m.delete(key); } };
  return k;
}
async function raw(env, path, { method = "POST", body, cookie, hdr = true } = {}) {
  const h = {};
  if (body !== undefined) { h["content-type"] = "application/json"; if (hdr) h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await r.clone().text();
  let d = null; try { d = JSON.parse(text); } catch {}
  return { s: r.status, d, text };
}
async function setup() {
  _resetMemory(); _resetEventsMemory();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: PAT, STATE: kv(), ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off" };
  await worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }) }), env, ctx);
  const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
  await eventsIdle();
  return { env, cookie: (lg.headers.get("set-cookie") || "").split(";")[0] };
}
const outboxOf = (env) => JSON.parse(env.STATE.m.get(OUTBOX_KEY) || '{"seq":0,"items":[],"dropped":0}');
const adminOf = (env) => JSON.parse(env.STATE.m.get("admin"));
const others = (env) => JSON.stringify([...env.STATE.m.entries()].filter(([k]) => k !== "admin").sort());

// An in-memory GitHub: one repo, one branch, the contents API (list / raw read / PUT with sha) + App sign-in.
function github({ repo = REPO, branch = "main", status = 0 } = {}) {
  const g = { files: new Map(), calls: [], auth: [], commits: [], status, onPut: null, n: 0 };
  const res = (code, obj, h = {}) => new Response(obj === null ? null : JSON.stringify(obj), { status: code, headers: { "content-type": "application/json", ...h } });
  g.fetch = async (u, init = {}) => {
    const url = new URL(String(u));
    const method = init.method || "GET";
    const hdr = new Headers(init.headers || {});
    g.calls.push(`${method} ${url.pathname}`);
    if (url.hostname !== "api.github.com") return res(404, {});
    g.auth.push(hdr.get("authorization") || "");
    if (g.status) return res(g.status, { message: "refused by the test" });
    const p = decodeURIComponent(url.pathname);
    if (p === `/repos/${repo}/installation`) return res(200, { id: 77, account: { login: "Owner1" } });
    if (p === "/app/installations/77/access_tokens" && method === "POST") return res(201, { token: "ghs_installationtoken0123456789abcdef", expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (p === `/repos/${repo}/branches/${branch}`) return res(200, { name: branch });
    if (p === `/repos/${repo}`) return res(200, { full_name: repo });
    const pre = `/repos/${repo}/contents/`;
    if (!p.startsWith(pre)) return res(404, { message: "Not Found" });
    const path = p.slice(pre.length);
    if (method === "PUT") {
      const b = JSON.parse(init.body);
      if (g.onPut) { const f = g.onPut; g.onPut = null; await f(path); }
      const old = g.files.get(path);
      if ((old && b.sha !== old.sha) || (!old && b.sha)) return res(409, { message: "sha does not match" });
      if (b.branch !== branch) return res(404, { message: "Branch not found" });
      g.files.set(path, { text: Buffer.from(b.content, "base64").toString("utf8"), sha: `sha${++g.n}` });
      g.commits.push(b.message);
      return res(old ? 200 : 201, { content: { path } });
    }
    if (url.searchParams.get("ref") !== branch) return res(404, { message: "No commit found for the ref" });
    const f = g.files.get(path);
    if (f) return /raw/.test(hdr.get("accept") || "") ? new Response(f.text, { status: 200 }) : res(200, { type: "file", path, sha: f.sha });
    const kids = new Map();
    for (const [fp, v] of g.files) if (fp.startsWith(path + "/")) {
      const rest = fp.slice(path.length + 1), name = rest.split("/")[0];
      kids.set(name, rest.includes("/") ? { type: "dir", name, path: `${path}/${name}` } : { type: "file", name, path: fp, sha: v.sha, size: v.text.length });
    }
    return kids.size ? res(200, [...kids.values()]) : res(404, { message: "Not Found" });
  };
  return g;
}
const realFetch = globalThis.fetch;
test.beforeEach(() => { globalThis.fetch = async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); });
test.after(() => { globalThis.fetch = realFetch; });
const CFG = { action: "config", on: true, repo: REPO, branch: "main", identity: "main" };

// ---------------------------------------------------------------- 1. outbox

test("outbox: logged events also go to KV admin_events_outbox (its own key), s.log is as before", async () => {
  const { env, cookie } = await setup();
  const log0 = adminOf(env).log.map((e) => e.what);
  assert.ok(log0.some((w) => /^login ok/.test(w)) && log0.some((w) => /^enabled by workflow/.test(w)), "s.log as before");
  const o = outboxOf(env);
  assert.deepEqual(o.items.map((e) => e.text), [...log0].reverse(), "same events, oldest first");
  assert.deepEqual(o.items.map((e) => e.seq), o.items.map((_, i) => i + 1));
  assert.deepEqual(o.items.map((e) => e.at), adminOf(env).log.map((e) => e.at).reverse(), "the same times as in s.log");
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: 60 }, cookie })).s, 200);
  await eventsIdle();
  assert.match(outboxOf(env).items.at(-1).text, /^auto-off timer set/);
  const doc = adminOf(env);
  assert.deepEqual(Object.keys(doc).filter((k) => /outbox|events/i.test(k)), [], "nothing about the outbox inside the admin doc");
  assert.deepEqual(Object.keys(doc.log[0]).sort(), ["at", "what"], "a log line keeps its two fields");
  assert.ok(doc.log.length <= 50);
});

test("outbox: an event text is scrubbed before it is stored; the cap of 500 holds", async () => {
  _resetEventsMemory();
  const env = { STATE: kv() };
  const s = {};
  noteEvent(s, new Date().toISOString(), "token added ghp_abcdefghijklmnopqrstuvwxyz0123456789 password=hunter2 commit 0123456789abcdef0123456789abcdef01234567");
  queueEvents(env, s);
  await eventsIdle();
  const text = outboxOf(env).items[0].text;
  assert.doesNotMatch(text, /ghp_|hunter2/);
  assert.match(text, /\[redacted\]/);
  assert.match(text, /0123456789abcdef0123456789abcdef01234567/, "a commit id stays");
  queueEvents(env, s);
  await eventsIdle();
  assert.equal(outboxOf(env).items.length, 1, "events of a doc are handed over once");
  const s2 = {};
  for (let i = 0; i < OUTBOX_MAX + 5; i++) noteEvent(s2, new Date().toISOString(), "e" + i);
  queueEvents(env, s2);
  await eventsIdle();
  const o = outboxOf(env);
  assert.equal(o.items.length, OUTBOX_MAX);
  assert.equal(o.dropped, 6);
});

test("outbox: noteEvent / queueEvents never throw on bad input; an event of a doc that is not saved is not queued", async () => {
  _resetEventsMemory();
  const env = { STATE: kv() };
  for (const bad of [null, undefined, 1, "x"]) { noteEvent(bad, "t", "w"); queueEvents(env, bad); queueEvents(bad, {}); }
  const s = {};
  noteEvent(s, new Date().toISOString(), "never saved");
  await eventsIdle();
  assert.equal(env.STATE.m.has(OUTBOX_KEY), false);
  assert.deepEqual(env.STATE.puts, []);
});

test("mutation check: the outbox KV throws -> the save still works, s.log is still written, the login stays", async () => {
  const { env, cookie } = await setup();
  const before = env.STATE.m.get(OUTBOX_KEY);
  for (const op of ["put", "get"]) {
    env.STATE.fail = (k, o) => k === OUTBOX_KEY && o === op;
    const r = await raw(env, "/admin/api/timer", { body: { minutes: op === "put" ? 30 : 45 }, cookie });
    assert.equal(r.s, 200, `save with a failing outbox ${op}: ${r.text}`);
    await eventsIdle();
  }
  env.STATE.fail = () => false;
  const log = adminOf(env).log.map((e) => e.what);
  assert.equal(log.filter((w) => /^auto-off timer set/.test(w)).length, 2, "both events are in s.log");
  assert.ok(adminOf(env).expires_at, "the timer itself was saved");
  assert.equal(env.STATE.m.get(OUTBOX_KEY), before, "the outbox is as it was (nothing half-written)");
  assert.equal((await raw(env, "/admin/api/state", { method: "GET", cookie })).s, 200, "still logged in");
  assert.equal((await raw(env, "/admin/api/timer", { body: { minutes: null }, cookie })).s, 200);
  await eventsIdle();
  assert.match(outboxOf(env).items.at(-1).text, /^auto-off timer cleared/, "and the outbox works again afterwards");
});

test("mutation check: an outbox write that never answers does not hold up the save", async () => {
  const { env, cookie } = await setup();
  env.STATE.hang = (k, o) => k === OUTBOX_KEY && o === "put";
  const t0 = Date.now();
  const r = await raw(env, "/admin/api/timer", { body: { minutes: 30 }, cookie });
  assert.equal(r.s, 200);
  assert.ok(Date.now() - t0 < 2000, "the save did not wait for the outbox");
  assert.match(adminOf(env).log[0].what, /^auto-off timer set/);
  env.STATE.hang = () => false;
  _resetEventsMemory(); // drop the write that hangs
});

test("source pins: logEvent still writes s.log (LOG_MAX) first; saveState saves the doc before the outbox hand-over", () => {
  const adm = fs.readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.match(adm, /function logEvent\(s, what\) \{ const at = new Date\(\)\.toISOString\(\); s\.log = \[\{ at, what \}, \.\.\.\(s\.log \|\| \[\]\)\]\.slice\(0, LOG_MAX\); noteEvent\(s, at, what\); \}/);
  assert.match(adm, /async function saveState\(env, s\) \{ await env\.STATE\.put\("admin", JSON\.stringify\(s\)\); queueEvents\(env, s\); \}/);
  assert.match(adm, /const LOG_MAX = 50;/);
});

// ---------------------------------------------------------------- 2. config

test("config: default is off and empty; normEventsCfg never trusts a broken stored value", async () => {
  const env = { STATE: kv() };
  assert.deepEqual(await loadEventsCfg(env), { on: false, repo: "", branch: "main", identity: "main" });
  for (const bad of [null, 1, "x", [], { on: true }, { on: true, repo: "not a repo" }, { on: true, repo: "a/b", branch: "../x" }]) assert.equal(normEventsCfg(bad).on, false, JSON.stringify(bad));
  assert.deepEqual(normEventsCfg({ on: true, repo: "a/b" }), { on: true, repo: "a/b", branch: "main", identity: "main" });
  assert.equal(normEventsCfg({ on: "yes", repo: "a/b" }).on, false, "on must be exactly true");
  env.STATE.fail = () => true;
  assert.equal((await loadEventsCfg(env)).on, false, "a KV problem reads as off");
});

test("contract: /admin/api/events needs a session (401), POST needs x-admin + JSON (400), page off -> 404", async () => {
  const { env, cookie } = await setup();
  assert.equal((await raw(env, "/admin/api/events", { method: "GET" })).s, 401);
  assert.equal((await raw(env, "/admin/api/events", { body: CFG })).s, 401);
  assert.equal((await raw(env, "/admin/api/events", { body: CFG, cookie, hdr: false })).s, 400);
  assert.equal(env.STATE.m.has(EVENTS_CFG_KEY), false);
  _resetMemory();
  const off = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", STATE: kv() };
  assert.equal((await raw(off, "/admin/api/events", { method: "GET" })).s, 404);
  assert.equal((await raw(off, "/admin/api/events", { body: CFG })).s, 404);
});

test("contract: POST with a missing or wrong field -> 400 {error} and nothing stored changes", async () => {
  const { env, cookie } = await setup();
  assert.equal((await raw(env, "/admin/api/events", { body: CFG, cookie })).s, 200);
  await eventsIdle();
  const before = others(env), log = adminOf(env).log.length;
  const bad = [{}, { action: "__nope__" }, { on: true, repo: REPO }, { action: "config" }, { action: "config", repo: REPO }, { action: "config", on: true },
    { action: "config", on: "true", repo: REPO }, { action: "config", on: true, repo: "" }, { action: "config", on: true, repo: "   " }, { action: "config", on: true, repo: "no-slash" },
    { action: "config", on: true, repo: ["a/b"] }, { action: "config", on: true, repo: REPO, branch: "../evil" }, { action: "config", on: true, repo: REPO, branch: 5 },
    { action: "config", on: true, repo: REPO, identity: "no such token!" }, { action: "config", on: true, repo: REPO, identity: "not-on-the-token-page" }, { action: ["flush"] }, []];
  for (const b of bad) {
    const r = await raw(env, "/admin/api/events", { body: b, cookie });
    assert.equal(r.s, 400, JSON.stringify(b) + " -> " + r.text);
    assert.equal(typeof r.d.error, "string");
  }
  await eventsIdle();
  assert.equal(others(env), before, "config, outbox and every other key unchanged");
  assert.equal(adminOf(env).log.length, log, "no event logged for a refused request");
  assert.deepEqual(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)), { on: true, repo: REPO, branch: "main", identity: "main" });
});

test("config: save, defaults, switch off, clear; each save is one line in Recent admin events", async () => {
  const { env, cookie } = await setup();
  const g0 = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(g0.s, 200);
  for (const k of ["cfg", "outbox", "last", "identities", "weeks"]) assert.ok(k in g0.d, "GET key " + k);
  assert.deepEqual(g0.d.cfg, { on: false, repo: "", branch: "main", identity: "main" });
  assert.deepEqual(g0.d.weeks, []);
  assert.deepEqual(g0.d.identities, ["main"]);
  assert.equal(g0.d.outbox.count, outboxOf(env).items.length);
  const r = await raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: ` ${REPO} `, branch: "refs/heads/history" }, cookie });
  assert.equal(r.s, 200, r.text);
  assert.deepEqual(r.d, { ok: true, cfg: { on: true, repo: REPO, branch: "history", identity: "main" } });
  assert.match(adminOf(env).log[0].what, /^event files: ON, repo owner1\/config, branch history, identity main$/);
  const off = await raw(env, "/admin/api/events", { body: { action: "config", on: false, repo: REPO }, cookie });
  assert.deepEqual(off.d.cfg, { on: false, repo: REPO, branch: "main", identity: "main" });
  const clear = await raw(env, "/admin/api/events", { body: { action: "config", on: false, repo: "" }, cookie });
  assert.deepEqual(clear.d.cfg, { on: false, repo: "", branch: "main", identity: "main" });
  assert.match(adminOf(env).log[0].what, /^event files: OFF$/);
  assert.equal((await raw(env, "/admin/api/state", { method: "GET", cookie })).s, 200, "no new login asked");
});

test("lock-free: POST /admin/api/events skips the state lock (admin-slow lock); it is in the one pinned list", async () => {
  const rq = (path, body, h = {}, method = "POST") => new Request("https://x" + path, { method, headers: { "content-type": "application/json", "x-admin": "1", ...h }, body: method === "GET" ? undefined : JSON.stringify(body) });
  assert.equal(await adminLockFree(rq("/admin/api/events", { action: "flush" }), "/admin/api/events"), true);
  assert.equal(await adminLockFree(rq("/admin/api/events", CFG), "/admin/api/events"), true);
  assert.equal(await adminLockFree(rq("/admin/api/events", CFG, { "x-admin": "" }), "/admin/api/events"), false, "no page header -> locked path (which refuses it)");
  assert.equal(await adminLockFree(rq("/admin/api/events", null, {}, "GET"), "/admin/api/events"), false, "a GET takes no lock at all");
  assert.equal(await adminLockFree(rq("/admin/api/eventsx", CFG), "/admin/api/eventsx"), false);
  const adm = fs.readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.match(adm, /const LOCK_FREE_PATHS = new Set\(\["\/admin\/api\/listed", "\/admin\/api\/runner-settings", "\/admin\/api\/repos", "\/admin\/api\/wake", "\/admin\/api\/events"\]\);/, "the ONE lock-free list");
  assert.doesNotMatch(adm, /LOCK_FREE_EVENTS/);
  const body = adm.slice(adm.indexOf('path === "/admin/api/events" && request.method === "POST"'), adm.indexOf("// #135 status panel"));
  assert.ok(body.length > 50 && body.length < 600);
  assert.match(body, /await logLocked\(env, r\.log\)/, "its event line takes the state lock only for its own write");
  assert.doesNotMatch(body, /saveState\(env, s\)/, "never saves the admin doc it read without the lock");
});

// ---------------------------------------------------------------- 3. flush + reading

test("flush: writes the outbox to the week file, empties it, stores the time; GET lists and reads the week", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await raw(env, "/admin/api/events", { body: { action: "flush" }, cookie })).s, 400, "no repo set yet");
  assert.equal(g.calls.length, 0);
  assert.equal((await raw(env, "/admin/api/events", { body: CFG, cookie })).s, 200);
  await eventsIdle();
  const queued = outboxOf(env).items;
  assert.ok(queued.length >= 3);
  const r = await raw(env, "/admin/api/events", { body: { action: "flush" }, cookie });
  assert.equal(r.s, 200, r.text);
  assert.equal(r.d.ok, true);
  assert.equal(r.d.left, 0);
  assert.equal(r.d.wrote.length, 1);
  const path = r.d.wrote[0];
  assert.match(path, /^events\/\d{4}\/W\d{2}\.jsonl$/);
  const lines = g.files.get(path).text.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines, queued, "one JSON line per event, as queued");
  assert.match(g.commits[0], /^admin events \d{4}-W\d{2}$/);
  assert.ok(g.auth.every((a) => a === `Bearer ${PAT}`), "the main token is used");
  assert.equal(outboxOf(env).items.length, 0);
  assert.equal(outboxOf(env).seq, queued.at(-1).seq, "the counter is kept");
  const last = JSON.parse(env.STATE.m.get(FLUSH_KEY));
  assert.equal(last.ok, true); assert.equal(last.by, "page"); assert.deepEqual(last.wrote, [path]); assert.ok(Number.isFinite(last.ms));
  // again: nothing to write, no GitHub call
  const n = g.calls.length;
  const again = await raw(env, "/admin/api/events", { body: { action: "flush" }, cookie });
  assert.deepEqual(again.d, { ok: true, wrote: [], left: 0 });
  assert.equal(g.calls.length, n);
  // list
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(list.s, 200);
  assert.deepEqual(list.d.weeks.map((w) => w.path), [path]);
  assert.equal(list.d.cfg.on, true);
  assert.equal(list.d.last.ok, true);
  assert.equal(list.d.outbox.count, 0);
  // one week, newest first, paged
  const p1 = await raw(env, `/admin/api/events?path=${encodeURIComponent(path)}&limit=2`, { method: "GET", cookie });
  assert.equal(p1.s, 200, p1.text);
  assert.equal(p1.d.path, path);
  assert.equal(p1.d.total, queued.length);
  assert.equal(p1.d.events.length, 2);
  assert.equal(p1.d.events[0].seq, queued.at(-1).seq, "newest first");
  assert.equal(p1.d.more, true);
  const p2 = await raw(env, `/admin/api/events?path=${encodeURIComponent(path)}&limit=2&before=${encodeURIComponent(p1.d.next)}`, { method: "GET", cookie });
  assert.equal(p2.d.events[0].seq, queued.at(-3).seq, "the next page goes on where the first ended");
  // bad requests
  for (const bad of ["events/2026/W99.jsonl", "../admin", "events/2026/W51.jsonl/x", "", "/events/2026/W51.jsonl"]) assert.equal((await raw(env, `/admin/api/events?path=${encodeURIComponent(bad)}`, { method: "GET", cookie })).s, 400, bad);
  assert.equal((await raw(env, `/admin/api/events?path=${encodeURIComponent(path)}&limit=0`, { method: "GET", cookie })).s, 400);
  assert.equal((await raw(env, "/admin/api/events?path=events/1999/W01.jsonl", { method: "GET", cookie })).s, 404);
});

test("GET never writes: listing and reading change no KV key", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  await raw(env, "/admin/api/events", { body: CFG, cookie });
  await raw(env, "/admin/api/events", { body: { action: "flush" }, cookie });
  await eventsIdle();
  const path = [...g.files.keys()][0];
  const before = JSON.stringify([...env.STATE.m.entries()].sort()), puts = env.STATE.puts.length;
  const writes = () => g.calls.filter((c) => /^(PUT|POST|PATCH|DELETE) /.test(c)).length, w0 = writes(), c0 = g.calls.length;
  for (const q of ["", `?path=${path}`, "?path=events/1999/W01.jsonl", "?path=nope"]) await raw(env, "/admin/api/events" + q, { method: "GET", cookie });
  await eventsIdle();
  assert.equal(JSON.stringify([...env.STATE.m.entries()].sort()), before);
  assert.equal(env.STATE.puts.length, puts);
  assert.equal(writes(), w0, "no write to GitHub from a GET");
  assert.ok(g.calls.length > c0, "and the GETs did reach GitHub");
});

test("flush: an event logged while GitHub is being written stays in the outbox (nothing is lost)", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  await raw(env, "/admin/api/events", { body: CFG, cookie });
  await eventsIdle();
  const n = outboxOf(env).items.length;
  g.onPut = async () => { env.STATE.m.set(OUTBOX_KEY, JSON.stringify(outboxAdd(outboxOf(env), { at: new Date().toISOString(), text: "logged during the flush" }))); };
  const r = await raw(env, "/admin/api/events", { body: { action: "flush" }, cookie });
  assert.equal(r.s, 200, r.text);
  assert.equal(r.d.left, 1);
  const o = outboxOf(env);
  assert.deepEqual(o.items.map((e) => e.text), ["logged during the flush"]);
  assert.equal(o.items[0].seq, n + 1);
  assert.equal(g.files.get(r.d.wrote[0]).text.trim().split("\n").length, n);
});

test("flush: GitHub refuses -> 502 {error}, the outbox is kept, no token in the answer or in KV", async () => {
  const { env, cookie } = await setup();
  const g = github({ status: 403 });
  globalThis.fetch = g.fetch;
  await raw(env, "/admin/api/events", { body: CFG, cookie });
  await eventsIdle();
  const before = env.STATE.m.get(OUTBOX_KEY);
  const r = await raw(env, "/admin/api/events", { body: { action: "flush" }, cookie });
  assert.equal(r.s, 502, r.text);
  assert.equal(typeof r.d.error, "string");
  assert.equal(r.d.stopped, true);
  assert.equal(env.STATE.m.get(OUTBOX_KEY), before, "every event still queued");
  assert.equal(JSON.parse(env.STATE.m.get(FLUSH_KEY)).ok, false);
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(list.s, 200, "the page still gets config and numbers");
  assert.equal(typeof list.d.weeks_error, "string");
  assert.deepEqual(list.d.weeks, []);
  const all = r.text + list.text + [...env.STATE.m.entries()].filter(([k]) => k !== "extra_tokens").map(([, v]) => v).join("\n");
  assert.equal(all.includes(PAT), false, "the token value is nowhere");
  // GitHub down altogether
  globalThis.fetch = async () => { throw new Error("network down " + PAT); };
  const down = await raw(env, "/admin/api/events", { body: { action: "flush" }, cookie });
  assert.equal(down.s, 502);
  assert.equal(down.text.includes(PAT), false);
  assert.equal(env.STATE.m.get(OUTBOX_KEY), before);
  assert.equal((await raw(env, "/admin/api/state", { method: "GET", cookie })).s, 200, "still logged in");
});

test("identity: a PAT and an App from the token page are used (opened with RUNNER_KEY); an App token is cached; no secret comes back", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  const EXTRA = "extra-pat-value-0123456789";
  env.STATE.m.set("extra_tokens", JSON.stringify({ version: 1, tokens: [{ name: "cfgbot", ...(await sealToken(RUNNER_KEY, EXTRA)) }, { name: "histapp", kind: "app", app_id: "12345", ...(await sealToken(RUNNER_KEY, pem)), approved: { 77: { account: "owner1" } } }] }));
  const seen = [];
  const say = (r) => { seen.push(r.text); return r; };
  assert.equal(say(await raw(env, "/admin/api/events", { body: { ...CFG, identity: "cfgbot" }, cookie })).s, 200);
  await eventsIdle();
  assert.equal(say(await raw(env, "/admin/api/events", { body: { action: "flush" }, cookie })).s, 200);
  assert.ok(g.auth.length > 0 && g.auth.every((a) => a === `Bearer ${EXTRA}`), "the chosen PAT, not the main token");
  g.auth.length = 0; g.calls.length = 0;
  assert.equal(say(await raw(env, "/admin/api/events", { body: { ...CFG, identity: "histapp" }, cookie })).s, 200);
  await eventsIdle();
  const f1 = say(await raw(env, "/admin/api/events", { body: { action: "flush" }, cookie }));
  assert.equal(f1.s, 200, f1.text);
  assert.equal(g.calls.filter((c) => /access_tokens/.test(c)).length, 1);
  assert.ok(g.auth.some((a) => a === "Bearer ghs_installationtoken0123456789abcdef"), "the installation token writes");
  assert.equal(g.auth.some((a) => a === `Bearer ${PAT}` || a === `Bearer ${EXTRA}`), false);
  const list = say(await raw(env, "/admin/api/events", { method: "GET", cookie }));
  assert.deepEqual(list.d.identities, ["main", "cfgbot", "histapp"]);
  assert.equal(g.calls.filter((c) => /access_tokens/.test(c)).length, 2, "reading uses a token of its own (read only), made once");
  say(await raw(env, "/admin/api/events", { method: "GET", cookie }));
  assert.equal(g.calls.filter((c) => /access_tokens/.test(c)).length, 2, "both App tokens are taken from the cache");
  const text = seen.join("\n") + env.STATE.m.get(FLUSH_KEY) + env.STATE.m.get(OUTBOX_KEY) + env.STATE.m.get("admin") + env.STATE.m.get(EVENTS_CFG_KEY);
  for (const secret of [PAT, EXTRA, "ghs_installationtoken", "PRIVATE KEY"]) assert.equal(text.includes(secret), false, secret);
  // a token that was removed from the token page
  env.STATE.m.set("extra_tokens", JSON.stringify({ version: 2, tokens: [] }));
  await raw(env, "/admin/api/timer", { body: { minutes: 5 }, cookie });
  await eventsIdle();
  const gone = await raw(env, "/admin/api/events", { body: { action: "flush" }, cookie });
  assert.equal(gone.s, 502);
  assert.match(gone.d.error, /histapp/);
  assert.ok(outboxOf(env).items.length > 0, "the events stay queued");
});

// ---------------------------------------------------------------- 4. cron

test("cron: skips when off, when the outbox is empty and within 10 minutes of the last try; flushes otherwise", async () => {
  _resetEventsMemory();
  const env = { MCP_GH_PAT: PAT, RUNNER_KEY, STATE: kv() };
  const g = github();
  let now = Date.parse("2026-12-16T10:00:00Z");
  const opts = { fetch: g.fetch, now: () => now };
  const add = (text) => env.STATE.m.set(OUTBOX_KEY, JSON.stringify(outboxAdd(outboxOf(env), { at: new Date(now).toISOString(), text })));
  add("first");
  assert.equal(await eventsTick(env, opts), "off", "no config -> off");
  env.STATE.m.set(EVENTS_CFG_KEY, JSON.stringify({ on: false, repo: REPO, branch: "main", identity: "main" }));
  assert.equal(await eventsTick(env, opts), "off", "switched off");
  assert.equal(g.calls.length, 0, "off: not one GitHub call");
  assert.equal(env.STATE.m.has(FLUSH_KEY), false);
  assert.equal(outboxOf(env).items.length, 1, "off: the outbox is kept");
  env.STATE.m.set(EVENTS_CFG_KEY, JSON.stringify({ on: true, repo: REPO, branch: "main", identity: "main" }));
  assert.equal(await eventsTick(env, opts), "flushed");
  assert.equal(g.commits.length, 1);
  assert.equal(JSON.parse(env.STATE.m.get(FLUSH_KEY)).by, "cron");
  assert.equal(outboxOf(env).items.length, 0);
  add("second");
  now += FLUSH_GAP_MS - 1000;
  const calls = g.calls.length;
  assert.equal(await eventsTick(env, opts), "wait", "within 10 minutes");
  assert.equal(g.calls.length, calls);
  assert.equal(outboxOf(env).items.length, 1);
  now += 1000;
  assert.equal(await eventsTick(env, opts), "flushed", "10 minutes later");
  assert.equal(g.commits.length, 2);
  now += FLUSH_GAP_MS;
  const c2 = g.calls.length;
  assert.equal(await eventsTick(env, opts), "empty");
  assert.equal(g.calls.length, c2, "empty: not one GitHub call");
  // a failed try also counts for the 10 minutes
  add("third");
  g.status = 500;
  assert.equal(await eventsTick(env, opts), "error");
  const c3 = g.calls.length;
  now += 60000;
  assert.equal(await eventsTick(env, opts), "wait");
  assert.equal(g.calls.length, c3);
  g.status = 0; now += FLUSH_GAP_MS;
  assert.equal(await eventsTick(env, opts), "flushed");
  assert.equal(outboxOf(env).items.length, 0);
  assert.equal([...g.files.values()][0].text.trim().split("\n").length, 3, "all three events are in the file, each once");
});

test("cron: eventsTick and eventsFlush never throw (no STATE, KV down, fetch throwing)", async () => {
  _resetEventsMemory();
  assert.equal(await eventsTick(null), "off");
  assert.equal(await eventsTick({}), "off");
  const env = { MCP_GH_PAT: PAT, STATE: kv() };
  env.STATE.m.set(EVENTS_CFG_KEY, JSON.stringify({ on: true, repo: REPO, branch: "main", identity: "main" }));
  env.STATE.m.set(OUTBOX_KEY, JSON.stringify(outboxAdd(null, { at: "2026-12-16T10:00:00Z", text: "x" })));
  assert.equal(await eventsTick(env, { fetch: async () => { throw new Error("boom"); } }), "error");
  assert.equal(outboxOf(env).items.length, 1);
  env.STATE.fail = (k, o) => k === FLUSH_KEY && o === "get";
  assert.equal(await eventsTick(env, { fetch: async () => { throw new Error("boom"); } }), "error");
  env.STATE.fail = () => true;
  assert.equal(await eventsTick(env), "off", "config cannot be read -> off");
  const r = await eventsFlush(env, { cfg: { on: true, repo: REPO, branch: "main", identity: "main" } });
  assert.equal(typeof r.error, "string");
});

test("cron: scheduled() runs the flush and a failing flush leaves the other jobs alone", async () => {
  _resetMemory(); _resetEventsMemory();
  const env = { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/r", MCP_GH_PAT: PAT, STATE: kv(), AUDIT: "off" };
  env.STATE.m.set(EVENTS_CFG_KEY, JSON.stringify({ on: true, repo: REPO, branch: "main", identity: "main" }));
  env.STATE.m.set(OUTBOX_KEY, JSON.stringify(outboxAdd(null, { at: "2026-12-16T10:00:00Z", text: "from the cron test" })));
  const run = async () => { const jobs = []; await worker.scheduled({}, env, { waitUntil: (p) => jobs.push(p) }); const done = await Promise.allSettled(jobs); return { jobs, done }; };
  const g = github();
  globalThis.fetch = g.fetch;
  const a = await run();
  assert.ok(a.done.every((d) => d.status === "fulfilled"));
  assert.equal(g.files.get("events/2026/W51.jsonl").text, '{"at":"2026-12-16T10:00:00.000Z","text":"from the cron test","seq":1}\n');
  assert.equal(outboxOf(env).items.length, 0);
  // GitHub throwing and the events keys failing: scheduled() still finishes, every job settles without an error
  env.STATE.m.delete(FLUSH_KEY);
  env.STATE.m.set(OUTBOX_KEY, JSON.stringify(outboxAdd(outboxOf(env), { at: "2026-12-16T11:00:00Z", text: "second" })));
  globalThis.fetch = async () => { throw new Error("network down"); };
  const b = await run();
  assert.equal(b.jobs.length, a.jobs.length);
  assert.ok(b.done.every((d) => d.status === "fulfilled"));
  assert.equal(outboxOf(env).items.length, 1, "kept for the next try");
  env.STATE.fail = (k) => k === EVENTS_CFG_KEY || k === OUTBOX_KEY || k === FLUSH_KEY;
  const c = await run();
  assert.ok(c.done.every((d) => d.status === "fulfilled"));
  const idx = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(idx, /ctx\.waitUntil\(eventsTick\(env\)\.catch\(\(\) => \{\}\)\);/, "own waitUntil, own catch");
  assert.match(idx, /try \{ ctx\.waitUntil\(eventsIdle\(\)\); \} catch \{\}/);
});
