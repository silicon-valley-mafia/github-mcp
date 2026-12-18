// Timed access step 3f-6 (review #453 finding 5, part A): ONE scenario, run against two source trees.
//   - fixtures/gen-timed-main-parity.mjs runs it against a checkout of PINNED MAIN and writes fixtures/timed-main-parity.json
//   - timed-main-parity.test.mjs runs it against ../src (head) with the tap OFF and compares byte for byte.
// Not a test file (no *.test.mjs name). Imports nothing from ../src itself: the tree is passed in (load(srcUrl)).
// Fixed clock (Date.now / new Date() frozen, set per step), fixed entropy (crypto.randomUUID, crypto.getRandomValues,
// Math.random), in-memory KV with an operation log, every outside call recorded and answered locally.
import { createHash } from "node:crypto";

export const T0 = Date.UTC(2026, 11, 18, 0, 0, 0); // the scenario clock
export const EXPIRY = T0 + 60000; // the expiring connection ends exactly here
const KEY_RO = "client-key-aaaaaaaaaaaaaaaa", KEY_OFF = "client-key-cccccccccccccccc", KEY_EXP = "client-key-dddddddddddddddd", KEY_RATE = "client-key-eeeeeeeeeeeeeeee";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb", PW = "owner-master-password-1";
const HOST = "https://github-mcp.example.workers.dev", TUNNEL = "https://quiet-marble-otter.trycloudflare.com", V = "2026-07-28";
const READ_TOOL = { name: "get_file_contents", inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, path: { type: "string" } } } };
const WRITE_TOOL = { name: "create_or_update_file", inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, path: { type: "string" }, content: { type: "string" }, message: { type: "string" }, branch: { type: "string" } } } };
const READ_ARGS = { owner: "o", repo: "r", path: "a.txt" };
const WRITE_ARGS = { owner: "o", repo: "r", path: "a.txt", content: "x", message: "m", branch: "main" };
const sha = (v) => createHash("sha256").update(typeof v === "string" ? v : Buffer.from(v)).digest("hex");

// the modules of one source tree (srcUrl ends with "/"); modules a tree does not have are null
export async function load(srcUrl) {
  const get = async (f) => { try { return await import(new URL(f, srcUrl).href); } catch (e) { if (e && e.code === "ERR_MODULE_NOT_FOUND") return null; throw e; } };
  const index = await import(new URL("index.js", srcUrl).href);
  return { index, oauth: await get("oauth.js"), profiles: await get("profiles.js"), listing: await get("listing.js"), completions: await get("completions.js"), tap: await get("timed-tap.js") };
}

// the tap-OFF configurations (the env additions; s = the binding spy). "none" = no timed variable at all (what main knows).
export const OFF_MODES = {
  none: () => ({}),
  "mirror off": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "off", TIMED_SHADOW_SAMPLE: "1" }),
  "mirror 1": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "1", TIMED_SHADOW_SAMPLE: "1" }),
  "mirror unset": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_SAMPLE: "1" }),
  "sample 0": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "0" }),
  "sample unset": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on" }),
  "sample invalid": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "50%" }),
  "binding missing": () => ({ TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "1" }),
  "outside the cohort": (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "1", TIMED_SHADOW_COHORT: "ffffffffffffffff" }),
};

function mcp(id, method, params, key) {
  const meta = { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" } };
  const nm = params.name;
  return new Request(`${HOST}/mcp`, { method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, "mcp-protocol-version": V, "mcp-method": method, ...(nm ? { "mcp-name": nm } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } }) });
}
const bearer = (k) => ({ authorization: `Bearer ${k}` });
const wake = (k) => new Request(`${HOST}/wake`, { method: "POST", headers: bearer(k) });
const files = (k) => new Request(`${HOST}/mcp/files/d/abc`, { headers: bearer(k) });
// [name, clock (ms), request]
export const stepsOf = (githubTools) => [
  ["tools/list (on)", T0, () => mcp(1, "tools/list", {}, KEY_RO)],
  ["tools/call allowed", T0, () => mcp(2, "tools/call", { name: "get_file_contents", arguments: READ_ARGS }, KEY_RO)],
  ["tools/call denied (level)", T0, () => mcp(3, "tools/call", { name: "create_or_update_file", arguments: WRITE_ARGS }, KEY_RO)],
  ["tools/call denied (off)", T0, () => mcp(4, "tools/call", { name: "get_file_contents", arguments: READ_ARGS }, KEY_OFF)],
  ["tools/list (off)", T0, () => mcp(5, "tools/list", {}, KEY_OFF)],
  ["github_tools", T0, () => mcp(6, "tools/call", { name: githubTools, arguments: { query: "file" } }, KEY_RO)],
  ["/wake (off)", T0, () => wake(KEY_OFF)],
  ["/wake (on)", T0, () => wake(KEY_RO)],
  ["files link (off)", T0, () => files(KEY_OFF)],
  ["files link (on)", T0, () => files(KEY_RO)],
  ["rate: first call (allowed)", T0, () => mcp(7, "tools/call", { name: "get_file_contents", arguments: READ_ARGS }, KEY_RATE)],
  ["rate: second call (refused)", T0 + 1000, () => mcp(8, "tools/call", { name: "get_file_contents", arguments: READ_ARGS }, KEY_RATE)],
  ["/wake 1 ms before the expiry", EXPIRY - 1, () => wake(KEY_EXP)],
  ["files link 1 ms before the expiry", EXPIRY - 1, () => files(KEY_EXP)],
  ["tools/call 1 ms before the expiry", EXPIRY - 1, () => mcp(9, "tools/call", { name: "get_file_contents", arguments: READ_ARGS }, KEY_EXP)],
  ["/wake AT the expiry instant", EXPIRY, () => wake(KEY_EXP)],
  ["files link AT the expiry instant", EXPIRY, () => files(KEY_EXP)],
  ["tools/call AT the expiry instant", EXPIRY, () => mcp(10, "tools/call", { name: "get_file_contents", arguments: READ_ARGS }, KEY_EXP)],
  ["tools/list AT the expiry instant", EXPIRY, () => mcp(11, "tools/list", {}, KEY_EXP)],
  ["/wake 1 ms after the expiry", EXPIRY + 1, () => wake(KEY_EXP)],
];

// 3f-7 (finding 5 part B, item 3): the STEPPED clock - every Date.now() / new Date() read advances the clock by 1 ms.
// /wake and the files link of the expiring connection are asked with the first read at EXPIRY - k (k = 0..STEPPED_K),
// so the expiry instant falls on the 1st, 2nd, ... read of the request: a decision that reads the clock twice would
// answer differently from main for some k.
export const STEPPED_K = 9;
export const steppedStepsOf = () => Array.from({ length: STEPPED_K + 1 }, (_, k) => [
  [`stepped /wake, first read ${k} ms before the expiry`, EXPIRY - k, () => wake(KEY_EXP)],
  [`stepped files link, first read ${k} ms before the expiry`, EXPIRY - k, () => files(KEY_EXP)]]).flat();
// the tap fully ON (never part of the fixture: main has no tap)
export const ON_MODE = (s) => ({ TIMED_SHADOW: s.ns, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "1" });

// Runs the whole scenario once on one tree with one env addition. -> { steps: [...], binding: {idFromName, get, command} }
// mode = a key of OFF_MODES or an env function (ON_MODE); opts.stepped = the stepped-clock scenario instead.
export async function run(mods, mode = "none", opts = {}) {
  const stepped = opts.stepped === true;
  const RealDate = globalThis.Date, realFetch = globalThis.fetch, realRandom = Math.random, realUUID = crypto.randomUUID, realGRV = crypto.getRandomValues;
  let clock = T0, n = 0;
  const read = () => { const t = clock; if (stepped) clock += 1; return t; };
  class FixedDate extends RealDate { constructor(...a) { if (a.length) super(...a); else super(read()); } static now() { return read(); } }
  const net = [];
  try {
    globalThis.Date = FixedDate;
    Math.random = () => 0;
    crypto.randomUUID = () => { n += 1; return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`; };
    crypto.getRandomValues = (a) => { const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i < b.length; i++) { n += 1; b[i] = n & 255; } return a; };
    globalThis.fetch = async (url, init = {}) => {
      const isReq = typeof url === "object" && url !== null && typeof url.url === "string";
      const u = isReq ? url.url : String(url);
      const method = init.method || (isReq ? url.method : "GET");
      let headers = {};
      try { headers = Object.fromEntries(new Headers(init.headers || (isReq ? url.headers : {}))); } catch { headers = {}; }
      let body = null;
      try { body = init.body != null ? (typeof init.body === "string" ? init.body : await new Response(init.body).text()) : (isReq && url.body ? await url.clone().text() : null); } catch { body = "<unreadable>"; }
      net.push({ url: u, method, headers: Object.entries(headers).sort(), body });
      if (u.startsWith(TUNNEL)) {
        let msg = null;
        try { msg = JSON.parse(body); } catch { msg = null; }
        if (msg && msg.method === "tools/call") return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ ran: (msg.params || {}).name }) }] } }), { status: 200, headers: { "content-type": "application/json" } });
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(null, { status: 204 });
    };
    // module memory of the tree (whatever of it exists there)
    const { index, oauth, profiles, listing, completions, tap } = mods;
    for (const [m, f] of [[index, "_resetMemory"], [index, "_resetSettings"], [index, "_resetHealthMemo"], [oauth, "_resetOAuth"], [profiles, "_resetRate"], [profiles, "_resetProfilesMemo"], [completions, "_resetCompletions"], [tap, "_resetTapBudget"]]) if (m && typeof m[f] === "function") m[f]();
    const id = Object.fromEntries(await Promise.all([["ro", KEY_RO], ["off", KEY_OFF], ["exp", KEY_EXP], ["rate", KEY_RATE]].map(async ([k, key]) => [k, await profiles.keyId(key)])));
    // KV with a log of every operation (a put is logged with the hash of what was written and its options)
    const m = new Map(), ops = [];
    const STATE = {
      async get(k, t) { ops.push("get " + k); const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
      async put(k, v, o) { ops.push(`put ${k} ${sha(String(v))}${o ? " " + JSON.stringify(o) : ""}`); m.set(k, v); },
      async delete(k) { ops.push("delete " + k); m.delete(k); },
      async list({ prefix = "" } = {}) { ops.push("list " + prefix); return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; } };
    m.set("tools", JSON.stringify({ hash: "h", at: 1, tools: [READ_TOOL, WRITE_TOOL] }));
    m.set("runner", JSON.stringify({ url: TUNNEL, at: T0, run_id: "1", caps: ["unwrap", "tasks", "files"] }));
    m.set("profiles", JSON.stringify({ version: 1, seeded: "2026-12-01T00:00:00.000Z", connections: {
      [id.ro]: { tier: "read-only", label: "reader" }, [id.off]: { tier: "read-only", label: "switched off", enabled: false },
      [id.exp]: { tier: "read-only", label: "expiring", expires_at: new RealDate(EXPIRY).toISOString() }, [id.rate]: { tier: "read-only", label: "one a minute", calls_per_minute: 1 } } }));
    // the TIMED_SHADOW binding: a spy that must never be touched while the tap is off
    const binding = { idFromName: 0, get: 0, command: 0 };
    const stub = { command() { binding.command += 1; return Promise.resolve({ ok: true, shadow_only: true }); } };
    const s = { ns: { idFromName(x) { binding.idFromName += 1; return "id:" + x; }, get() { binding.get += 1; return stub; } } };
    const env = { MCP_KEY: [KEY_RO, KEY_OFF, KEY_EXP, KEY_RATE].join(","), RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE, OAUTH: "on", ADMIN_MASTER_PASSWORD: PW, TOOL_LISTING: "full",
      AUDIT: "off", PROFILE_SNAPSHOTS: "off", WAKE_WAIT_MS: "0", ...(typeof mode === "function" ? mode : OFF_MODES[mode])(s) };
    const steps = [];
    for (const [name, at, makeReq] of (stepped ? steppedStepsOf() : stepsOf(listing.GITHUB_TOOLS_TOOL.name))) {
      clock = at;
      const jobs = [], ctx = { waitUntil(p) { jobs.push(Promise.resolve(p).catch(() => {})); } };
      const k0 = ops.length, n0 = net.length;
      const r = await index.default.fetch(makeReq(), env, ctx);
      const bytes = Buffer.from(await r.arrayBuffer());
      const waits = jobs.length; // counted when the reply is complete
      await Promise.allSettled(jobs);
      const reads = clock - at; // stepped clock: how often the request read the clock
      steps.push({ name, at: new RealDate(at).toISOString(), ...(stepped ? { clock_reads: reads } : {}), status: r.status, headers: [...r.headers].sort(), body_base64: bytes.toString("base64"), body_sha256: sha(bytes), waits, waits_after: jobs.length - waits, kv: ops.slice(k0), net: net.slice(n0) });
    }
    return { steps, binding };
  } finally {
    globalThis.Date = RealDate; globalThis.fetch = realFetch; Math.random = realRandom; crypto.randomUUID = realUUID; crypto.getRandomValues = realGRV;
  }
}
