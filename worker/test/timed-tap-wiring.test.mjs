// Timed access step 3f-2: the sampled tap WIRED into the real index.js fetch (dark by default).
// Gates of the brief (plan sections 3 and 5), all through `worker.fetch` of ../src/index.js:
//   a. OFF = unset  - HEAD against HEAD: mirror off / sample 0 / unset / invalid / binding missing / outside the
//                     cohort give byte-identical status, headers and body as THIS tree run with no timed variable at
//                     all, with the same KV operations, the same calls to other servers, the same number of waitUntil
//                     calls and 0 calls on the binding. It does NOT compare with main: that is
//                     timed-main-parity.test.mjs (pinned main bytes, incl. the expiry instant and a rate refusal).
//   b. ON + barrier - the shadow RPC is held unresolved: every reply (allowed call, denied call, tools/list, /wake,
//                     files link, an OAuth sign-in + refresh, the admin sign-in) finishes BEFORE the barrier is
//                     released; reply bytes are identical to OFF; a shadow that claims a write grant changes nothing.
//   c. failures     - the RPC throws / rejects / reports quota / the object cannot be reached: replies unchanged.
//   d. spies        - no extra KV read or write, no extra call to the runner or GitHub, at most 1 RPC per request,
//                     exactly 1 extra waitUntil per sampled request; the hook sites are outside every lock.
// The reference in THIS file (named MAIN / "main" below for historical reasons) is the HEAD tree with an env WITHOUT
// any timed variable or binding; main's index.js is not loaded here. The real main comparison: timed-main-parity.test.mjs.
// The pre-armed barrier and the runtime lock spies: timed-tap-barrier.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { _resetOAuth } from "../src/oauth.js";
import { sha256hex } from "../src/admin.js";
import { keyId, _resetRate, _resetProfilesMemo } from "../src/profiles.js";
import { GITHUB_TOOLS_TOOL } from "../src/listing.js";
import { _resetTapBudget } from "../src/timed-tap.js";
// 3f-3: the rate is capped at 0.01: these gates ask for "every request sampled", so the random source returns 0;
// the per-isolate budget (60 / minute) is reset with the other memories before each scenario.
Math.random = () => 0;

const KEY_RO = "client-key-aaaaaaaaaaaaaaaa"; // a read-only connection that is on
const KEY_OFF = "client-key-cccccccccccccccc"; // a connection that is switched off
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
const PW = "owner-master-password-1";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const HOST = "https://github-mcp.example.workers.dev";
const CB = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "verifier-" + "x".repeat(50);
const TUNNEL = "https://quiet-marble-otter.trycloudflare.com";
const V = "2026-07-28";
const ID_RO = await keyId(KEY_RO), ID_OFF = await keyId(KEY_OFF);
const READ_TOOL = { name: "get_file_contents", inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, path: { type: "string" } } } };
const WRITE_TOOL = { name: "create_or_update_file", inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, path: { type: "string" }, content: { type: "string" }, message: { type: "string" }, branch: { type: "string" } } } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => { let t; return Promise.race([p.then((v) => ({ v })), new Promise((r) => { t = setTimeout(() => r({ timeout: true }), ms); })]).finally(() => clearTimeout(t)); };
const norm = (s) => String(s).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<iso>").replace(/\b1\d{12}\b/g, "<ms>");
const unhandled = [];
process.on("unhandledRejection", (e) => { unhandled.push(String((e && e.message) || e)); });

// KV with a log of every operation (spy: no extra read or write)
function kv() {
  const m = new Map(), ops = [];
  return { m, ops,
    async get(k, t) { ops.push("get " + k); const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { ops.push("put " + k); m.set(k, v); },
    async delete(k) { ops.push("delete " + k); m.delete(k); },
    async list({ prefix = "" } = {}) { ops.push("list " + prefix); return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
}
// The TIMED_SHADOW binding (spy). hold = every RPC stays unresolved until release(); fail = how the RPC breaks.
// Its normal answer CLAIMS a live write grant and an "allow": nothing of it may reach a classic reply.
const HOSTILE = { ok: true, shadow_only: true, observed: "mismatched", elevated: true, allow: true, decision: "allow", profile: { tier: "full", enabled: true }, grant: { tier: "full" } };
function shadow({ hold = false, fail = null } = {}) {
  const log = [], touches = { idFromName: 0, get: 0, command: 0 };
  let open = false, release;
  const barrier = new Promise((r) => { release = r; });
  const stub = { command(c) {
    touches.command += 1; log.push(c);
    if (fail === "throw") throw new Error("shadow threw");
    if (fail === "reject") return Promise.reject(new Error("shadow rejected"));
    if (fail === "quota") return Promise.reject(Object.assign(new Error("Exceeded allowed rows written in Durable Objects free tier."), { overloaded: true, retryable: false }));
    if (hold) return barrier.then(() => ({ ...HOSTILE }));
    return Promise.resolve({ ...HOSTILE });
  } };
  const ns = { idFromName(n) { touches.idFromName += 1; return "id:" + n; }, get() { touches.get += 1; if (fail === "get") throw new Error("object unreachable"); return stub; } };
  return { ns, log, touches, released: () => open, release: () => { open = true; release(); } };
}
const MODES = {
  main: () => ({}), // no timed variable, no binding: the reference (HEAD without the feature, not the main branch)
  "mirror off": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "off", TIMED_SHADOW_SAMPLE: "1" }),
  "mirror '1'": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "1", TIMED_SHADOW_SAMPLE: "1" }),
  "mirror unset": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_SAMPLE: "1" }),
  "sample 0": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "0" }),
  "sample unset": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" }),
  "sample invalid": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "50%" }),
  "binding missing": () => ({ TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "1" }),
  "outside the cohort": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "1", TIMED_SHADOW_COHORT: "ffffffffffffffff" }),
  on: (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "1" }),
};
function setup(mode, shadowOpts = {}) {
  _resetMemory(); _resetSettings(); _resetOAuth(); _resetRate(); _resetProfilesMemo(); _resetTapBudget();
  net = [];
  const STATE = kv();
  STATE.m.set("tools", JSON.stringify({ hash: "h", at: 1, tools: [READ_TOOL, WRITE_TOOL] }));
  STATE.m.set("runner", JSON.stringify({ url: TUNNEL, at: Date.now(), run_id: "1", caps: ["unwrap", "tasks", "files"] }));
  STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "2026-12-01T00:00:00.000Z", connections: {
    [ID_RO]: { tier: "read-only", label: "reader" }, [ID_OFF]: { tier: "read-only", label: "switched off", enabled: false } } }));
  const s = shadow(shadowOpts);
  const env = { MCP_KEY: [KEY_RO, KEY_OFF].join(","), RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE, OAUTH: "on", ADMIN_MASTER_PASSWORD: PW, TOOL_LISTING: "full",
    AUDIT: "off", PROFILE_SNAPSHOTS: "off", WAKE_WAIT_MS: "0", ...MODES[mode](s) };
  return { env, s, jobs: [], hold: !!shadowOpts.hold };
}
// every call to another server (the runner, GitHub) is recorded and answered here
let net = [];
globalThis.fetch = async (url, init = {}) => {
  const isReq = typeof url === "object" && url !== null && typeof url.url === "string";
  const u = isReq ? url.url : String(url);
  const method = init.method || (isReq ? url.method : "GET");
  let headers = {};
  try { headers = Object.fromEntries(new Headers(init.headers || (isReq ? url.headers : {}))); } catch { headers = {}; }
  let body = null;
  try { body = init.body != null ? (typeof init.body === "string" ? init.body : await new Response(init.body).text()) : (isReq && url.body ? await url.clone().text() : null); } catch { body = "<unreadable>"; }
  net.push({ url: u, method, headers: Object.entries(headers).sort().map(([k, v]) => [k, norm(v)]), body: body === null ? null : norm(body) });
  if (u.startsWith(TUNNEL)) {
    let msg = null;
    try { msg = JSON.parse(body); } catch { msg = null; }
    if (msg && msg.method === "tools/call") {
      const p = msg.params || {};
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ ran: p.name }) }] } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(null, { status: 204 });
};
const ctxOf = () => { const jobs = []; return { jobs, waitUntil(p) { jobs.push(Promise.resolve(p).catch(() => {})); } }; };
function mcpInit(id, method, params, key) {
  const meta = { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" } };
  const nm = params.name || (method === "tools/call" ? "" : undefined);
  return { method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, "mcp-protocol-version": V, "mcp-method": method, ...(nm ? { "mcp-name": nm } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } }) };
}
const mcpReq = (id, method, params, key) => new Request(`${HOST}/mcp`, mcpInit(id, method, params, key));
const READ_ARGS = { owner: "o", repo: "r", path: "a.txt" };
const WRITE_ARGS = { owner: "o", repo: "r", path: "a.txt", content: "x", message: "m", branch: "main" };
const bearer = (k) => ({ authorization: `Bearer ${k}` });
// [name, request, the observation the tap must hand over when on: id, kind, tool, decision]
const STEPS = [
  ["tools/list (on)", () => mcpReq(1, "tools/list", {}, KEY_RO), [ID_RO, "list", null, "allow"]],
  ["tools/call allowed", () => mcpReq(2, "tools/call", { name: "get_file_contents", arguments: READ_ARGS }, KEY_RO), [ID_RO, "call", "get_file_contents", "allow"]],
  ["tools/call denied (level)", () => mcpReq(3, "tools/call", { name: "create_or_update_file", arguments: WRITE_ARGS }, KEY_RO), [ID_RO, "call", "create_or_update_file", "deny"]],
  ["tools/call denied (off)", () => mcpReq(4, "tools/call", { name: "get_file_contents", arguments: READ_ARGS }, KEY_OFF), [ID_OFF, "call", "get_file_contents", "deny"]],
  ["tools/list (off)", () => mcpReq(5, "tools/list", {}, KEY_OFF), [ID_OFF, "list", null, "deny"]],
  ["github_tools", () => mcpReq(6, "tools/call", { name: GITHUB_TOOLS_TOOL.name, arguments: { query: "file" } }, KEY_RO), [ID_RO, "list", GITHUB_TOOLS_TOOL.name, "allow"]],
  ["/wake (off)", () => new Request(`${HOST}/wake`, { method: "POST", headers: bearer(KEY_OFF) }), [ID_OFF, "wake", null, "deny"]],
  ["/wake (on)", () => new Request(`${HOST}/wake`, { method: "POST", headers: bearer(KEY_RO) }), [ID_RO, "wake", null, "allow"]],
  ["files link (off)", () => new Request(`${HOST}/mcp/files/d/abc`, { headers: bearer(KEY_OFF) }), [ID_OFF, "files", null, "deny"]],
  ["files link (on)", () => new Request(`${HOST}/mcp/files/d/abc`, { headers: bearer(KEY_RO) }), [ID_RO, "files", null, "allow"]],
];
// one request through the real fetch handler; everything it caused is sliced out of the spies
async function step(w, name, makeReq, ctx = ctxOf()) {
  const k0 = w.env.STATE.ops.length, n0 = net.length, c0 = w.s.log.length, g0 = w.s.touches.get, j0 = ctx.jobs.length;
  const out = await within((async () => { const r = await worker.fetch(makeReq(), w.env, ctx); return { status: r.status, headers: [...r.headers].sort(), body: await r.text() }; })(), 20000);
  assert.ok(!out.timeout, name + ": the reply waited for something");
  assert.equal(w.s.released(), false, name + ": answered before the barrier was released");
  await Promise.race([Promise.allSettled(ctx.jobs), sleep(w.hold ? 150 : 2000)]); // background work of this request (the held RPC never settles)
  w.jobs.push(...ctx.jobs);
  return { name, reply: out.v, waits: ctx.jobs.length - j0, kv: w.env.STATE.ops.slice(k0), net: net.slice(n0), cmds: w.s.log.slice(c0), gets: w.s.touches.get - g0 };
}
async function battery(w) {
  const out = [];
  for (const [name, makeReq] of STEPS) out.push(await step(w, name, makeReq));
  return out;
}
const classic = (steps) => steps.map((x) => ({ name: x.name, reply: x.reply, kv: x.kv, net: x.net })); // what classic did, byte for byte
const replies = (steps) => steps.map((x) => ({ name: x.name, reply: x.reply }));
const deniedCode = (x) => (/PERMISSION_DENIED \(([a-z_]+), connection [a-f0-9]{16}\)/.exec(x.reply.body) || [])[1];
let MAIN = null; // the reference run, checked once
async function reference() {
  if (MAIN) return MAIN;
  const w = setup("main");
  const b = await battery(w);
  await Promise.allSettled(w.jobs);
  const by = Object.fromEntries(b.map((x) => [x.name, x]));
  // the battery really exercises classic: a listing, a forwarded call, two refusals, the two connectionOff checks
  assert.equal(by["tools/list (on)"].reply.status, 200);
  assert.ok(by["tools/list (on)"].reply.body.includes("get_file_contents"), by["tools/list (on)"].reply.body.slice(0, 300));
  assert.ok(!by["tools/list (off)"].reply.body.includes("get_file_contents"), "a switched-off connection lists nothing");
  assert.ok(by["tools/call allowed"].reply.body.includes("ran"), by["tools/call allowed"].reply.body.slice(0, 300));
  assert.ok(by["tools/call allowed"].net.filter((c) => c.url.startsWith(TUNNEL) && c.method === "POST").length >= 1, "the allowed call is forwarded to the runner");
  assert.ok(deniedCode(by["tools/call denied (level)"]) && !/^connection_/.test(deniedCode(by["tools/call denied (level)"])), "refused for a permission reason: " + by["tools/call denied (level)"].reply.body.slice(0, 300));
  assert.equal(deniedCode(by["tools/call denied (off)"]), "connection_disabled");
  for (const n of ["tools/call denied (level)", "tools/call denied (off)", "tools/list (off)", "github_tools", "/wake (off)", "files link (off)"]) assert.equal(by[n].net.filter((c) => c.url.startsWith(TUNNEL)).length, 0, n + ": nothing reaches the runner");
  assert.equal(by["/wake (off)"].reply.status, 403);
  assert.ok(by["/wake (off)"].reply.body.includes("switched off"));
  assert.ok(!by["/wake (on)"].reply.body.includes("switched off"));
  assert.equal(by["files link (off)"].reply.status, 403);
  assert.ok(by["files link (off)"].reply.body.includes("switched off"));
  assert.ok(!by["files link (on)"].reply.body.includes("switched off"));
  assert.deepEqual(w.s.touches, { idFromName: 0, get: 0, command: 0 });
  MAIN = b;
  return b;
}

test("3f-2 (a) OFF = unset (head against head; main itself: timed-main-parity.test.mjs): mirror off / '1' / unset, sample 0 / unset / invalid, binding missing, outside the cohort - byte-identical to this tree without any timed variable, the same KV operations and outside calls, the same waitUntil count, 0 binding calls", async () => {
  const main = await reference();
  // the reference is stable: a second run without any timed variable gives the same bytes
  const again = setup("main");
  assert.deepEqual(classic(await battery(again)), classic(main), "the reference itself is deterministic");
  await Promise.allSettled(again.jobs);
  for (const mode of Object.keys(MODES).filter((m) => m !== "main" && m !== "on")) {
    const w = setup(mode);
    const b = await battery(w);
    await Promise.allSettled(w.jobs);
    assert.deepEqual(classic(b), classic(main), mode + ": status, headers, body, KV operations and outside calls are those of the tree without any timed variable");
    assert.deepEqual(b.map((x) => x.waits), main.map((x) => x.waits), mode + ": no extra waitUntil");
    assert.deepEqual(w.s.touches, { idFromName: 0, get: 0, command: 0 }, mode + ": the binding is never called");
    assert.deepEqual(w.s.log, [], mode);
  }
  assert.deepEqual(unhandled, []);
});

test("3f-2 (b) ON + barrier: with the shadow RPC held unresolved every reply finishes before the release and is byte-identical to OFF; each decision is handed over once, with nothing but id / kind / tool / decision / code / clock; a shadow that claims a write grant changes nothing", async () => {
  const main = await reference();
  const t0 = Date.now();
  const w = setup("on", { hold: true });
  const b = await battery(w); // step() asserts: no reply waited, none came after the release
  assert.equal(w.s.released(), false, "the barrier is still closed: every reply above was built without the shadow");
  assert.deepEqual(replies(b), replies(main), "reply bytes (status, headers, body) are those of OFF");
  // the classic refusal stands although the shadow would answer 'allow' with a full-level grant
  assert.ok(deniedCode(b[2]) && deniedCode(b[2]) === deniedCode(main[2]), "the same classic refusal code");
  assert.equal(b[2].net.filter((c) => c.url.startsWith(TUNNEL)).length, 0, "the refused write never reaches the runner");
  // every decision was handed over: exactly one RPC per request, issued although nothing waits for it
  const t1 = Date.now();
  b.forEach((x, i) => {
    assert.equal(x.cmds.length, 1, x.name + ": one RPC");
    const c = x.cmds[0], o = c.observation, want = STEPS[i][2];
    assert.deepEqual(Object.keys(c).sort(), ["observation", "type"], x.name);
    assert.equal(c.type, "observe");
    assert.deepEqual(Object.keys(o).sort(), ["at", "decision", "generation", "id", "kind", "reason", "tool"], x.name + ": the bounded shape, nothing else");
    assert.deepEqual([o.id, o.kind, o.tool, o.decision, o.generation], [...want, null], x.name);
    const code = deniedCode(x); // a refused tools/call: the tap carries classic's own code
    assert.equal(o.reason, want[3] === "allow" ? "ok" : (code || "connection_off"), x.name);
    assert.ok(Date.parse(o.at) >= t0 - 1 && Date.parse(o.at) <= t1 + 1, x.name + ": the decision's clock");
    assert.equal(new Date(Date.parse(o.at)).toISOString(), o.at);
  });
  const sent = JSON.stringify(w.s.log);
  for (const secret of [KEY_RO, KEY_OFF, RUNNER_KEY, "Bearer", "a.txt", "authorization", "content-type"]) assert.ok(!sent.includes(secret), "never a token, header, argument or path: " + secret);
  // the release changes nothing after the fact
  w.s.release();
  await Promise.allSettled(w.jobs);
  assert.equal(w.s.touches.command, STEPS.length);
  assert.deepEqual(unhandled, []);
});

test("3f-2 (b) ON + barrier: an OAuth sign-in (code exchange), a token refresh and the admin sign-in finish before the release, get no observation hook, and write to KV exactly as often as with the tap off", async () => {
  async function flows(mode, opts) {
    const w = setup(mode, opts);
    const rows = [];
    const run = async (name, path, init = {}) => {
      const ctx = ctxOf(), c0 = w.s.log.length, k0 = w.env.STATE.ops.length;
      const out = await within((async () => { const r = await worker.fetch(new Request(`${HOST}${path}`, init), w.env, ctx); return { r, text: await r.text() }; })(), 20000);
      assert.ok(!out.timeout, mode + " / " + name + ": the reply waited for something");
      assert.equal(w.s.released(), false, mode + " / " + name);
      const writes = w.env.STATE.ops.slice(k0).filter((o) => /^(put|delete) /.test(o)).length;
      await Promise.race([Promise.allSettled(ctx.jobs), sleep(w.hold ? 150 : 2000)]);
      w.jobs.push(...ctx.jobs);
      rows.push({ name, status: out.v.r.status, writes, observes: w.s.log.slice(c0).filter((c) => c.type === "observe").length });
      return out.v;
    };
    const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
    const adminPost = (body, headers = {}) => ({ method: "POST", headers: { ...headers, "content-type": "application/json", "x-admin": "1" }, body: JSON.stringify(body) });
    const challenge = Buffer.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)))).toString("base64url");
    const client = JSON.parse((await run("oauth register", "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CB] }) })).text);
    const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", state: "s", resource: `${HOST}/mcp`, scope: "mcp" });
    const page = (await run("oauth authorize page", `/oauth/authorize?${q}`)).text;
    const req = /name="req" value="([^"]+)"/.exec(page)[1];
    const approved = await run("oauth sign-in (approve)", "/oauth/authorize", form({ req, password: PW, decision: "approve" }));
    const code = new URL(approved.r.headers.get("location")).searchParams.get("code");
    const tok = JSON.parse((await run("oauth code exchange", "/oauth/token", form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: client.client_id, code_verifier: VERIFIER }))).text);
    assert.ok(tok.access_token && tok.refresh_token, mode + ": signed in");
    const tok2 = JSON.parse((await run("oauth refresh", "/oauth/token", form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: client.client_id }))).text);
    assert.ok(tok2.access_token && tok2.refresh_token !== tok.refresh_token, mode + ": refreshed");
    // bearer verification itself has no hook: the ONE observation of this request is the listing decision
    const listed = await run("tools/list with the OAuth token", "/mcp", mcpInit(1, "tools/list", {}, tok2.access_token));
    assert.equal(listed.r.status, 200, mode + ": " + listed.text.slice(0, 200));
    await run("ping with the OAuth token", "/mcp", mcpInit(2, "ping", {}, tok2.access_token));
    await run("admin enable", "/admin/control", adminPost({ action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, { "x-runner-key": RUNNER_KEY }));
    const login = await run("admin sign-in", "/admin/login", adminPost({ passcode: PASSCODE, password: PW }));
    assert.equal(login.r.status, 200, mode + ": admin signed in");
    return { w, rows };
  }
  const off = await flows("sample 0"); // the mirror on, the tap off
  await Promise.allSettled(off.w.jobs);
  const on = await flows("on", { hold: true });
  assert.equal(on.w.s.released(), false, "every reply above was built while the shadow RPC was still held");
  assert.deepEqual(on.rows.map((r) => [r.name, r.status, r.writes]), off.rows.map((r) => [r.name, r.status, r.writes]), "same status and the same number of KV writes per request");
  assert.deepEqual(off.rows.map((r) => r.observes), off.rows.map(() => 0), "tap off: nothing is observed");
  assert.deepEqual(on.rows.filter((r) => r.observes !== 0).map((r) => [r.name, r.observes]), [["tools/list with the OAuth token", 1]], "no hook on registration, sign-in, code exchange, refresh, ping or the admin sign-in");
  on.w.s.release();
  await Promise.allSettled(on.w.jobs);
  assert.deepEqual(unhandled, []);
});

test("3f-2 (c) the RPC throws / rejects / reports quota / the object cannot be reached while ON: every reply is byte-identical to OFF and nothing is left unhandled", async () => {
  const main = await reference();
  for (const fail of ["throw", "reject", "quota", "get"]) {
    const w = setup("on", { fail });
    const b = await battery(w);
    await Promise.allSettled(w.jobs);
    await sleep(5);
    assert.deepEqual(classic(b), classic(main), fail + ": status, headers, body, KV operations and outside calls are those of main");
    assert.equal(w.s.touches.get, STEPS.length, fail + ": it was tried once per request");
    assert.equal(w.s.touches.command, fail === "get" ? 0 : STEPS.length, fail);
    assert.deepEqual(unhandled, [], fail);
  }
});

test("3f-2 (d) spies while ON: no extra KV read or write, no extra call to the runner or GitHub (same URLs, headers and bodies), exactly 1 RPC and 1 extra waitUntil per sampled request, never 2 RPCs for one request", async () => {
  const main = await reference();
  const w = setup("on");
  const b = await battery(w);
  await Promise.allSettled(w.jobs);
  assert.deepEqual(classic(b), classic(main), "replies, KV operations (reads and writes, in order) and outside calls are those of main");
  assert.deepEqual(b.map((x) => x.waits), main.map((x) => x.waits + 1), "one hand-over per sampled request, nothing else");
  assert.deepEqual(b.map((x) => [x.cmds.length, x.gets]), STEPS.map(() => [1, 1]), "one RPC on one stub per request");
  assert.ok(w.s.log.every((c) => c.type === "observe"), "the only command is 'observe'");
  assert.equal(w.s.touches.command, STEPS.length);
  // one request = one ctx: a second decision on the same ctx sends nothing more
  const ctx = ctxOf(), before = w.s.touches.command;
  await step(w, "tools/list (on)", STEPS[0][1], ctx);
  await step(w, "tools/call allowed", STEPS[1][1], ctx);
  await Promise.allSettled(w.jobs);
  assert.equal(w.s.touches.command - before, 1, "at most one RPC per request (ctx)");
  assert.deepEqual(unhandled, []);
});

test("3f-2 hook sites: index.js calls the tap only at the six already-made decisions, never awaited, never inside a lock or __afterLock, and no other module has a hook", () => {
  const dir = new URL("../src/", import.meta.url);
  const codeOnly = (t) => t.split("\n").map((l) => l.replace(/\s*\/\/.*$/, ""));
  const lines = codeOnly(fs.readFileSync(new URL("index.js", dir), "utf8"));
  const hooks = lines.filter((l) => /\btapDecision\(/.test(l));
  const sites = hooks.filter((l) => !/^function tapDecision\(/.test(l));
  assert.equal(hooks.length - sites.length, 1, "one definition");
  assert.deepEqual(sites.map((l) => /tapDecision\(ctx, env, \w+, "(list|call|files|wake)"/.exec(l)[1]).sort(), ["call", "call", "call", "files", "list", "wake"]);
  for (const l of sites) {
    assert.doesNotMatch(l, /\bawait\b|\byield\b/, "never awaited: " + l.trim());
    assert.doesNotMatch(l, /=\s*tapDecision\(|return tapDecision\(|\?\s*tapDecision\(/, "its (absent) result is never used: " + l.trim());
    assert.doesNotMatch(l, /withStateLock|withNamedLock|__afterLock|acquireBranch|WAKE_LOCK/, "never inside a lock: " + l.trim());
  }
  const all = lines.join("\n");
  assert.equal((all.match(/\btapObserve\(/g) || []).length, 1, "one call into the tap module");
  assert.match(all, /function tapDecision\(ctx, env, conn, kind, tool, allow, reason, at\) \{\n\s*try \{ if \(conn && mirrorOn\(env\)\) tapObserve\(ctx, env, \{ id: conn\.id, generation: null, kind, tool, allow, reason, at \}\); \} catch \{/, "off = one flag check; a throw never reaches classic; generation is null (bridge answer 1)");
  assert.doesNotMatch(all, /tapConfig|observeShadow/);
  // no hook anywhere else (sign-in, code exchange, refresh, bearer verification, admin, tasks, files, prompts ...)
  for (const f of fs.readdirSync(dir).filter((x) => /\.m?js$/.test(x) && x !== "index.js" && x !== "timed-tap.js")) {
    assert.doesNotMatch(codeOnly(fs.readFileSync(new URL(f, dir), "utf8")).join("\n"), /tapDecision|tapObserve|timed-tap/, f);
  }
});
