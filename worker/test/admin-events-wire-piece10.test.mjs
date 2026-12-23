// Weekly admin-event files, pieces 8c + 8d (gaOA01 re-reviews 34354751..543ecf9f and c4877467: B3, S12).
//   B3  the timer ran out and the cron, GET /admin or GET /admin/api/events notices it: exactly main's steps -
//       delete admin, put admin_cleanup - with no state lock around them. (The guard for a page switched on again
//       during that delete is not in this version; main has that window.)
//   S12 no record of a "Write now" click is "outcome unknown"; an answer about a click that is no longer the one on
//       display is dropped. A lost answer of the queue to a settings save is "saved" only when the read-back shows
//       it; otherwise "outcome unknown" - never "Nothing was changed".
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

test("B3 (piece 8d): the timer ran out - cron, GET /admin and GET /admin/api/events do main's steps: delete admin, put admin_cleanup, no state lock around any of it, nothing written back", async () => {
  for (const how of ["cron", "get", "get_events"]) for (const copy of ["none", "same"]) {
    const { env, cookie } = await setup();
    await eventsIdle();
    await expire(env, copy);
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const ops = watch(env);
    if (how === "cron") assert.equal(await adminCleanupTick(wrapState(env)), "dispatched");
    else assert.equal((await worker.fetch(new Request("https://x.workers.dev/admin" + (how === "get" ? "" : "/api/events"), { headers: { cookie } }), env, ctx)).status, 404);
    await eventsIdle();
    const label = how + " / " + copy;
    assert.equal(heldKv(ops).some((o) => /^kv (put|delete) /.test(o)), false, label + ": no KV write while the state lock is held");
    const locks = ops.filter((o) => o === "o lock state").length;
    if (how === "get_events") {
      // the login check of that route reads the newest doc under the lock - that one read, then the lock is given back
      assert.equal(locks, 1, label);
      const i = ops.indexOf("o lock state"), j = ops.indexOf("o unlock state");
      assert.deepEqual(ops.slice(i + 1, j), copy === "same" ? ["o doc_get admin"] : ["o doc_get admin", "kv get admin"], label);
      assert.ok(j < ops.indexOf("kv delete admin"), label + ": the lock is back before the delete");
    } else assert.equal(locks, 0, label + ": no state lock at all, as on main");
    const writes = ops.filter((o) => /^kv (put|delete) /.test(o));
    assert.deepEqual(writes, ["kv delete admin", "kv put admin_cleanup", "kv delete admin_cleanup"], label + ": main's writes in main's order (the last one: the clean-up was dispatched)");
    assert.equal(env.STATE.m.has("admin"), false, label);
    assert.deepEqual(ops.filter((o) => /^o doc_put/.test(o)), ["o doc_put admin"], label + ": the lock object's copy is marked gone by the delete, as on main");
  }
  globalThis.fetch = realFetch;
});

test("B3 (piece 8d): source - the expiry step is main's two writes and one background offer; the only lock in that part of the file is around the fresh READ of the event files' GET", () => {
  const src = readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  const part = src.slice(src.indexOf("async function loadState(env)"), src.indexOf("export async function adminCleanupTick"));
  assert.equal(part.split("withStateLock(").length - 1, 1);
  assert.match(part, /\n  const s = await withStateLock\(env, \(e\) => e\.STATE\.get\("admin", "json"\)\);\n/);
  assert.match(part, /async function deleteExpired\(env, s\) \{\n  await env\.STATE\.delete\("admin"\);\n  await env\.STATE\.put\("admin_cleanup", JSON\.stringify\(\{ at: new Date\(\)\.toISOString\(\), expired_at: s\.expires_at, tries: 0 \}\)\);\n  if \(!env\.__stateLocked\) lastOffer\(env, s\);\n  else if \(Array\.isArray\(env\.__afterLock\)\) env\.__afterLock\.push\(\(e\) => lastOffer\(e, s\)\);\n\}/);
  assert.doesNotMatch(src, /sameAdmin|mirrorStep/, "the renewed-page guard is not in this version");
  assert.match(src, /\n  const s = fresh \? \(deps\.lockFree \? await withStateLock\(env, \(e\) => loadState\(e\)\) : await loadStateFresh\(env\)\) : await loadState\(env\);\n/);
});

test("B3 (piece 8d): the event files' GET still checks the login against the NEWEST page - a page switched off a moment ago is refused though this edge's KV still shows it", async () => {
  const { env, cookie } = await setup();
  await eventsIdle();
  assert.equal((await raw(env, "/admin/api/events", { method: "GET", cookie })).s, 200);
  const doc = env.STATE.m.get("admin");
  await lockObj(env, { op: "doc_put", name: "admin", gone: true }); // switched off; KV here lags
  assert.equal((await raw(env, "/admin/api/events", { method: "GET", cookie })).s, 404);
  assert.equal(env.STATE.m.get("admin"), doc, "and nothing was written for it");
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
    assert.match(r.d.note, /whether 0 or 1 file had already been cleared for writing there is unknown; at most 1 more write there can still start, nothing after that\.$/);
    assert.doesNotMatch(r.text, /Nothing was changed|nothing was changed/);
    assert.equal(st.sets, 1, "sent once - never again"); assert.equal(st.gets, 1);
    assert.equal(queueCfg(env).rev, 1);
    assert.deepEqual(JSON.parse(env.STATE.m.get(EVENTS_CFG_KEY)), r.d.cfg, "and the stored copy follows"); }
  // (2) it has not got there (yet), the read-back shows the old settings -> unknown: it may still arrive
  { const { env, cookie } = await setup();
    const st = ackLoss(env, "before");
    const r = await save(env, cookie);
    assert.equal(r.s, 503); assert.equal(r.d.unknown, true, "piece 8d: the old revision at the read-back is not a refusal");
    assert.equal(r.d.error, "Outcome unknown: the queue did not answer. At the last read the settings were still at revision 0, but the save may still arrive. Reload in a moment to see the saved state before you save again.");
    assert.doesNotMatch(r.text, /[Nn]othing was changed/);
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

test("S12 (piece 8d): a save that was only delayed arrives AFTER the answer 'outcome unknown' - it is then saved, was sent once, and the answer never said 'nothing was changed'", async () => {
  const { env, cookie } = await setup();
  const real = env.AUTH_GUARD.get; let late = null, sets = 0;
  env.AUTH_GUARD.get = (id) => { const s = real(id); return { fetch: async (u, init) => {
    const b = JSON.parse(init.body);
    if (b.op === "ev" && b.args.op === "cfg_set") { sets += 1; late = () => s.fetch(u, init); return new Response("lost", { status: 500 }); }
    return s.fetch(u, init);
  } }; };
  const r = await save(env, cookie);
  assert.equal(r.s, 503); assert.equal(r.d.unknown, true);
  assert.match(r.d.error, /^Outcome unknown: .* still at revision 0, but the save may still arrive\./);
  assert.equal(queueCfg(env).on, false, "not saved at that moment"); assert.equal(queueCfg(env).rev, 0);
  await late(); // the delayed save lands in the queue
  assert.equal(queueCfg(env).on, true); assert.equal(queueCfg(env).rev, 1);
  assert.equal(sets, 1, "it was never sent a second time");
  const g = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(g.d.cfg.on, true); assert.equal(g.d.cfg.rev, 1, "a reload shows it");
  // the op lookup's own failure names the click it was about
  env.AUTH_GUARD.get = () => ({ fetch: async () => new Response("down", { status: 500 }) });
  const q = await raw(env, "/admin/api/events?op=op-click-zz01", { method: "GET", cookie });
  assert.equal(q.s, 503); assert.equal(q.d.op, "op-click-zz01");
});
