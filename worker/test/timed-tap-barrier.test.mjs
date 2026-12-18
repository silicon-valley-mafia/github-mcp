// Timed access step 3f-7 (review #453 finding 5, part B): the PRE-ARMED barrier and RUNTIME lock spies.
// Everything goes through `worker.fetch` of ../src/index.js with a real AuthGuard object (../src/auth-guard.js) on
// in-memory storage, a frozen clock and fixed entropy, so the tap-ON run and the tap-OFF run can be compared as BYTES.
//   1. pre-armed  - a sampled observe RPC is ENTERED and held (confirmed) before the OAuth code exchange, the token
//                   refresh and the admin sign-in begin; they, an allowed and a denied tools/call all finish while it
//                   is still held; every reply is byte-identical to the tap-OFF run.
//   2. lock spies - the guard's real Locks.acquire / Locks.release are wrapped at runtime (no source-text check):
//                   the same acquisitions and releases, in the same order, with the tap ON and OFF; the guard's
//                   storage is written equally often; no observe RPC is issued while a lock is held.
//   3. a call already forwarded to the runner is held separately (its runner reply is withheld): the flows above
//      finish first; releasing only the runner lets it finish exactly once while the shadow RPC is still held.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { _resetOAuth } from "../src/oauth.js";
import { sha256hex } from "../src/admin.js";
import { keyId, _resetRate, _resetProfilesMemo } from "../src/profiles.js";
import { _resetTapBudget } from "../src/timed-tap.js";
import { AuthGuard, Locks, _resetEvMemory } from "../src/auth-guard.js";
import { _resetEventsMemory } from "../src/admin-events-routes.js"; // the admin-event queue remembers ids per isolate: with fixed entropy the two runs reuse ids

const KEY_RO = "client-key-aaaaaaaaaaaaaaaa", KEY_OFF = "client-key-cccccccccccccccc", RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const PW = "owner-master-password-1", PASSCODE = "one-time-passcode-123456", SALT = "00112233445566778899aabbccddeeff";
const HOST = "https://github-mcp.example.workers.dev", CB = "https://claude.ai/api/mcp/auth_callback", VERIFIER = "verifier-" + "x".repeat(50);
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com", V = "2026-07-28";
const T0 = Date.UTC(2026, 11, 18, 0, 0, 0);
const ID_RO = await keyId(KEY_RO), ID_OFF = await keyId(KEY_OFF);
const READ_TOOL = { name: "get_file_contents", inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, path: { type: "string" } } } };
const WRITE_TOOL = { name: "create_or_update_file", inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, path: { type: "string" }, content: { type: "string" }, message: { type: "string" }, branch: { type: "string" } } } };
const READ_ARGS = { owner: "o", repo: "r", path: "a.txt" };
const WRITE_ARGS = { owner: "o", repo: "r", path: "a.txt", content: "x", message: "m", branch: "main" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => { let t; return Promise.race([p.then((v) => ({ v })), new Promise((r) => { t = setTimeout(() => r({ timeout: true }), ms); })]).finally(() => clearTimeout(t)); };
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
const unhandled = [];
process.on("unhandledRejection", (e) => { unhandled.push(String((e && e.message) || e)); });

function mcpInit(id, method, params, key) {
  const meta = { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" } };
  const nm = params.name;
  return { method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, "mcp-protocol-version": V, "mcp-method": method, ...(nm ? { "mcp-name": nm } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } }) };
}

// One whole run (tap on or off) under a frozen clock and fixed entropy. Returns everything the spies saw.
async function scenario(tapOn) {
  const RealDate = globalThis.Date, realFetch = globalThis.fetch, realRandom = Math.random, realUUID = crypto.randomUUID, realGRV = crypto.getRandomValues;
  const realAcquire = Locks.prototype.acquire, realRelease = Locks.prototype.release;
  let n = 0;
  class FixedDate extends RealDate { constructor(...a) { if (a.length) super(...a); else super(T0); } static now() { return T0; } }
  const order = []; // the order things happened in (the proof of "before")
  const locks = { events: [], held: 0, maxHeld: 0 };
  const runner = { hold: gate(), entered: gate(), posts: [], heldId: 99 };
  const shadow = { barrier: gate(), entered: gate(), released: false, commands: [], heldLocksAtCommand: [], get: 0 };
  try {
    globalThis.Date = FixedDate;
    Math.random = () => 0; // every eligible request is sampled when the tap is on (and the guard sweeps every time, on both runs)
    crypto.randomUUID = () => { n += 1; return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`; };
    crypto.getRandomValues = (a) => { const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i < b.length; i++) { n += 1; b[i] = n & 255; } return a; };
    // RUNTIME lock spies: the real Locks methods, wrapped
    Locks.prototype.acquire = function (name, ...rest) {
      return Promise.resolve(realAcquire.call(this, name, ...rest)).then((got) => {
        if (got && got.token) { locks.held += 1; locks.maxHeld = Math.max(locks.maxHeld, locks.held); locks.events.push("acquire " + name); order.push("lock acquired: " + name); }
        else locks.events.push("acquire-timeout " + name);
        return got;
      });
    };
    Locks.prototype.release = function (name, token) {
      const ok = realRelease.call(this, name, token);
      if (ok) { locks.held -= 1; locks.events.push("release " + name); }
      return ok;
    };
    // the runner / GitHub: the tools/call with id runner.heldId is answered only after runner.hold opens
    globalThis.fetch = async (url, init = {}) => {
      const isReq = typeof url === "object" && url !== null && typeof url.url === "string";
      const u = isReq ? url.url : String(url);
      let body = null;
      try { body = init.body != null ? (typeof init.body === "string" ? init.body : await new Response(init.body).text()) : (isReq && url.body ? await url.clone().text() : null); } catch { body = null; }
      if (u.startsWith(TUNNEL)) {
        let msg = null;
        try { msg = JSON.parse(body); } catch { msg = null; }
        if (msg && msg.method === "tools/call") {
          runner.posts.push(msg.id);
          if (msg.id === runner.heldId) { order.push("runner: held call entered"); runner.entered.open(); await runner.hold.p; order.push("runner: held call answered"); }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ ran: (msg.params || {}).name, id: msg.id }) }] } }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(null, { status: 204 });
    };
    _resetMemory(); _resetSettings(); _resetOAuth(); _resetRate(); _resetProfilesMemo(); _resetTapBudget(); _resetEvMemory(); _resetEventsMemory();
    // KV
    const m = new Map(), kvOps = [];
    const STATE = {
      async get(k, t) { kvOps.push("get " + k); const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
      async put(k, v) { kvOps.push("put " + k); m.set(k, v); },
      async delete(k) { kvOps.push("delete " + k); m.delete(k); },
      async list({ prefix = "" } = {}) { kvOps.push("list " + prefix); return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
    m.set("tools", JSON.stringify({ hash: "h", at: 1, tools: [READ_TOOL, WRITE_TOOL] }));
    m.set("runner", JSON.stringify({ url: TUNNEL, at: T0, run_id: "1", caps: ["unwrap", "tasks", "files"] }));
    m.set("profiles", JSON.stringify({ version: 1, seeded: "2026-12-01T00:00:00.000Z", connections: { [ID_RO]: { tier: "read-only", label: "reader" }, [ID_OFF]: { tier: "read-only", label: "switched off", enabled: false } } }));
    // the REAL AuthGuard object on in-memory storage (one instance per name, as the platform does)
    const guardStore = { puts: 0, deletes: 0 };
    const instances = new Map();
    let env = null;
    const guardOf = (name) => {
      if (!instances.has(name)) {
        const data = new Map();
        const storage = {
          async get(k) { return data.get(k); },
          async put(k, v) { guardStore.puts += 1; data.set(k, v); },
          async delete(k) { guardStore.deletes += 1; return data.delete(k); },
          async list({ prefix = "", limit = Infinity } = {}) { return new Map([...data].filter(([k]) => k.startsWith(prefix)).slice(0, limit)); } };
        instances.set(name, new AuthGuard({ storage, blockConcurrencyWhile: (fn) => fn() }, env));
      }
      return instances.get(name);
    };
    const AUTH_GUARD = { idFromName: (name) => name, get: (name) => ({ fetch: (u, init) => guardOf(name).fetch(u instanceof Request ? u : new Request(u, init)) }) };
    // the TIMED_SHADOW binding: every observe RPC is held until shadow.barrier opens
    const stub = { command(c) {
      shadow.commands.push(c); shadow.heldLocksAtCommand.push(locks.held);
      order.push("shadow: observe RPC entered (held)"); shadow.entered.open();
      return shadow.barrier.p.then(() => ({ ok: true, shadow_only: true, observed: "mismatched", elevated: true, allow: true }));
    } };
    const TIMED_SHADOW = { idFromName: (x) => "id:" + x, get() { shadow.get += 1; return stub; } };
    env = { MCP_KEY: [KEY_RO, KEY_OFF].join(","), RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE, AUTH_GUARD, OAUTH: "on", ADMIN_MASTER_PASSWORD: PW, TOOL_LISTING: "full",
      AUDIT: "off", PROFILE_SNAPSHOTS: "off", WAKE_WAIT_MS: "0", TIMED_SHADOW, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: tapOn ? "1" : "0" };
    const jobs = [], replies = [];
    const send = (path, init) => {
      const ctx = { waitUntil(p) { jobs.push(Promise.resolve(p).catch(() => {})); } };
      return (async () => { const r = await worker.fetch(new Request(`${HOST}${path}`, init), env, ctx); return { status: r.status, headers: [...r.headers].sort(), body: Buffer.from(await r.arrayBuffer()) }; })();
    };
    // a flow step: must answer on its own, while the shadow RPC and the forwarded call are both still held
    const run = async (name, path, init) => {
      order.push("begin: " + name);
      const out = await within(send(path, init), 20000);
      assert.ok(!out.timeout, name + ": the reply waited for something");
      assert.equal(shadow.released, false, name + ": answered while the shadow RPC was held");
      order.push("end: " + name);
      replies.push({ name, status: out.v.status, headers: out.v.headers, body_base64: out.v.body.toString("base64") });
      return { ...out.v, text: out.v.body.toString("utf8") };
    };
    const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
    const adminPost = (body, headers = {}) => ({ method: "POST", headers: { ...headers, "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify(body) });

    // ---- 0. PRE-ARM: a sampled request; its observe RPC is entered and stays held ----
    await run("pre-arm: tools/list", "/mcp", mcpInit(1, "tools/list", {}, KEY_RO));
    if (tapOn) {
      const armed = await within(shadow.entered.p, 5000);
      assert.ok(!armed.timeout, "the observe RPC was entered");
      assert.equal(shadow.commands.length, 1, "exactly one RPC is in flight");
      assert.equal(shadow.commands[0].type, "observe");
      assert.equal(shadow.released, false);
    } else assert.equal(shadow.commands.length, 0, "tap off: no RPC");
    order.push("CONFIRMED: pre-armed");
    // ---- 0b. a call that is ALREADY FORWARDED to the runner and held there (not awaited) ----
    order.push("begin: held forwarded call");
    const heldCall = send("/mcp", mcpInit(runner.heldId, "tools/call", { name: "get_file_contents", arguments: READ_ARGS }, KEY_RO));
    let heldDone = false;
    heldCall.then(() => { heldDone = true; }, () => { heldDone = true; });
    assert.ok(!(await within(runner.entered.p, 5000)).timeout, "the call reached the runner");
    order.push("CONFIRMED: forwarded call held at the runner");
    // ---- 1. the flows: all begin AFTER the confirmations above ----
    const challenge = Buffer.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)))).toString("base64url");
    const client = JSON.parse((await run("oauth register", "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CB] }) })).text);
    const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", state: "s", resource: `${HOST}/mcp`, scope: "mcp" });
    const page = (await run("oauth authorize page", `/oauth/authorize?${q}`)).text;
    const req = /name="req" value="([^"]+)"/.exec(page)[1];
    const approved = await run("oauth sign-in (approve)", "/oauth/authorize", form({ req, password: PW, decision: "approve" }));
    const code = new URL(new Headers(approved.headers).get("location")).searchParams.get("code");
    const tok = JSON.parse((await run("oauth code exchange", "/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: client.client_id, code_verifier: VERIFIER }))).text);
    assert.ok(tok.access_token && tok.refresh_token, "signed in");
    const tok2 = JSON.parse((await run("oauth refresh", "/oauth/token", form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: client.client_id }))).text);
    assert.ok(tok2.access_token && tok2.refresh_token !== tok.refresh_token, "refreshed");
    const ping = await run("bearer request (ping) with the refreshed OAuth token", "/mcp", mcpInit(2, "ping", {}, tok2.access_token));
    assert.ok(ping.status !== 401 && ping.text.includes("jsonrpc"), "the refreshed bearer was verified (the request reached the MCP handler): " + ping.status);
    const allowed = await run("tools/call allowed", "/mcp", mcpInit(3, "tools/call", { name: "get_file_contents", arguments: READ_ARGS }, KEY_RO));
    assert.ok(allowed.text.includes("ran"), allowed.text.slice(0, 200));
    const denied = await run("tools/call denied", "/mcp", mcpInit(4, "tools/call", { name: "create_or_update_file", arguments: WRITE_ARGS }, KEY_RO));
    assert.match(denied.text, /PERMISSION_DENIED \(tier_too_low/);
    const enabled = await run("admin enable", "/admin/control", adminPost({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, { "x-runner-key": RUNNER_KEY }));
    assert.equal(enabled.status, 200, enabled.text.slice(0, 200));
    const login = await run("admin sign-in", "/admin/login", adminPost({ passcode: PASSCODE, password: PW }));
    assert.equal(login.status, 200, login.text.slice(0, 200));
    // ---- 2. both barriers are still closed ----
    await sleep(20);
    assert.equal(heldDone, false, "the forwarded call is still waiting for the runner");
    assert.equal(shadow.released, false);
    order.push("CONFIRMED: flows finished, both still held");
    // ---- 3. release ONLY the runner: the forwarded call finishes exactly once, the shadow RPC still held ----
    runner.hold.open();
    const fin = await within(heldCall, 20000);
    assert.ok(!fin.timeout, "the forwarded call finished once its runner answered");
    assert.equal(shadow.released, false, "... while the shadow RPC is still held");
    order.push("end: held forwarded call");
    replies.push({ name: "held forwarded call", status: fin.v.status, headers: fin.v.headers, body_base64: fin.v.body.toString("base64") });
    const heldText = fin.v.body.toString("utf8");
    // ---- 4. release the shadow; nothing changes after the fact ----
    const commandsBefore = shadow.commands.length;
    shadow.released = true; shadow.barrier.open();
    await Promise.allSettled(jobs);
    await sleep(5);
    return { replies, order, locks, guardStore, kvOps, runnerPosts: runner.posts, heldId: runner.heldId, heldText, shadow: { commands: shadow.commands, heldLocksAtCommand: shadow.heldLocksAtCommand, get: shadow.get, commandsBefore }, jobs: jobs.length };
  } finally {
    globalThis.Date = RealDate; globalThis.fetch = realFetch; Math.random = realRandom; crypto.randomUUID = realUUID; crypto.getRandomValues = realGRV;
    Locks.prototype.acquire = realAcquire; Locks.prototype.release = realRelease;
  }
}

const OFF = await scenario(false);
const ON = await scenario(true);
const AUTH = ["oauth register", "oauth authorize page", "oauth sign-in (approve)", "oauth code exchange", "oauth refresh", "admin enable", "admin sign-in"];
const at = (r, s) => r.order.indexOf(s);

test("3f-7 (1) pre-armed barrier: an observe RPC is entered and held BEFORE the OAuth code exchange, the token refresh and the admin sign-in begin; they and an allowed + a denied tools/call finish while it is held", () => {
  assert.equal(ON.shadow.commands[0].type, "observe");
  const armed = at(ON, "shadow: observe RPC entered (held)");
  assert.ok(armed >= 0 && armed < at(ON, "CONFIRMED: pre-armed"), "entered, then confirmed");
  for (const f of ["oauth register", "oauth sign-in (approve)", "oauth code exchange", "oauth refresh", "bearer request (ping) with the refreshed OAuth token", "tools/call allowed", "tools/call denied", "admin enable", "admin sign-in"]) {
    assert.ok(at(ON, "begin: " + f) > at(ON, "CONFIRMED: pre-armed"), f + " began after the RPC was confirmed held");
    assert.ok(at(ON, "begin: " + f) > at(ON, "CONFIRMED: forwarded call held at the runner"), f + " began after the forwarded call was confirmed held");
    assert.ok(at(ON, "end: " + f) > at(ON, "begin: " + f) && at(ON, "end: " + f) < at(ON, "CONFIRMED: flows finished, both still held"), f + " finished before any release");
  }
  // run() itself asserted for every reply: no timeout, shadow.released === false
  assert.equal(ON.replies.length, 12);
  // the observations: the pre-arm listing, the held call, the allowed and the denied call - never an auth request
  assert.deepEqual(ON.shadow.commands.map((c) => [c.observation.kind, c.observation.decision, c.observation.reason]), [["list", "allow", "ok"], ["call", "allow", "ok"], ["call", "allow", "ok"], ["call", "deny", "tier_too_low"]]);
  assert.equal(ON.shadow.commandsBefore, ON.shadow.commands.length, "the release caused no further RPC");
  assert.deepEqual(OFF.shadow, { commands: [], heldLocksAtCommand: [], get: 0, commandsBefore: 0 }, "tap off: the binding is never touched");
  assert.deepEqual(unhandled, []);
});

test("3f-7 (1) bytes: every reply of the tap-ON run - the auth replies included (tokens, cookies, redirects) - is byte-identical to the tap-OFF run (status, headers, raw body)", () => {
  assert.deepEqual(ON.replies.map((r) => r.name), OFF.replies.map((r) => r.name));
  for (let i = 0; i < OFF.replies.length; i++) {
    const a = ON.replies[i], b = OFF.replies[i];
    assert.equal(a.status, b.status, a.name + ": status");
    assert.deepEqual(a.headers, b.headers, a.name + ": headers");
    assert.ok(Buffer.from(a.body_base64, "base64").equals(Buffer.from(b.body_base64, "base64")), a.name + ": body bytes");
  }
  for (const n of AUTH) assert.ok(OFF.replies.some((r) => r.name === n), n + " is among the compared replies");
  const ex = OFF.replies.find((r) => r.name === "oauth code exchange"), rf = OFF.replies.find((r) => r.name === "oauth refresh");
  assert.ok(Buffer.from(ex.body_base64, "base64").toString().includes("access_token") && Buffer.from(rf.body_base64, "base64").toString().includes("refresh_token"), "real token replies, compared whole");
  assert.deepEqual(ON.kvOps, OFF.kvOps, "the same KV operations in the same order");
});

test("3f-7 (2) runtime lock spies: the guard's real lock is acquired and released exactly as often, in the same order, with the tap ON as OFF; its storage is written equally often; no observe RPC is issued while a lock is held", () => {
  assert.deepEqual(ON.locks.events, OFF.locks.events, "acquisitions and releases, in order");
  const count = (r, p) => r.locks.events.filter((e) => e.startsWith(p)).length;
  assert.ok(count(OFF, "acquire ") >= 1, "the flows really take the lock: " + JSON.stringify(OFF.locks.events));
  assert.equal(count(OFF, "acquire "), count(OFF, "release "), "every acquisition was released");
  assert.equal(count(ON, "acquire "), count(ON, "release "));
  assert.equal(count(OFF, "acquire-timeout "), 0);
  assert.equal(count(ON, "acquire-timeout "), 0, "nobody waited a lock out");
  assert.deepEqual([ON.locks.held, OFF.locks.held], [0, 0], "nothing is left held");
  assert.equal(ON.locks.maxHeld, OFF.locks.maxHeld);
  assert.deepEqual(ON.guardStore, OFF.guardStore, "guard storage puts / deletes");
  assert.ok(OFF.guardStore.puts >= 1);
  assert.deepEqual(ON.shadow.heldLocksAtCommand, ON.shadow.commands.map(() => 0), "0 observe RPCs under a held lock");
  assert.equal(ON.jobs - OFF.jobs, ON.shadow.commands.length, "the tap added one waitUntil per observation and nothing else");
});

test("3f-7 (2) the call already forwarded to the runner, held separately: it finishes only after its runner answers, exactly once, before the shadow RPC is released - with the tap ON and OFF alike", () => {
  for (const [name, r] of [["on", ON], ["off", OFF]]) {
    assert.ok(at(r, "runner: held call entered") < at(r, "begin: oauth register"), name + ": forwarded before the flows");
    assert.ok(at(r, "runner: held call answered") > at(r, "CONFIRMED: flows finished, both still held"), name + ": answered only after the flows");
    assert.ok(at(r, "end: held forwarded call") > at(r, "runner: held call answered"), name);
    assert.equal(r.runnerPosts.filter((id) => id === r.heldId).length, 1, name + ": forwarded exactly once (no retry, no duplicate)");
    assert.deepEqual(r.runnerPosts, [r.heldId, 3], name + ": the runner saw the held call and the allowed call, nothing else");
    assert.ok(r.heldText.includes(`\\"id\\":${r.heldId}`) && r.heldText.includes("ran"), name + ": its own answer: " + r.heldText.slice(0, 200));
    assert.equal(r.replies.filter((x) => x.name === "held forwarded call").length, 1, name + ": one reply");
  }
});
