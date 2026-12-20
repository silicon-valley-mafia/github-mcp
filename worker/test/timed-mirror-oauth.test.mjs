// Timed access 3d, re-review item 3 (gaOA01 2026-12-17): OAuth provenance must survive a rename and classic's own
// cleanup. Route level, nothing hand-built: a REAL sign-in (/oauth/register, /oauth/authorize, /oauth/token), a REAL
// rename on the admin page (/admin/api/connection) and a REAL /oauth/revoke. Classic then keeps the renamed profile
// row but removes the grant and the index entry - the row looks like an ordinary profile. The next reconcile run must
// still end the shadow grant; client keys and profiles that never were a sign-in stay.
import test from "node:test";
import assert from "node:assert/strict";
import { connectionRequest } from "./connection-request.mjs";
import worker, { _resetMemory, _resetSettings, _timedReconcile } from "../src/index.js";
import { _resetOAuth } from "../src/oauth.js";
import { sha256hex } from "../src/admin.js";
import { keyId, _resetRate, seedExistingKeys } from "../src/profiles.js";
import { RECON_OAUTH_KEY, RECON_PENDING_KEY } from "../src/timed-mirror.js";

const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const MCP_KEY2 = "client-key-cccccccccccccccc";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const PW = "owner-master-password-1";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const HOST = "https://github-mcp.example.workers.dev";
const CB = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "verifier-" + "x".repeat(50);
const MIN = 60000;

function kv() {
  const m = new Map();
  return { m,
    async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
    async list({ prefix = "" } = {}) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
}
// the TIMED_SHADOW namespace: live shadow grants per connection; a delete observation ends the grant
function shadow() {
  const live = new Set(), log = [];
  const stub = { async command(c) {
    log.push(c);
    if (c.type === "active_connections") return { ok: true, ids: [...live] };
    if (c.type === "mirror" && c.observation.kind === "delete") live.delete(c.observation.id);
    return { ok: true };
  } };
  return { ns: { idFromName: (n) => "id:" + n, get: () => stub }, live, log };
}
function setup(extra = {}) {
  _resetMemory(); _resetSettings(); _resetOAuth(); _resetRate();
  const STATE = kv();
  STATE.m.set("tools", JSON.stringify({ tools: [{ name: "get_file_contents", inputSchema: {} }] }));
  STATE.m.set("runner", JSON.stringify({ url: "https://quiet-marble-otter.trycloudflare.com", at: Date.now(), run_id: "1" }));
  const s = shadow();
  const env = { MCP_KEY: [MCP_KEY, MCP_KEY2].join(","), RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE, OAUTH: "on", ADMIN_MASTER_PASSWORD: PW, TOOL_LISTING: "full",
    AUDIT: "off", PROFILE_SNAPSHOTS: "off", TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", ...extra };
  const jobs = [];
  return { env, s, ctx: { waitUntil: (p) => { jobs.push(Promise.resolve(p)); } }, settle: () => Promise.allSettled(jobs) };
}
globalThis.fetch = async () => new Response(null, { status: 204 });
const call = (env, ctx, path, init = {}) => worker.fetch(new Request(`${HOST}${path}`, init), env, ctx);
const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
const challengeOf = async (v) => Buffer.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)))).toString("base64url");
async function signIn(env, ctx, name = "Claude") {
  const client = await (await call(env, ctx, "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [CB] }) })).json();
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: await challengeOf(VERIFIER), code_challenge_method: "S256", state: "s", resource: `${HOST}/mcp`, scope: "mcp" });
  const page = await (await call(env, ctx, `/oauth/authorize?${q}`)).text();
  const req = /name="req" value="([^"]+)"/.exec(page)[1];
  const r = await call(env, ctx, "/oauth/authorize", form({ req, password: PW, decision: "approve" }));
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  const tok = await (await call(env, ctx, "/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: client.client_id, code_verifier: VERIFIER }))).json();
  const gid = /^gmr\.([a-f0-9]{32})\./.exec(tok.refresh_token)[1];
  return { client, tok, gid, conn: await keyId(`oauth:${gid}`) };
}
const revoke = (env, ctx, x) => call(env, ctx, "/oauth/revoke", form({ token: x.tok.refresh_token, client_id: x.client.client_id }));
async function admin(env, ctx, path, { body, headers = {}, cookie } = {}) {
  const h = { ...headers, "content-type": "application/json", "x-admin": "1" };
  if (cookie) h.cookie = cookie;
  return call(env, ctx, path, { method: "POST", headers: h, body: JSON.stringify(body) });
}
async function login(env, ctx) {
  await admin(env, ctx, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  const r = await admin(env, ctx, "/admin/login", { body: { passcode: PASSCODE, password: PW } });
  assert.equal(r.status, 200);
  return (r.headers.get("set-cookie") || "").split(";")[0];
}
const rename = async (env, ctx, cookie, id, label) => admin(env, ctx, "/admin/api/connection", {
  cookie, body: await connectionRequest(env, { id, profile: { tier: "read-only", enabled: true, label } }),
});
const P = (env) => JSON.parse(env.STATE.m.get("profiles"));
const dels = (s) => s.log.filter((c) => c.type === "mirror" && c.observation.kind === "delete").map((c) => c.observation.id);
const remembered = (env) => (env.STATE.m.has(RECON_OAUTH_KEY) ? JSON.parse(env.STATE.m.get(RECON_OAUTH_KEY)) : []);

for (const order of ["tick, rename, revoke", "rename, tick, revoke"]) {
  test(`re-review item 3 (${order}): sign-in -> rename -> real /oauth/revoke -> the NEXT reconcile run ends the shadow grant; client keys and non-OAuth profiles are untouched`, async () => {
    const { env, s, ctx, settle } = setup();
    const cookie = await login(env, ctx);
    const x = await signIn(env, ctx);
    assert.match(P(env).connections[x.conn].label, /^OAuth: /, "classic's row of the sign-in");
    assert.ok(P(env).oauth[x.conn], "classic's index entry");
    // bystanders, each holding a live shadow grant: a client key with a row, a client key without one, and a profile
    // that never was a sign-in (it even gets the same new name as the renamed sign-in)
    const [k1, k2] = [await keyId(MCP_KEY), await keyId(MCP_KEY2)];
    const plain = "9".repeat(16);
    await seedExistingKeys(env, [MCP_KEY, MCP_KEY2]);
    assert.equal((await rename(env, ctx, cookie, k1, "Work laptop")).status, 200);
    assert.equal((await rename(env, ctx, cookie, plain, "Work laptop")).status, 200);
    for (const id of [x.conn, k1, k2, plain]) s.live.add(id);
    let now = Date.now() + 11 * MIN; // past the 10-minute settle time of a new sign-in
    const tick = async () => { const r = await _timedReconcile(env, now); now += 5 * MIN; return r; };
    if (order.startsWith("tick")) { const r = await tick(); assert.equal(r.deleted, 0, JSON.stringify(r)); }
    // the owner renames the connection on the admin page: the "OAuth: " label is gone
    const rn = await rename(env, ctx, cookie, x.conn, "Work laptop");
    assert.equal(rn.status, 200, await rn.text());
    assert.equal(P(env).connections[x.conn].label, "Work laptop");
    if (!order.startsWith("tick")) { const r = await tick(); assert.equal(r.deleted, 0, JSON.stringify(r)); }
    assert.deepEqual(remembered(env), [x.conn], "only the sign-in is remembered as OAuth-issued");
    assert.equal(s.live.has(x.conn), true, "alive: nothing ended yet");
    // the app revokes its sign-in
    const rv = await revoke(env, ctx, x);
    assert.equal(rv.status, 200);
    await settle();
    // exactly the reviewer's state: grant and index gone, the renamed profile stays and looks like any other profile
    assert.equal(env.STATE.m.has(`oauth_grant:${x.gid}`), false, "the OAuth grant is gone");
    assert.equal(!!(P(env).oauth && P(env).oauth[x.conn]), false, "classic removed the index entry");
    assert.equal(P(env).connections[x.conn].label, "Work laptop", "classic kept the renamed profile");
    const profilesBefore = env.STATE.m.get("profiles");
    // the NEXT run (was: 4 runs, 0 deletes)
    const r = await tick();
    assert.equal(r.deleted, 1, JSON.stringify(r));
    assert.deepEqual(dels(s), [x.conn]);
    assert.equal(s.live.has(x.conn), false, "ended within one run (5 minutes)");
    // three more runs: nobody else is ever ended, classic's document is never written by the reconcile
    for (let i = 0; i < 3; i++) await tick();
    assert.deepEqual(dels(s), [x.conn]);
    assert.deepEqual([k1, k2, plain].map((id) => s.live.has(id)), [true, true, true], "client keys and the non-OAuth profile keep their shadow grants");
    assert.equal(env.STATE.m.get("profiles"), profilesBefore);
    assert.deepEqual(remembered(env), [x.conn], "remembered while its row exists");
    // the owner removes the stale row: forgotten
    const p = P(env); delete p.connections[x.conn]; env.STATE.m.set("profiles", JSON.stringify(p));
    await tick();
    assert.deepEqual(remembered(env), []);
  });
}

test("re-review item 3: a renamed, revoked sign-in is not ended while classic's OAuth store cannot be read; a renamed LIVE sign-in stays; mirror off writes nothing", async () => {
  const { env, s, ctx, settle } = setup();
  const cookie = await login(env, ctx);
  const dead = await signIn(env, ctx, "Claude"), alive = await signIn(env, ctx, "Other app");
  for (const x of [dead, alive]) { assert.equal((await rename(env, ctx, cookie, x.conn, "Renamed")).status, 200); s.live.add(x.conn); }
  let now = Date.now() + 11 * MIN;
  await _timedReconcile(env, now);
  assert.deepEqual(remembered(env), [dead.conn, alive.conn].sort());
  assert.equal((await revoke(env, ctx, dead)).status, 200);
  await settle();
  // classic's OAuth store unlistable -> live-ness unknown -> nothing is ended (4 runs)
  const list = env.STATE.list;
  delete env.STATE.list;
  for (let i = 0; i < 4; i++) { now += 5 * MIN; const r = await _timedReconcile(env, now); assert.equal(r.deleted, 0, JSON.stringify(r)); }
  assert.deepEqual([s.live.has(dead.conn), s.live.has(alive.conn)], [true, true]);
  // readable again: the revoked one goes in the next run, the live one stays
  env.STATE.list = list;
  now += 5 * MIN;
  assert.equal((await _timedReconcile(env, now)).deleted, 1);
  assert.deepEqual([s.live.has(dead.conn), s.live.has(alive.conn)], [false, true]);
  // mirror off: no run, no read of the binding, no KV write (the remembered set is neither used nor changed)
  const before = JSON.stringify([...env.STATE.m]);
  env.TIMED_SHADOW_MIRROR = "off"; s.log.length = 0;
  assert.equal(await _timedReconcile(env, now + 5 * MIN), null);
  assert.equal(JSON.stringify([...env.STATE.m]), before);
  assert.equal(s.log.length, 0);
});

// ---------- round 3 (gaOA01 2026-12-17, second re-review) item 3 ----------
const seeded = (s) => s.log.filter((c) => c.type === "seed").flatMap((c) => c.rows.map((r) => r.id));

test("round 3 item 3: ONE stale profile read (the snapshot from before the sign-ins) while the OAuth store lists them -> provenance kept -> rename + real /oauth/revoke -> ended in the next run", async () => {
  const { env, s, ctx, settle } = setup();
  const cookie = await login(env, ctx);
  const plain = "9".repeat(16);
  assert.equal((await rename(env, ctx, cookie, plain, "Plain")).status, 200);
  const stale = env.STATE.m.get("profiles"); // classic's document before any sign-in
  assert.equal(typeof stale, "string");
  const x1 = await signIn(env, ctx, "First");
  const x2 = await signIn(env, ctx, "Second");
  s.live.add(x2.conn); // a shadow grant on the second sign-in only
  let now = Date.now() + 11 * MIN;
  const tick = async () => { _resetMemory(); const r = await _timedReconcile(env, now); now += 5 * MIN; return r; };
  assert.equal((await tick()).deleted, 0);
  assert.deepEqual(remembered(env), [x1.conn, x2.conn].sort());
  // one reconcile read gets the OLD document; the OAuth store still lists both sign-ins
  const get0 = env.STATE.get;
  let served = 0;
  env.STATE.get = async (k, t) => { if (k === "profiles" && served === 0) { served += 1; return t === "json" ? JSON.parse(stale) : stale; } return get0(k, t); };
  const r = await tick();
  env.STATE.get = get0;
  assert.equal(served, 1, "the stale document was the one read");
  assert.equal(r.deleted, 0, JSON.stringify(r));
  assert.deepEqual(remembered(env), [x1.conn, x2.conn].sort(), "nothing forgotten: one is granted + live, the other live (was: both dropped)");
  // rename + real revoke of the second sign-in
  assert.equal((await rename(env, ctx, cookie, x2.conn, "Work laptop")).status, 200);
  assert.equal((await revoke(env, ctx, x2)).status, 200);
  await settle();
  const r2 = await tick();
  assert.equal(r2.deleted, 1, JSON.stringify(r2));
  assert.deepEqual(dels(s), [x2.conn]);
  assert.equal(s.live.has(x2.conn), false, "ended in the next run (was: 4 runs, 0 deletes)");
  assert.equal(remembered(env).includes(x1.conn), true, "the other sign-in is still remembered");
});

test("round 3 item 3: forgotten only when the row is gone AND no shadow grant is outstanding AND the OAuth store does not list it; an unreadable OAuth store forgets nothing", async () => {
  const { env, s, ctx, settle } = setup();
  const cookie = await login(env, ctx);
  const x = await signIn(env, ctx);
  let now = Date.now() + 11 * MIN;
  const tick = async () => { _resetMemory(); const r = await _timedReconcile(env, now); now += 5 * MIN; return r; };
  await tick();
  assert.deepEqual(remembered(env), [x.conn]);
  assert.equal((await revoke(env, ctx, x)).status, 200);
  await settle();
  const p = P(env); delete p.connections[x.conn]; if (p.oauth) delete p.oauth[x.conn]; env.STATE.m.set("profiles", JSON.stringify(p));
  // row gone, not live, no grant - but the OAuth store cannot be listed: kept
  const list0 = env.STATE.list;
  env.STATE.list = async () => { throw new Error("kv down"); };
  await tick();
  env.STATE.list = list0;
  assert.deepEqual(remembered(env), [x.conn], "unknown is not evidence");
  // readable again: all three say gone -> forgotten
  await tick();
  assert.deepEqual(remembered(env), []);
  void cookie;
});

test("round 3 item 3: the FIRST provenance write of a new sign-in is refused -> that sign-in is not seeded in this run (others are); recorded and seeded in the next", async () => {
  const { env, s, ctx } = setup();
  const cookie = await login(env, ctx);
  const plain = "9".repeat(16);
  assert.equal((await rename(env, ctx, cookie, plain, "Plain")).status, 200);
  const x = await signIn(env, ctx);
  let now = Date.now() + 11 * MIN;
  const tick = async () => { _resetMemory(); const r = await _timedReconcile(env, now); now += 5 * MIN; return r; };
  const put0 = env.STATE.put;
  let refused = 0;
  env.STATE.put = async (k, v) => { if (k === RECON_OAUTH_KEY) { refused += 1; throw new Error("kv write refused"); } return put0(k, v); };
  await tick();
  env.STATE.put = put0;
  assert.equal(refused, 1, "the first addition was refused");
  assert.deepEqual(remembered(env), []);
  assert.equal(seeded(s).includes(x.conn), false, "not seeded: its provenance is not recorded (was: seeded)");
  assert.equal(seeded(s).includes(plain), true, "an ordinary profile is seeded as before");
  assert.deepEqual(JSON.parse(env.STATE.m.get(RECON_PENDING_KEY)), [x.conn], "pending, in KV");
  s.log.length = 0;
  await tick();
  assert.deepEqual(remembered(env), [x.conn]);
  assert.equal(seeded(s).includes(x.conn), false, "the run that records it does not seed it yet (it began as pending)");
  assert.deepEqual(JSON.parse(env.STATE.m.get(RECON_PENDING_KEY)), [], "recorded -> no longer pending");
  s.log.length = 0;
  await tick();
  assert.equal(seeded(s).includes(x.conn), true, "recorded -> seeded");
  // the list cannot be READ: a sign-in is not seeded in that run either
  const get0 = env.STATE.get;
  env.STATE.get = async (k, t) => { if (k === RECON_OAUTH_KEY) throw new Error("kv read refused"); return get0(k, t); };
  s.log.length = 0;
  await tick();
  env.STATE.get = get0;
  assert.equal(seeded(s).includes(x.conn), false);
  assert.equal(seeded(s).includes(plain), true);
});

// ---------- third review (gaOA01 2026-12-17) item 3 ----------
const pendingOf = (env) => (env.STATE.m.has(RECON_PENDING_KEY) ? JSON.parse(env.STATE.m.get(RECON_PENDING_KEY)) : []);

test("third review item 3: sign-in -> rename -> first provenance write refused -> /oauth/revoke BEFORE the retry -> the retry run does not seed it, and a shadow grant on it is ended in that run", async () => {
  const { env, s, ctx, settle } = setup();
  const cookie = await login(env, ctx);
  const plain = "9".repeat(16);
  assert.equal((await rename(env, ctx, cookie, plain, "Plain")).status, 200);
  const other = await signIn(env, ctx, "Bystander");
  let now = Date.now() + 11 * MIN;
  const tick = async () => { _resetMemory(); const r = await _timedReconcile(env, now); now += 5 * MIN; return r; };
  await tick();
  assert.deepEqual(remembered(env), [other.conn]);
  const x = await signIn(env, ctx);
  now = Math.max(now, Date.now() + 11 * MIN);
  assert.equal((await rename(env, ctx, cookie, x.conn, "Work laptop")).status, 200);
  // exactly the first provenance write for x is refused
  const put0 = env.STATE.put;
  let refused = 0;
  env.STATE.put = async (k, v) => { if (k === RECON_OAUTH_KEY && refused === 0) { refused += 1; throw new Error("kv write refused"); } return put0(k, v); };
  s.log.length = 0;
  await tick();
  env.STATE.put = put0;
  assert.equal(refused, 1);
  assert.deepEqual(remembered(env), [other.conn], "x is not recorded; the bystander is intact");
  assert.deepEqual(pendingOf(env), [x.conn], "x is pending, persisted");
  assert.equal(seeded(s).includes(x.conn), false, "not seeded in the failing run");
  // the app revokes BEFORE the retry: classic keeps the renamed row and drops its OAuth index
  assert.equal((await revoke(env, ctx, x)).status, 200);
  await settle();
  assert.equal(P(env).connections[x.conn].label, "Work laptop");
  assert.equal(!!(P(env).oauth && P(env).oauth[x.conn]), false, "nothing in classic's document marks x as a sign-in any more");
  s.live.add(x.conn); // however it came to be: a shadow grant on x
  s.log.length = 0;
  const r = await tick(); // the retry
  assert.equal(seeded(s).includes(x.conn), false, "the retry does not seed it (was: seeded, provenance never recorded)");
  assert.equal(seeded(s).includes(plain), true, "an ordinary profile is seeded");
  assert.equal(r.deleted, 1, JSON.stringify(r));
  assert.deepEqual(dels(s), [x.conn], "its shadow grant is ended in this run (was: 4 runs, 0 deletes)");
  assert.equal(s.live.has(x.conn), false);
  assert.deepEqual(remembered(env), [other.conn, x.conn].sort(), "registration succeeded on the retry");
  assert.deepEqual(pendingOf(env), []);
});

test("third review item 3: a pending id stays excluded over several failing runs; it leaves the pending list unrecorded only when retired (row gone and not live in OAuth)", async () => {
  const { env, s, ctx, settle } = setup();
  const cookie = await login(env, ctx);
  const x = await signIn(env, ctx);
  assert.equal((await rename(env, ctx, cookie, x.conn, "Work laptop")).status, 200);
  let now = Date.now() + 11 * MIN;
  const tick = async () => { _resetMemory(); const r = await _timedReconcile(env, now); now += 5 * MIN; return r; };
  const put0 = env.STATE.put;
  env.STATE.put = async (k, v) => { if (k === RECON_OAUTH_KEY) throw new Error("kv write refused"); return put0(k, v); };
  await tick();
  assert.equal((await revoke(env, ctx, x)).status, 200);
  await settle();
  for (let i = 0; i < 3; i++) { s.log.length = 0; await tick(); assert.equal(seeded(s).includes(x.conn), false, "run " + i); assert.deepEqual(pendingOf(env), [x.conn]); }
  // the owner removes the row: no row, no grant, not live -> retired, nothing left to record
  const p = P(env); delete p.connections[x.conn]; env.STATE.m.set("profiles", JSON.stringify(p));
  await tick();
  env.STATE.put = put0;
  assert.deepEqual(pendingOf(env), []);
  assert.deepEqual(remembered(env), []);
});

test("third review item 3: the pending list cannot be read -> only client keys are seeded in that run", async () => {
  const { env, s, ctx } = setup();
  const cookie = await login(env, ctx);
  const plain = "9".repeat(16), k1 = await keyId(MCP_KEY);
  assert.equal((await rename(env, ctx, cookie, plain, "Plain")).status, 200);
  assert.equal((await rename(env, ctx, cookie, k1, "Key")).status, 200);
  const get0 = env.STATE.get;
  env.STATE.get = async (k, t) => { if (k === RECON_PENDING_KEY) throw new Error("kv read refused"); return get0(k, t); };
  _resetMemory();
  await _timedReconcile(env, Date.now() + 11 * MIN);
  env.STATE.get = get0;
  assert.equal(seeded(s).includes(plain), false);
  assert.equal(seeded(s).includes(k1), true);
});

// ---------- fourth review (gaOA01 2026-12-17), coverage note: the ORDER of the two writes ----------
test("fourth review: the pending entry is written BEFORE the provenance write is tried - KV refuses the provenance write and every write after it, the id is already pending", async () => {
  const { env, s, ctx } = setup();
  const cookie = await login(env, ctx);
  const x = await signIn(env, ctx);
  assert.equal((await rename(env, ctx, cookie, x.conn, "Work laptop")).status, 200);
  const put0 = env.STATE.put, order = [];
  let down = false;
  env.STATE.put = async (k, v) => {
    if (k === RECON_OAUTH_KEY) down = true; // from the provenance attempt on, nothing can be written
    if (k === RECON_OAUTH_KEY || k === RECON_PENDING_KEY) order.push((down ? "refused:" : "ok:") + k);
    if (down) throw new Error("kv write refused");
    return put0(k, v);
  };
  _resetMemory();
  let now = Date.now() + 11 * MIN;
  await _timedReconcile(env, now);
  assert.deepEqual(order.slice(0, 2), ["ok:" + RECON_PENDING_KEY, "refused:" + RECON_OAUTH_KEY], "pending first, then the provenance attempt");
  assert.deepEqual(pendingOf(env), [x.conn], "already pending when the provenance write (and all later writes) failed");
  assert.deepEqual(remembered(env), []);
  // still down during the next run, after rename + revoke: excluded all the same
  assert.equal((await revoke(env, ctx, x)).status, 200);
  s.log.length = 0; s.live.add(x.conn);
  _resetMemory(); now += 5 * MIN;
  const r = await _timedReconcile(env, now);
  env.STATE.put = put0;
  assert.equal(seeded(s).includes(x.conn), false);
  assert.equal(r.deleted, 1, JSON.stringify(r));
  assert.deepEqual(dels(s), [x.conn]);
});
