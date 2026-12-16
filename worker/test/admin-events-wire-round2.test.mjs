// Weekly admin-event files: gaOA01 re-review of f6ed02f0 + dbc382e8 (PR #435), piece 1.
//   B1  a save of the token page is recorded in the lock object FIRST, with its version, and fails when that does
//       not work; the object never goes back to an older version; the archive uses the newer of object and KV and
//       uses no token when it cannot tell which is current.
//   B5  the settings live in the queue object and their revision only goes up (a caller with an old copy cannot
//       bring old settings back); before every write and every ack the job is checked: same job, same settings
//       revision, lease not run out, only its own events; a caller that joins a running job gets THAT job result.
// Sentinels are inert test values, never real secrets.
import { evInit, evApply } from "../src/admin-events.js";
import { wrapState, withStateLock, evCall } from "../src/auth-guard.js";
import { tokenPageNow, eventsFlush, eventsTick, loadEventsCfg } from "../src/admin-events-routes.js";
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
const rec = (env) => env.AUTH_GUARD.storage.get("doc:extra_tokens");
const stQ = (env) => evInit(env.AUTH_GUARD.storage.get("ev"));
// the object does not answer for the ops named in `ops` (a predicate on the request body)
function blockObj(env, pred) { const real = env.AUTH_GUARD.get; env.AUTH_GUARD.get = () => { const s = real(); return { fetch: (u, init) => (pred(JSON.parse(init.body)) ? Promise.reject(new Error("down")) : s.fetch(u, init)) }; }; return () => { env.AUTH_GUARD.get = real; }; }
const kvFail = (env, pred) => { const put = env.STATE.put; env.STATE.put = async (k, v) => { if (pred(k)) throw new Error("kv down"); return put(k, v); }; return () => { env.STATE.put = put; }; };

// ---------------------------------------------------------------- B1

test("B1: a token-page save goes to the object first and fails (nothing written) when the object does not take it", async () => {
  const { env } = await setup();
  const e = wrapState(env);
  const v1 = await page([{ name: "cfgbot", secret: EXTRA }], 1), v2 = await page([{ name: "cfgbot", secret: EXTRA, scope: ["friend/*"] }], 2);
  await e.STATE.put("extra_tokens", v1);
  assert.equal(rec(env).ver, 1); assert.equal(rec(env).text, v1); assert.equal(env.STATE.m.get("extra_tokens"), v1);
  const back = blockObj(env, (b) => b.op === "doc_put");
  await assert.rejects(() => e.STATE.put("extra_tokens", v2), /could not be recorded/);
  back();
  assert.equal(env.STATE.m.get("extra_tokens"), v1, "KV was not written: the save did not happen");
  assert.equal(rec(env).ver, 1);
  // KV fails after the object took it: the object forgets the text again and remembers the version before
  const kvBack = kvFail(env, (k) => k === "extra_tokens");
  await assert.rejects(() => e.STATE.put("extra_tokens", v2), /kv down/);
  kvBack();
  assert.equal(rec(env).ver, 1); assert.equal(rec(env).text, undefined);
  assert.equal((await tokenPageNow(e)).version, 1, "KV shows exactly the version the object remembers: KV is used");
  // and the real route: the owner removes a token while the object is down -> the answer is not "ok", nothing changed
  const { env: env2, cookie } = await setup();
  env2.STATE.m.set("extra_tokens", v1);
  const back2 = blockObj(env2, (b) => b.op === "doc_put" && b.name === "extra_tokens");
  let status = 0;
  try { status = (await raw(env2, "/admin/api/tokens", { body: { action: "remove", name: "cfgbot" }, cookie })).s; } catch { status = 500; }
  back2();
  assert.notEqual(status, 200, "a save that is not recorded is not reported as saved");
  assert.equal(env2.STATE.m.get("extra_tokens"), v1);
  const ok = await raw(env2, "/admin/api/tokens", { body: { action: "remove", name: "cfgbot" }, cookie });
  assert.equal(ok.s, 200, ok.text);
  assert.equal(rec(env2).ver, 2); assert.equal(JSON.parse(env2.STATE.m.get("extra_tokens")).tokens.length, 0);
});

test("B1: the object never goes back to an older version (a late, older save is refused); under the state lock a save always counts", async () => {
  const { env } = await setup();
  const e = wrapState(env);
  const mk = (v, scope) => page([{ name: "cfgbot", secret: EXTRA, ...(scope ? { scope } : {}) }], v);
  const v3 = await mk(3, ["friend/*"]);
  await e.STATE.put("extra_tokens", v3);
  await assert.rejects(async () => e.STATE.put("extra_tokens", await mk(2)), /newer version is already saved/);
  assert.equal(rec(env).ver, 3); assert.equal(env.STATE.m.get("extra_tokens"), v3, "neither the object nor KV took the older one");
  assert.deepEqual(await obj(env, { op: "doc_put", name: "extra_tokens", text: await mk(1) }), { ok: false, stale: true, ver: 3 });
  // kept for good, not only for two minutes
  env.AUTH_GUARD.storage.set("doc:extra_tokens", { ...rec(env), at: Date.now() - 7 * 86400000 });
  env.STATE.m.set("extra_tokens", await mk(2)); // this edge still reads an old KV copy
  const now = await tokenPageNow(e);
  assert.equal(now.version, 3); assert.deepEqual(now.tokens[0].scope, ["friend/*"]);
  await withStateLock(e, async (le) => { await le.STATE.put("extra_tokens", await mk(1)); });
  assert.equal(rec(env).ver, 1, "a writer that holds the lock started from the newest copy: it is taken");
});

test("B1: the archive uses the newer of object and KV, and no token at all when it cannot tell which is current", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const e = wrapState(env);
  const open = await page([{ name: "cfgbot", secret: EXTRA }], 1);
  await e.STATE.put("extra_tokens", open);
  assert.equal((await save(env, cookie, "cfgbot")).s, 200);
  await eventsIdle();
  const before = Q(env);
  // the owner narrows the token (saved through the object); this edge still reads the old KV copy
  await e.STATE.put("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA, scope: ["friend/*"] }], 2));
  env.STATE.m.set("extra_tokens", open);
  const f = await flush(env, cookie);
  assert.equal(f.s, 403, f.text);
  assert.deepEqual(g.calls, []); assert.equal(Q(env), before);
  // the page is too big for the object (it keeps the version only) and KV is behind: nobody can tell -> no token
  env.AUTH_GUARD.storage.set("doc:extra_tokens", { at: Date.now() - 600000, ver: 3 });
  const f2 = await flush(env, cookie);
  assert.equal(f2.s, 502, f2.text);
  assert.match(f2.d.error, /could not be read or checked/);
  assert.deepEqual(g.calls, []); assert.equal(Q(env), before);
  assert.equal((await raw(env, "/admin/api/events?path=events/2026/W51.jsonl", { method: "GET", cookie })).s, 502);
  // KV has caught up with that version: used
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }], 3));
  assert.equal((await flush(env, cookie)).s, 200);
  // KV is newer than the object (written without it): KV is used
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA, scope: ["friend/*"] }], 4));
  await timer(env, cookie, 5);
  assert.equal((await flush(env, cookie)).s, 403);
});

// ---------------------------------------------------------------- B5

const A = { on: true, repo: "a/b", branch: "main", identity: "main" };
test("B5: the settings revision only goes up in the queue; an older copy changes nothing", () => {
  let st = evInit(null), n = 0;
  const step = (op) => { const r = evApply(st, { now: 1000, new_id: "claim-id-" + (++n), ...op }); st = r.state; return r.out; };
  assert.deepEqual(step({ op: "cfg", cfg: { ...A, rev: 4 } }).cfg, { ...A, rev: 4 }, "first run: taken from KV");
  for (const rev of [0, 3, 4]) { const r = step({ op: "cfg", cfg: { ...A, repo: "old/place", rev } }); assert.equal(r.ok, false); assert.equal(r.stale, true); assert.equal(r.cfg.repo, "a/b"); }
  assert.equal(st.cfg.rev, 4);
  assert.equal(step({ op: "cfg_set", cfg: { ...A, repo: "x/y" }, base: 3 }).conflict, true, "a save that started from an older revision is refused");
  assert.equal(st.cfg.repo, "a/b");
  const s = step({ op: "cfg_set", cfg: { ...A, identity: "bot" }, base: 4 });
  assert.equal(s.ok, true); assert.equal(s.cfg.rev, 5, "the queue gives the revision");
  for (const bad of [null, {}, { repo: 1 }, { ...A, branch: 5 }]) assert.equal(step({ op: "cfg_set", cfg: bad, base: 5 }).error, "bad cfg");
  assert.equal(step({ op: "cfg", cfg: { ...A, rev: 9 } }).ok, true, "a NEWER copy is taken");
  assert.equal(st.cfg.rev, 9);
  // an older stored form of the settings (without repo) is not taken for settings
  assert.equal(evInit({ cfg: { on: true, dest: "a/b@main", rev: 3 } }).cfg, null);
});

test("B5: a job whose lease ran out cannot write, ack or finish as done; any change of the settings stops a running job", () => {
  let st = evInit(null), n = 0;
  const step = (op) => { const r = evApply(st, { now: 1000, new_id: "claim-id-" + (++n), ...op }); st = r.state; return r.out; };
  const ev = (i) => ({ id: "evt_r2_000" + i, at: "2026-12-16T10:00:0" + i + ".000Z", text: "e" + i });
  step({ op: "cfg_set", cfg: A, base: 0 });
  step({ op: "add", events: [ev(1), ev(2)] });
  const c = step({ op: "claim", by: "page", lease: 1000 });
  assert.equal(step({ op: "check", claim: c.claim, ids: [ev(1).id], now: 1999 }).ok, true);
  assert.equal(step({ op: "check", claim: c.claim, ids: [ev(1).id], now: 2000 }).why, "expired");
  assert.equal(step({ op: "info", job: c.job, now: 2000 }).busy, false);
  assert.equal(step({ op: "info", job: c.job, now: 2000 }).job.state, "expired");
  const p = step({ op: "progress", claim: c.claim, ids: [ev(1).id], now: 2500 });
  assert.equal(p.stale, true); assert.equal(p.why, "expired");
  assert.equal(st.items.length, 2, "a late ack removes nothing");
  assert.equal(st.claim.until, 2000, "and does not bring the lease back");
  const d = step({ op: "done", claim: c.claim, ids: [ev(1).id, ev(2).id], result: { ok: true, wrote: ["events/2026/W51.jsonl"] }, now: 2600 });
  assert.equal(d.stale, true); assert.equal(st.items.length, 2);
  assert.equal(st.last.ok, false); assert.equal(st.last.expired, true); assert.equal(st.last.job, c.job);
  // a job that never said anything: the next claim records it as not finished
  const c2 = step({ op: "claim", by: "page", lease: 1000, now: 3000 });
  const c3 = step({ op: "claim", by: "page", now: 5000 });
  assert.ok(c3.claim);
  const old = step({ op: "info", job: c2.job, now: 5001 }).job;
  assert.equal(old.state, "done"); assert.equal(old.result.ok, false); assert.equal(old.result.expired, true);
  assert.equal(step({ op: "info", job: 999, now: 5001 }).job.state, "unknown");
  // every kind of settings change stops the running job: off, identity only, branch
  for (const [i, change] of [{ ...A, on: false }, { ...A, identity: "bot" }, { ...A, branch: "history" }].entries()) {
    let s2 = evInit(null);
    const run = (op) => { const r = evApply(s2, { now: 1000, new_id: "claim-xx-" + i, ...op }); s2 = r.state; return r.out; };
    run({ op: "cfg_set", cfg: A, base: 0 }); run({ op: "add", events: [ev(1)] });
    const j = run({ op: "claim", by: "page" });
    assert.equal(run({ op: "cfg_set", cfg: change, base: 1 }).revoked, true);
    assert.equal(run({ op: "check", claim: j.claim, ids: [ev(1).id] }).why, "superseded", JSON.stringify(change));
    assert.equal(run({ op: "progress", claim: j.claim, ids: [ev(1).id] }).stale, true);
    assert.equal(run({ op: "done", claim: j.claim, ids: [ev(1).id], result: { ok: true } }).revoked, true);
    assert.equal(s2.items.length, 1); assert.equal(s2.last.superseded, true); assert.equal(s2.last.ok, false);
  }
});

test("B5: a caller with an old copy of the settings cannot bring them back: the write goes where the queue says", async () => {
  const { env, cookie } = await setup();
  const g = github();
  const branches = [];
  globalThis.fetch = async (u, init = {}) => {
    const p = new URL(String(u)).pathname;
    if (p === `/repos/${REPO}/branches/history`) return new Response(JSON.stringify({ name: "history" }), { status: 200 });
    if (init.method === "PUT") branches.push(JSON.parse(init.body).branch);
    return g.fetch(u, init);
  };
  assert.equal((await save(env, cookie)).s, 200);
  const old = env.STATE.m.get(EVENTS_CFG_KEY);
  const s2 = await raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: REPO, branch: "history", identity: "main" }, cookie });
  assert.equal(s2.s, 200); assert.equal(s2.d.cfg.rev, 2);
  await eventsIdle();
  env.STATE.m.set(EVENTS_CFG_KEY, old); // this edge reads the copy from before the second save
  const f = await flush(env, cookie);
  assert.equal(f.s, 200, f.text);
  assert.ok(branches.length > 0 && branches.every((b) => b === "history"), JSON.stringify(branches));
  assert.equal(stQ(env).cfg.rev, 2); assert.equal(stQ(env).cfg.branch, "history", "the queue still holds the newest settings");
  // the cron too
  await timer(env, cookie, 5);
  assert.equal(await eventsTick(env, { testNow: Date.now() + 3600000 }), "flushed");
  assert.ok(branches.every((b) => b === "history"));
  // the revision the owner saw is checked against the queue, not against a KV copy
  const stale = await raw(env, "/admin/api/events", { body: { action: "flush", rev: 1 }, cookie });
  assert.equal(stale.s, 400); assert.equal(stale.d.rev, 2);
  assert.equal((await loadEventsCfg(env)).rev, 2);
});

test("B5: a settings save is done only when the queue took it; a failed KV copy does not undo it", async () => {
  const { env, cookie } = await setup();
  globalThis.fetch = github().fetch;
  const back = blockObj(env, (b) => b.op === "ev" && b.args && b.args.op === "cfg_set");
  const no = await save(env, cookie);
  back();
  assert.equal(no.s, 503, no.text);
  assert.equal(env.STATE.m.has(EVENTS_CFG_KEY), false, "nothing was stored");
  assert.equal(stQ(env).cfg.on, false);
  assert.equal(await eventsTick(env), "off");
  const kvBack = kvFail(env, (k) => k === EVENTS_CFG_KEY);
  const yes = await save(env, cookie);
  kvBack();
  assert.equal(yes.s, 200, yes.text); assert.equal(yes.d.copy_pending, true); assert.equal(yes.d.cfg.rev, 1);
  assert.equal(stQ(env).cfg.on, true);
  assert.equal((await raw(env, "/admin/api/events", { method: "GET", cookie })).d.cfg.on, true, "the page shows what the queue holds");
  await eventsIdle();
  assert.equal(await eventsTick(env), "flushed", "and the cron uses it");
});

test("B5: settings changed, or the lease run out, after the job started but BEFORE its write: nothing is written, nothing leaves the queue (main token too)", async () => {
  for (const change of ["off", "identity", "lease"]) {
    const { env, cookie } = await setup();
    const g = github();
    env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA }]));
    assert.equal((await save(env, cookie)).s, 200);
    await eventsIdle();
    const before = Q(env);
    let did = false;
    globalThis.fetch = async (u, init = {}) => {
      if (!did && (!init.method || init.method === "GET")) { // the job reads the week file; at that moment ...
        did = true;
        if (change === "lease") { const st = env.AUTH_GUARD.storage.get("ev"); st.claim.until = Date.now() - 1; }
        else assert.equal((await evCall(env, { op: "cfg_set", cfg: { on: change !== "off", repo: REPO, branch: "main", identity: change === "identity" ? "cfgbot" : "main" }, base: 1 })).ok, true);
      }
      return g.fetch(u, init);
    };
    const f = await flush(env, cookie);
    assert.equal(puts(g), 0, change + ": no write");
    assert.notEqual(f.s, 200, change);
    assert.match(f.d.error, change === "lease" ? /took too long/ : /settings were changed while this write ran/);
    assert.equal(Q(env), before, change + ": every event is still waiting");
    const last = stQ(env).last;
    assert.equal(last.ok, false); assert.equal(change === "lease" ? last.expired : last.superseded, true);
    assert.equal(stQ(env).claim, null);
  }
});

test("B5: a second 'Write now' joins the running job and reports THAT job - one set of writes, the same job number, the same outcome", async () => {
  const { env, cookie } = await setup();
  const g = github();
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  let release; const hold = new Promise((r) => { release = r; });
  let started; const began = new Promise((r) => { started = r; });
  globalThis.fetch = async (u, init = {}) => { if (init.method === "PUT") { g.calls.push("PUT x"); started(); await hold; return new Response(JSON.stringify({ message: "boom" }), { status: 500 }); } return g.fetch(u, init); };
  const first = flush(env, cookie);
  await began;
  const second = flush(env, cookie); // over the real route: it is not kept in line behind the first request
  await new Promise((r) => setTimeout(r, 700));
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.notEqual(a.s, 200);
  assert.equal(b.d.joined, true, b.text);
  assert.equal(b.d.job, a.d.job, "the job that was joined");
  assert.notEqual(b.s, 200, "the joined job failed: the joiner is told so, it does not try a second time");
  const n = puts(g);
  assert.ok(n >= 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(puts(g), n, "no write was started by the joiner");
});

test("B5: joining a job that then runs out of time gives 'did not finish', never the result of the job before", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  assert.equal((await save(env, cookie)).s, 200);
  await eventsIdle();
  assert.equal((await flush(env, cookie)).s, 200);
  assert.equal(stQ(env).last.ok, true);
  await timer(env, cookie, 5); await eventsIdle();
  const c = await evCall(env, { op: "claim", by: "page", lease: 1000 }); // a writer that will never report
  assert.ok(c.claim);
  const r = await eventsFlush(env, { by: "page", joinMs: 2500, pollMs: 100 });
  assert.equal(r.joined, true); assert.equal(r.job, c.job);
  assert.equal(r.ok, false); assert.deepEqual(r.wrote, []);
  assert.match(r.errors[0].error, /did not finish/);
  assert.ok(r.left > 0);
});
