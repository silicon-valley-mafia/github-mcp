// Weekly admin-event files, fix round 1 (gaOA01 review of PR #435), part 1:
//   B1  the identity that writes / reads the event files obeys the token page: a token's "only for" list and an
//       App's approved installations (id AND account), checked at every use, also on a cached App token; a token
//       made for an older state of the token page or for another App of the same name is not used again.
//   B4  archive records are built from allow-listed fields; text is scrubbed before it is stored and again where it
//       leaves towards the page (week viewer, errors); runner tunnel addresses, session cookies and credentials in
//       JSON fields are cut out. Sentinels below are inert test values, never real secrets.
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

test("B1: the 'only for' rule is the runner's rule (same answers for the same patterns)", () => {
  const cases = [[[], "a/b"], [["a"], "a/b"], [["a"], "ab/c"], [["a/*"], "a/b"], [["a/b"], "a/b"], [["a/b"], "a/bc"], [["a/b*"], "a/bc"], [["*"], "x/y"], [["x/*-site"], "x/my-site"], [["x/*-site"], "x/site2"], [["b", "a/c"], "a/c"], [["a.b/c"], "aXb/c"]];
  for (const [scope, repo] of cases) assert.equal(inScope(scope, repo), runnerInScope(scope, repo), JSON.stringify([scope, repo]));
  assert.equal(inScope(["friend/*"], "owner1/config"), false);
  assert.equal(inScope(["owner1"], "owner1/config"), true);
});

test("B1: a token limited to other repositories is refused (403) for writing AND reading; no GitHub call, no fall-back to main", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA, scope: ["friend/*"] }]));
  assert.equal((await save(env, cookie, "cfgbot")).s, 200, "the name exists, so the settings can be saved");
  await eventsIdle();
  const before = Q(env);
  const f = await flush(env, cookie);
  assert.equal(f.s, 403, f.text);
  assert.match(f.d.error, /limited to other repositories on the token page/);
  assert.equal(Q(env), before, "every event stays queued");
  assert.equal((await raw(env, "/admin/api/events?path=events/2026/W51.jsonl", { method: "GET", cookie })).s, 403);
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(list.s, 200);
  assert.match(list.d.weeks_error, /limited to other repositories/);
  assert.deepEqual(g.calls, [], "GitHub was never called");
  // the owner widens the list: now that token is used, and only that token
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA, scope: ["friend/*", "owner1/config"] }], 2));
  const ok = await flush(env, cookie);
  assert.equal(ok.s, 200, ok.text);
  assert.ok(g.auth.length > 0 && g.auth.every((a) => a === `Bearer ${EXTRA}`));
  // "use: off" (not for default connections) does not stop a token that is named here on purpose
  env.STATE.m.set("extra_tokens", await page([{ name: "cfgbot", secret: EXTRA, scope: ["owner1"], use: "off" }], 3));
  await timer(env, cookie, 5);
  assert.equal((await flush(env, cookie)).s, 200);
  assert.equal(g.auth.some((a) => a === `Bearer ${PAT}`), false);
});

test("B1: an App is used only through an approved installation (id AND account), checked on cached tokens too; read-only token for reading", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  const seen = [];
  const say = (r) => { seen.push(r.text); return r; };
  env.STATE.m.set("extra_tokens", await page([{ name: "histapp", app: "12345", secret: PEM }]));
  assert.equal(say(await save(env, cookie, "histapp")).s, 200);
  await eventsIdle();
  const before = Q(env);
  const none = say(await flush(env, cookie));
  assert.equal(none.s, 403, none.text);
  assert.match(none.d.error, /has no approved installation/);
  assert.deepEqual(g.calls, [], "nothing is asked of GitHub for an App without approvals");
  let v = 1;
  for (const approved of [{ 77: { account: "someone-else" } }, { 78: { account: "owner1" } }]) {
    env.STATE.m.set("extra_tokens", await page([{ name: "histapp", app: "12345", secret: PEM, approved }], ++v));
    const r = say(await flush(env, cookie));
    assert.equal(r.s, 403, JSON.stringify(approved));
    assert.match(r.d.error, /is not approved on the admin page/);
  }
  assert.equal(g.mints(), 0, "no installation token was made");
  assert.equal(Q(env), before, "every event stays queued");
  // approved: id 77 on owner1 (GitHub says "Owner1": compared without case)
  env.STATE.m.set("extra_tokens", await page([{ name: "histapp", app: "12345", secret: PEM, approved: { 77: { account: "owner1" } } }], ++v));
  const ok = say(await flush(env, cookie));
  assert.equal(ok.s, 200, ok.text);
  assert.deepEqual(g.bodies.at(-1), { repositories: ["config"], permissions: { contents: "write" } }, "a token for this one repository");
  const list = say(await raw(env, "/admin/api/events", { method: "GET", cookie }));
  assert.equal(list.d.weeks.length, 1);
  assert.deepEqual(g.bodies.at(-1).permissions, { contents: "read" }, "the list and the viewer ask for read only");
  assert.equal(g.mints(), 2);
  say(await raw(env, `/admin/api/events?path=${list.d.weeks[0].path}`, { method: "GET", cookie }));
  await timer(env, cookie, 7);
  assert.equal(say(await flush(env, cookie)).s, 200);
  assert.equal(g.mints(), 2, "both tokens come from the cache while nothing changed");
  // approval taken back: refused at once although cached tokens are at hand
  env.STATE.m.set("extra_tokens", await page([{ name: "histapp", app: "12345", secret: PEM }], ++v));
  await timer(env, cookie, 8);
  const calls = g.calls.length;
  assert.equal(say(await flush(env, cookie)).s, 403);
  assert.equal(say(await raw(env, `/admin/api/events?path=${list.d.weeks[0].path}`, { method: "GET", cookie })).s, 403);
  assert.equal(g.calls.length, calls, "the cached tokens were not used");
  // the name now belongs to ANOTHER App (removed and added again): a new token is made, the old one is gone
  env.STATE.m.set("extra_tokens", await page([{ name: "histapp", app: "99999", secret: PEM, approved: { 77: { account: "owner1" } }, added_at: "2026-12-16T12:00:00Z" }], ++v));
  assert.equal(say(await flush(env, cookie)).s, 200);
  assert.equal(g.mints(), 3);
  assert.equal(g.auth.some((a) => a === `Bearer ${PAT}`), false, "the main token is never used instead");
  const text = seen.join("\n") + Q(env) + Q(env) + QA(env) + env.STATE.m.get("admin") + env.STATE.m.get(EVENTS_CFG_KEY);
  for (const secret of [PAT, "ghs_installationtoken", "PRIVATE KEY"]) assert.equal(text.includes(secret), false, secret);
});

test("B1: resolveIdentity - the cache key holds the App, the permission and the token-page revision; older entries of the name are dropped", async () => {
  const g = github();
  const cache = new Map();
  const deps = { fetch: g.fetch, now: () => Date.now() };
  const rec = (over = {}) => ({ kind: "app", app_id: "12345", key: "k", scope: [], approved: [{ id: "77", account: "owner1" }], rev: "1:a", ...over });
  const run = (r, permission = "write") => resolveIdentity({}, "histapp", REPO, deps, { cache, permission, appJwt: async () => "jwt", loadToken: async () => r });
  assert.equal((await run(rec())).cached, false);
  assert.equal((await run(rec())).cached, true);
  assert.equal((await run(rec(), "read")).cached, false, "a write token is not handed out for reading");
  assert.equal(cache.size, 2);
  assert.equal((await run(rec({ rev: "2:a" }))).cached, false, "the token page changed: a new token");
  assert.equal(cache.size, 2, "the entry of the older revision is gone");
  assert.equal((await run(rec({ rev: "2:a", app_id: "777" }))).cached, false, "another App under the same name: a new token");
  const no = await run(rec({ rev: "2:a", app_id: "777", approved: [{ id: "77", account: "other" }] }));
  assert.equal(no.status, 403); assert.equal(no.policy, true); assert.equal(no.token, undefined, "a cached token is not returned when the approval is gone");
  const out = await run(rec({ scope: ["elsewhere/*"] }));
  assert.equal(out.status, 403); assert.equal(out.policy, true);
  // a caller without a token page (no scope / approved / rev given) behaves as before
  const plain = await resolveIdentity({}, "x", REPO, deps, { cache: new Map(), appJwt: async () => "jwt", loadToken: async () => ({ kind: "app", app_id: "1", key: "k" }) });
  assert.equal(typeof plain.token, "string");
});

test("B1 / B4: an unknown identity gets one generic answer; the name that was sent is not repeated", async () => {
  const { env, cookie } = await setup();
  for (const name of ["sentinel-name-zzz", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"]) {
    const r = await raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: REPO, identity: name }, cookie });
    assert.equal(r.s, 400);
    assert.equal(r.text.includes(name), false, r.text);
  }
  const r = await raw(env, "/admin/api/events", { body: { action: "config", on: true, repo: REPO, identity: "sentinel-name-zzz" }, cookie });
  assert.equal(r.d.error, 'identity: choose "main" or a name from the token page');
  assert.equal(env.STATE.m.has(EVENTS_CFG_KEY), false);
});

// ---------------------------------------------------------------- B4

const TUNNEL = "https://quick-brown-fox-jumps.trycloudflare.com";
const SECRETS = { tunnel: TUNNEL + "/mcp?x=1", cookie: "gm_admin=SENTINELCOOKIE0123456789abcdef", json: '{"token":"SENTINEL-OPAQUE-1","client_secret": "SENTINEL-OPAQUE-2","pass_hash":"SENTINEL-OPAQUE-3","label":"kept"}',
  header: "Cookie: a=SENTINEL-OPAQUE-4; b=5", basic: "Authorization: Basic U0VOVElORUw6T1BBUVVFNQ==", url: "https://user:SENTINEL-OPAQUE-6@example.com/x", obj: "{key: 'SENTINEL-OPAQUE-7', n: 1}" };
const LEAKS = ["trycloudflare", "SENTINELCOOKIE", "SENTINEL-OPAQUE", "U0VOVElORUw6T1BBUVVFNQ"];

test("B4: scrubEvent cuts runner tunnel addresses, session cookies and credentials in JSON fields; ordinary event texts stay", () => {
  for (const [k, v] of Object.entries(SECRETS)) {
    const out = scrubEvent("before " + v + " after");
    for (const leak of LEAKS) assert.equal(out.includes(leak), false, `${k}: ${out}`);
    assert.ok(out.includes(REDACTED) && out.startsWith("before ") , k);
    assert.equal(scrubEvent(out), out, k + ": scrubbing twice changes nothing more");
  }
  assert.equal(scrubEvent(SECRETS.json), '{"token":"[redacted]","client_secret": "[redacted]","pass_hash":"[redacted]","label":"kept"}');
  assert.equal(scrubEvent(SECRETS.header + "\nnext line"), "Cookie: [redacted]\nnext line", "only that line");
  for (const plain of ['extra token: "reserve" prefers this', "extra token: added friend1 (friend)", "connection abc: key removed", "login mode: both (default)", "internal actions: audit=reserve,labels=auto,guards=auto",
    "settings applied (admin page): AUDIT=off MCP_ALLOWED_ORIGINS=[set]", "commit 0123456789abcdef0123456789abcdef01234567 written", "event files: ON, repo owner1/config, branch main, identity main",
    "connect App: approved owner1 (installation 77)", "see https://github.com/owner1/config/blob/main/events/2026/W51.jsonl"]) assert.equal(scrubEvent(plain), plain);
});

test("B4: the stored record is built from at + text only and scrubbed before it is stored; nothing else from the caller is kept", async () => {
  _resetEventsMemory();
  const STATE = kv();
  const env = { STATE, AUTH_GUARD: guard(STATE) };
  // log lines as the admin doc holds them, newest first; the second one carries things a line never should
  const s = { log: [{ at: new Date().toISOString(), what: { secret: "SENTINEL-OPAQUE-9" }, id: "line-id-0002", cookie: "gm_admin=SENTINELCOOKIE0123456789abcdef", extra: "SENTINEL-OPAQUE-8" },
    { at: new Date().toISOString(), what: Object.values(SECRETS).join(" | "), id: "line-id-0001" }] };
  queueEvents(env, s);
  await eventsIdle();
  const o = outboxOf(env);
  assert.equal(o.items.length, 2);
  for (const it of o.items) assert.deepEqual(Object.keys(it).sort(), ["at", "id", "seq", "text"]);
  for (const leak of LEAKS) assert.equal(QA(env).includes(leak), false, leak);
  assert.equal(o.items[1].text, "", "a text that is not a string is not turned into one");
  const viaCore = outboxAdd(null, { at: "2026-12-16T10:00:00Z", text: SECRETS.tunnel, id: 5, extra: "SENTINEL-OPAQUE-10" });
  assert.deepEqual(Object.keys(viaCore.items[0]).sort(), ["at", "seq", "text"]);
});

test("B4: a settings source given by the caller is not copied into the event log as it is", async () => {
  const { env } = await setup();
  const send = (source) => worker.fetch(new Request("https://x.workers.dev/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": RUNNER_KEY }, body: JSON.stringify({ action: "settings", values: {}, source }) }), env, ctx);
  assert.equal((await send(`run ${TUNNEL}/x {"token":"SENTINEL-OPAQUE-1"}`)).status, 200);
  await eventsIdle();
  assert.match(JSON.parse(env.STATE.m.get("admin")).log[0].what, /^settings applied \(other source\): /);
  assert.equal((await send("ops: apply Worker settings (run 123)")).status, 200);
  await eventsIdle();
  assert.match(JSON.parse(env.STATE.m.get("admin")).log[0].what, /^settings applied \(ops: apply Worker settings \(run 123\)\): /, "an ordinary source reads as before");
  for (const leak of LEAKS) { assert.equal(env.STATE.m.get("admin").includes(leak), false, leak); assert.equal(Q(env).includes(leak), false, leak); }
});

test("B4: text read back from the repository is scrubbed on its way to the page; so are errors and the last result", async () => {
  const { env, cookie } = await setup();
  const g = github();
  globalThis.fetch = g.fetch;
  // someone put secrets into a week file by hand (or an older version wrote them)
  const lines = Object.values(SECRETS).map((v, i) => JSON.stringify({ at: `2026-01-01T00:0${i}:00.000Z`, text: "hand-made " + v, seq: i + 1 }));
  g.files.set("events/2026/W01.jsonl", { text: lines.join("\n") + "\n", sha: "seed" });
  await save(env, cookie);
  const view = await raw(env, "/admin/api/events?path=events/2026/W01.jsonl", { method: "GET", cookie });
  assert.equal(view.s, 200, view.text);
  assert.equal(view.d.events.length, lines.length);
  for (const leak of LEAKS) assert.equal(view.text.includes(leak), false, leak);
  for (const e of view.d.events) { assert.deepEqual(Object.keys(e).sort(), ["at", "seq", "text"]); assert.ok(e.text.startsWith("hand-made ") && e.text.includes(REDACTED)); }
  assert.ok(g.files.get("events/2026/W01.jsonl").text.includes("SENTINEL-OPAQUE-1"), "the file itself is not changed by reading it");
  // an error from GitHub that carries secrets: scrubbed in the answer, in the stored last result, and in the next GET
  await eventsIdle();
  globalThis.fetch = async (u) => (/\/contents\//.test(String(u)) ? new Response(JSON.stringify({ message: `refused, see ${TUNNEL}/status with ${SECRETS.cookie} and ${SECRETS.json}` }), { status: 500, headers: { "content-type": "application/json" } }) : g.fetch(u));
  const f = await flush(env, cookie);
  assert.equal(f.s, 502);
  const list = await raw(env, "/admin/api/events", { method: "GET", cookie });
  assert.equal(typeof list.d.weeks_error, "string");
  assert.equal(list.d.last.ok, false);
  for (const leak of [...LEAKS, PAT]) for (const [what, text] of [["flush answer", f.text], ["stored result", QA(env)], ["list answer", list.text]]) assert.equal(text.includes(leak), false, `${what}: ${leak}`);
});
