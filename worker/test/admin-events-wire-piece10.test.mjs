// Weekly admin-event files, piece 8c (gaOA01 re-review 34354751..543ecf9f: B3 sign-in parity on expiry, S12).
//   B3  the timer ran out and the cron or an ordinary GET notices it: the KV delete runs WITHOUT the state lock, as
//       on main - a sign-in never waits for it. The "is it still the same page" check uses the lock object's own
//       copy, before and after the delete; a page switched on meanwhile is written back.
//   S12 no record of a "Write now" click is "outcome unknown", never "it did not start a write". A lost answer of
//       the queue to a settings save is never reported as "Nothing was changed".
// Sentinels are inert test values, never real secrets.
import { readFileSync } from "node:fs";
import { adminCleanupTick } from "../src/admin.js";
import { wrapState } from "../src/auth-guard.js";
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


// ---------------------------------------------------------------- B3: expiry without the sign-in lock around KV
const hash = () => sha256hex(SALT + PASSCODE);
const enable = async (env) => worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "enable", pass_hash: await hash(), salt: SALT }) }), env, ctx);
const lockObj = (env, body) => env.AUTH_GUARD.get("auth").fetch("https://auth-guard/", { method: "POST", body: JSON.stringify(body) });
// the page's timer ran out. copy: what the lock object still holds of the page - "none" (older than 2 minutes) or "same"
async function expire(env, copy) {
  const doc = JSON.parse(env.STATE.m.get("admin")); doc.expires_at = new Date(Date.now() - 1000).toISOString();
  env.STATE.m.set("admin", JSON.stringify(doc));
  if (copy === "none") env.AUTH_GUARD.storage.delete("doc:admin");
  else await lockObj(env, { op: "doc_put", name: "admin", text: JSON.stringify(doc) });
  return doc;
}
// every KV operation and every call to the lock object, in order (the event queue's calls are left out)
function watch(env) {
  const ops = [], S = env.STATE;
  for (const op of ["get", "put", "delete"]) { const f = S[op]; S[op] = async (k, ...a) => { ops.push(`kv ${op} ${k}`); return f.call(S, k, ...a); }; }
  const real = env.AUTH_GUARD.get;
  env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: (u, init) => { const b = JSON.parse(init.body); if (b.op !== "ev") ops.push(`o ${b.op}${b.name ? " " + b.name : ""}`); return s.fetch(u, init); } }; };
  return ops;
}
// the KV operations that ran while the state lock was held
const heldKv = (ops) => { let held = false; const out = []; for (const o of ops) { if (o === "o lock state") held = true; else if (o === "o unlock state") held = false; else if (held && o.startsWith("kv ")) out.push(o); } return out; };
const within = (p, ms) => Promise.race([Promise.resolve(p).then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);

test("B3 (piece 8c): when the cron or an ordinary GET notices the timer, NO KV call runs while the state lock is held - the KV work is main's delete + mark", async () => {
  for (const how of ["cron", "get"]) for (const copy of ["none", "same"]) {
    const { env, cookie } = await setup();
    await eventsIdle();
    await expire(env, copy);
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const ops = watch(env);
    if (how === "cron") assert.equal(await adminCleanupTick(wrapState(env)), "dispatched");
    else assert.equal((await worker.fetch(new Request("https://x.workers.dev/admin", { headers: { cookie } }), env, ctx)).status, 404);
    await eventsIdle();
    const label = how + " / " + copy;
    assert.deepEqual(heldKv(ops), [], label + ": nothing of KV under the sign-in lock");
    const writes = ops.filter((o) => /^kv (put|delete) /.test(o));
    assert.deepEqual(writes.slice(0, 2), ["kv delete admin", "kv put admin_cleanup"], label + ": main's two writes, in main's order");
    assert.equal(writes.filter((o) => o === "kv delete admin").length, 1, label);
    assert.equal(writes.includes("kv put admin"), false, label + ": nothing is written back when nothing was switched on");
    assert.equal(env.STATE.m.has("admin"), false, label);
    assert.deepEqual(env.AUTH_GUARD.storage.get("doc:admin").gone, true, label + ": the lock object's copy says gone, as after main's delete");
    // the lock is taken only around calls to the lock object itself: look - (delete in KV, no lock) - look + mark gone
    const i = ops.indexOf("kv delete admin");
    assert.deepEqual(ops.slice(0, i).filter((o) => o.startsWith("o ")), ["o lock state", "o doc_get admin", "o unlock state"], label);
    assert.deepEqual(ops.slice(i + 1, i + 5), ["o lock state", "o doc_get admin", "o doc_put admin", "o unlock state"], label);
  }
  globalThis.fetch = realFetch;
});

test("B3 (piece 8c): a page switched on WHILE the KV delete of the expired one is on its way is not lost - it is written back, no clean-up is started, the new login works; cron and GET", async () => {
  for (const how of ["cron", "get"]) {
    const { env, cookie } = await setup();
    await eventsIdle();
    const old = await expire(env, "none");
    let dispatches = 0;
    globalThis.fetch = async (u) => { if (/\/dispatches$/.test(String(u))) dispatches += 1; return new Response(null, { status: 204 }); };
    let release, waiting = 0;
    const hold = new Promise((r) => { release = r; });
    const del = env.STATE.delete;
    env.STATE.delete = async (k) => { if (k === "admin") { waiting += 1; await hold; } return del.call(env.STATE, k); };
    const t = how === "cron" ? adminCleanupTick(wrapState(env)) : worker.fetch(new Request("https://x.workers.dev/admin", { headers: { cookie } }), env, ctx);
    assert.equal(await within((async () => { while (!waiting) await new Promise((r) => setTimeout(r, 2)); })(), 1500), true, "the delete is on its way");
    // ENABLE is not held up by it, and saves the new page
    const en = enable(env);
    assert.equal(await within(en, 1500), true, how + ": ENABLE does not wait for the delete");
    assert.equal((await en).status, 200);
    const fresh = JSON.parse(env.STATE.m.get("admin"));
    assert.notEqual(fresh.enabled_at + "|" + fresh.expires_at, old.enabled_at + "|" + old.expires_at, "another page than the expired one");
    release(); // now the delete of the OLD page lands - on top of the new one
    const r = await t;
    await eventsIdle();
    assert.equal(env.STATE.m.has("admin"), true, how + ": the new page is back in KV");
    assert.deepEqual(JSON.parse(env.STATE.m.get("admin")), fresh, how + ": exactly the page that was switched on");
    assert.equal(env.STATE.m.has("admin_cleanup"), false, how + ": no clean-up for it");
    assert.equal(dispatches, 0);
    if (how === "cron") assert.equal(r, "none"); else assert.equal(r.status, 200, "the GET is served by the new page (its login screen)");
    const lg = await worker.fetch(new Request("https://x.workers.dev/admin/login", { method: "POST", headers: { "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify({ passcode: PASSCODE, password: MASTER }) }), env, ctx);
    assert.equal(lg.status, 200, how + ": signing in to the new page works");
  }
  globalThis.fetch = realFetch;
});

test("B3 (piece 8c): source - the expiry code takes the state lock only through mirrorStep (no KV behind it); the KV delete is outside it", () => {
  const src = readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  const part = src.slice(src.indexOf("async function loadState(env)"), src.indexOf("export async function adminCleanupTick"));
  assert.equal(part.split("withStateLock(").length - 1, 1, "one use, in mirrorStep");
  assert.match(part, /function mirrorStep\(env, fn\) \{\n  const none = \{ async get\(\) \{ return NO_COPY; \}, async put\(\) \{\}, async delete\(\) \{\} \};\n  const e2 = Object\.create\(env\);\n  e2\.__rawState = none;\n  return withStateLock\(e2, \(e\) => fn\(e\.STATE\)\);\n\}/);
  assert.match(part, /\n  await kvs\.delete\("admin"\); \/\/ NOT under the state lock\n/);
  const ls = part.slice(0, part.indexOf("\n}\n"));
  assert.doesNotMatch(ls, /withStateLock/, "loadState takes no lock of its own");
});

test("B3 (piece 8c): KV still shows an expired copy while the newest page (timer extended) is not expired - nothing is deleted at all, not even for a moment; cron and GET", async () => {
  for (const how of ["cron", "get"]) {
    const { env, cookie } = await setup();
    await eventsIdle();
    const fresh = JSON.parse(env.STATE.m.get("admin"));
    const newest = { ...fresh, expires_at: new Date(Date.now() + 600000).toISOString() };
    env.STATE.m.set("admin", JSON.stringify({ ...fresh, expires_at: new Date(Date.now() - 1000).toISOString() })); // this edge's KV lags
    await lockObj(env, { op: "doc_put", name: "admin", text: JSON.stringify(newest) });
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const ops = watch(env);
    if (how === "cron") assert.equal(await adminCleanupTick(wrapState(env)), "none");
    else assert.equal((await raw(env, "/admin/api/state", { method: "GET", cookie })).s, 200, "served by the newest page");
    assert.equal(ops.some((o) => /^kv (delete|put) admin/.test(o)), false, how + ": no delete, no write of the page or a clean-up mark");
    assert.deepEqual(heldKv(ops), [], how);
    assert.equal(env.STATE.m.has("admin_cleanup"), false);
  }
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- S12: Save and the queue's acknowledgment
// what the queue's answer to "cfg_set" becomes: "after" = it took the save, the answer is lost; "before" = it never
// got there; `readback: false` = the read-back after that gets no answer either; `answer` = this answer instead
function ackLoss(env, how, { readback = true, answer = null } = {}) {
  const st = { sets: 0, gets: 0 };
  const real = env.AUTH_GUARD.get;
  env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: async (u, init) => {
    const b = JSON.parse(init.body);
    if (b.op === "ev" && b.args.op === "cfg_set") { st.sets += 1; if (answer) return Response.json(answer); if (how === "after") await s.fetch(u, init); return new Response("lost", { status: 500 }); }
    if (b.op === "ev" && b.args.op === "cfg_get" && st.sets) { st.gets += 1; if (!readback) return new Response("lost", { status: 500 }); }
    return s.fetch(u, init);
  } }; };
  return st;
}
const queueCfg = (env) => (env.AUTH_GUARD.storage.get("ev") || {}).cfg || null;

test("S12 (piece 8c): Save - a lost answer of the queue is never reported as 'Nothing was changed'; the settings are read back (not sent again) and the reply says what is true", async () => {
  // (1) the queue took it, its answer was lost, the read-back works -> saved
  { const { env, cookie } = await setup();
    const st = ackLoss(env, "after");
    const r = await save(env, cookie);
    assert.equal(r.s, 200); assert.equal(r.d.ok, true); assert.equal(r.d.ack_lost, true);
    assert.deepEqual(r.d.cfg, { on: true, repo: REPO, branch: "main", identity: "main", rev: 1 });
    assert.match(r.d.note, /^Saved\. The queue's first answer was lost, so the settings were read back from it: they are saved\./);
    assert.doesNotMatch(r.text, /Nothing was changed|nothing was changed/);
    assert.equal(st.sets, 1, "sent once - never again"); assert.equal(st.gets, 1);
    assert.equal(queueCfg(env).rev, 1);
    assert.deepEqual(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)), r.d.cfg, "and the stored copy follows"); }
  // (2) it never got there, the read-back shows the old settings -> "nothing was changed" is true and said
  { const { env, cookie } = await setup();
    const st = ackLoss(env, "before");
    const r = await save(env, cookie);
    assert.equal(r.s, 503); assert.equal(r.d.unknown, undefined);
    assert.match(r.d.error, /They were read back: nothing was changed\. Try again\.$/);
    assert.equal(st.sets, 1); assert.equal(st.gets, 1);
    assert.equal(queueCfg(env) ? queueCfg(env).on : false, false);
    assert.equal(env.STATE.m.has(EVENTS_CFG_KEY), false); }
  // (3) the queue took it, the answer AND the read-back are lost -> unknown, said as unknown
  { const { env, cookie } = await setup();
    const st = ackLoss(env, "after", { readback: false });
    const r = await save(env, cookie);
    assert.equal(r.s, 503); assert.equal(r.d.unknown, true);
    assert.equal(r.d.error, "Outcome unknown: the queue did not answer, so the settings may or may not be saved. Reload to see the saved state before you save again.");
    assert.doesNotMatch(r.text, /Nothing was changed|nothing was changed/);
    assert.equal(st.sets, 1, "not sent again");
    assert.equal(queueCfg(env).rev, 1, "it WAS saved in the queue"); assert.equal(queueCfg(env).on, true); }
  // (4) it never got there and the read-back is lost too -> also unknown (the server can not tell 3 from 4)
  { const { env, cookie } = await setup();
    ackLoss(env, "before", { readback: false });
    const r = await save(env, cookie);
    assert.equal(r.s, 503); assert.equal(r.d.unknown, true); assert.match(r.d.error, /^Outcome unknown: /); }
  // (5) an explicit refusal (another save was first) may say so
  { const { env, cookie } = await setup();
    ackLoss(env, "", { answer: { ok: false, conflict: true, cfg: { on: false, repo: "", branch: "main", identity: "main", rev: 7 } } });
    const r = await save(env, cookie);
    assert.equal(r.s, 503); assert.equal(r.d.unknown, undefined);
    assert.match(r.d.error, /changed by another save just now\. Nothing was changed by this one; reload and try again\.$/); }
  // (6) the read-back shows OTHER settings one revision higher (someone else's save) -> not "saved", not "unchanged": unknown
  { const { env, cookie } = await setup();
    const real = env.AUTH_GUARD.get; let sets = 0;
    env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: async (u, init) => {
      const b = JSON.parse(init.body);
      if (b.op === "ev" && b.args.op === "cfg_set" && !sets) { sets += 1; await s.fetch(u, { ...init, body: JSON.stringify({ ...b, args: { ...b.args, cfg: { ...b.args.cfg, repo: "someone/else" } } }) }); return new Response("lost", { status: 500 }); }
      return s.fetch(u, init);
    } }; };
    const r = await save(env, cookie);
    assert.equal(r.s, 503); assert.equal(r.d.unknown, true);
    assert.equal(env.STATE.m.has(EVENTS_CFG_KEY), false, "nothing is copied from a save that was not this one"); }
});

test("S12 (piece 8c): GET ?op= - no record of a click says known:false; only a record says known:true", async () => {
  const { env, cookie } = await setup();
  const ask = (op) => raw(env, "/admin/api/events?op=" + op, { method: "GET", cookie });
  assert.deepEqual((await ask("op-never-seen-1")).d, { op: "op-never-seen-1", state: "none", known: false });
  await save(env, cookie); await eventsIdle();
  globalThis.fetch = github().fetch;
  // a click with nothing waiting... first write what waits, then click again
  await raw(env, "/admin/api/events", { body: { action: "flush", op: "op-click-aaa1" }, cookie });
  const done = (await ask("op-click-aaa1")).d;
  assert.equal(done.state, "done"); assert.equal(done.known, true);
  await raw(env, "/admin/api/events", { body: { action: "flush", op: "op-click-aaa2" }, cookie });
  assert.deepEqual((await ask("op-click-aaa2")).d, { op: "op-click-aaa2", state: "nothing", known: true });
  globalThis.fetch = realFetch;
  const src = readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /it did not start a write|You can press Write now again/, "the card has no sentence that reads 'no record' as 'no write'");
  const docs = readFileSync(new URL("../../docs/ADMIN.md", import.meta.url), "utf8");
  assert.match(docs, /\*\*No record of the click is not\n  an answer\*\* \(`state: "none"`, `known: false`\)/);
  assert.doesNotMatch(docs, /it did not start a write/);
});
