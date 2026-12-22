// Timed access step 3f-1: the sampled observation tap (timed-tap.js) - DARK (no hook in index.js yet).
// Pinned here: the config table (off unless mirror on + binding + a rate in (0, 1]; invalid = off), the BARRIER (the
// shadow RPC is held unresolved: observe returns at once and the caller finishes before the barrier is released),
// nothing propagates (throws, rejections, missing binding, quota), unselected = 0 binding calls and 0 waitUntil calls,
// the bounded / redacted capture, the closed vocabularies, the module's purity, and the status route's new counts.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tapConfig, observe, capture, TAP_COHORT_MAX, TAP_RATE_MAX, TAP_PER_MIN, _resetTapBudget, _setTapClock } from "../src/timed-tap.js";
import { OBSERVE_KINDS, OBSERVE_REASONS, observeShadow } from "../src/timed-mirror.js";
import * as DO from "../src/timed-shadow-do.js";
import { timedStatus, _vocab } from "../src/timed-admin.js";

const ID = "aaaaaaaaaaaaaaaa", ID2 = "bbbbbbbbbbbbbbbb";
const CANARY = "zzcanaryvalue";
// the namespace: every property read is recorded (touched), so "zero binding calls" means not even a lookup
function binding({ hang = false, throwGet = false, throwId = false, reject = false, throwCommand = false } = {}) {
  const calls = { command: [] }, touched = [];
  let release;
  const barrier = new Promise((r) => { release = r; });
  const stub = { command: (c) => { calls.command.push(c); if (throwCommand) throw new Error("command threw " + CANARY); return hang ? barrier.then(() => ({ ok: true })) : reject ? Promise.reject(new Error("quota exceeded " + CANARY)) : Promise.resolve({ ok: true }); } };
  const ns = new Proxy({ idFromName: (n) => { if (throwId) throw new Error("idFromName threw"); return "id:" + n; }, get: () => { if (throwGet) throw new Error("get threw"); return stub; } },
    { get(t, k, r) { touched.push(String(k)); return Reflect.get(t, k, r); } });
  return { ns, calls, touched, release: () => release() };
}
const ctxOf = () => { const jobs = []; return { jobs, waitUntil: (p) => { jobs.push(p); } }; };
const envOf = (b, extra = {}) => ({ TIMED_SHADOW: b.ns, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "1", ...extra });
const OBS = (extra = {}) => ({ id: ID, generation: 1, kind: "call", tool: "list_files", allow: true, at: Date.now(), ...extra });
const tick = () => new Promise((r) => setImmediate(r));
const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push(e));
// 3f-3: the sample rate is capped at TAP_RATE_MAX (0.01) and each isolate sends at most TAP_PER_MIN per minute.
// These tests ask for "every request sampled": the default random source returns 0 (< any rate) and the
// per-isolate budget is reset before each test. The cap and the budget have their own test at the end.
Math.random = () => 0;
test.beforeEach(() => _resetTapBudget());

test("6f tap cache follows raw settings across request envs and never caches binding availability",()=>{
  const env=envOf(binding(),{TIMED_SHADOW_COHORT:ID,TIMED_SHADOW_SAMPLE:"0.001"});
  const first=tapConfig(env);
  assert.equal(tapConfig({...env}),first);
  assert.equal(first.cohort.has(ID),true);
  assert.equal(first.cohort.add,undefined);
  assert.equal(tapConfig({...env,TIMED_SHADOW:null}).on,false);
  assert.equal(tapConfig({...env,TIMED_SHADOW_MIRROR:"off"}).on,false);
  env.TIMED_SHADOW_SAMPLE="0.002";
  assert.equal(tapConfig(env).rate,0.002);
  env.TIMED_SHADOW_COHORT=ID2;
  assert.deepEqual([...tapConfig(env).cohort],[ID2]);
  env.TIMED_SHADOW_COHORT="invalid";
  assert.equal(tapConfig(env).on,false);
});

test("3f-1 config: off unless TIMED_SHADOW_MIRROR is exactly 'on' AND the binding is present AND TIMED_SHADOW_SAMPLE is a rate in (0, 1]; invalid = off", () => {
  const b = binding();
  const base = { TIMED_SHADOW: b.ns, TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "0.25" };
  const off = [
    ["no env", undefined], ["null env", null], ["empty env", {}],
    ["mirror missing", { ...base, TIMED_SHADOW_MIRROR: undefined }], ["mirror ON", { ...base, TIMED_SHADOW_MIRROR: "ON" }], ["mirror On", { ...base, TIMED_SHADOW_MIRROR: "On" }],
    ["mirror 1", { ...base, TIMED_SHADOW_MIRROR: "1" }], ["mirror true", { ...base, TIMED_SHADOW_MIRROR: "true" }], ["mirror bool", { ...base, TIMED_SHADOW_MIRROR: true }],
    ["mirror ' on'", { ...base, TIMED_SHADOW_MIRROR: " on" }], ["mirror off", { ...base, TIMED_SHADOW_MIRROR: "off" }],
    ["binding missing", { TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "0.25" }], ["binding not a namespace", { ...base, TIMED_SHADOW: {} }], ["binding null", { ...base, TIMED_SHADOW: null }],
    ["rate missing (default 0)", { ...base, TIMED_SHADOW_SAMPLE: undefined }], ["rate empty", { ...base, TIMED_SHADOW_SAMPLE: "" }], ["rate 0", { ...base, TIMED_SHADOW_SAMPLE: "0" }],
    ["rate 0.0", { ...base, TIMED_SHADOW_SAMPLE: "0.0" }], ["rate NaN", { ...base, TIMED_SHADOW_SAMPLE: "NaN" }], ["rate word", { ...base, TIMED_SHADOW_SAMPLE: "on" }],
    ["rate > 1", { ...base, TIMED_SHADOW_SAMPLE: "1.01" }], ["rate 2", { ...base, TIMED_SHADOW_SAMPLE: "2" }], ["rate 100", { ...base, TIMED_SHADOW_SAMPLE: "100" }],
    ["rate negative", { ...base, TIMED_SHADOW_SAMPLE: "-0.5" }], ["rate percent", { ...base, TIMED_SHADOW_SAMPLE: "50%" }], ["rate exponent", { ...base, TIMED_SHADOW_SAMPLE: "1e-1" }],
    ["rate Infinity", { ...base, TIMED_SHADOW_SAMPLE: "Infinity" }], ["rate spaces", { ...base, TIMED_SHADOW_SAMPLE: " 0.5" }], ["rate number type", { ...base, TIMED_SHADOW_SAMPLE: 0.5 }],
    ["rate too precise", { ...base, TIMED_SHADOW_SAMPLE: "0.1234567" }], ["rate hex", { ...base, TIMED_SHADOW_SAMPLE: "0x1" }], ["rate comma", { ...base, TIMED_SHADOW_SAMPLE: "0,5" }],
    ["cohort bad id", { ...base, TIMED_SHADOW_COHORT: "not-an-id" }], ["cohort one bad of two", { ...base, TIMED_SHADOW_COHORT: ID + ",XYZ" }], ["cohort upper case", { ...base, TIMED_SHADOW_COHORT: ID.toUpperCase() }],
    ["cohort trailing comma", { ...base, TIMED_SHADOW_COHORT: ID + "," }], ["cohort not a string", { ...base, TIMED_SHADOW_COHORT: [ID] }], ["cohort *", { ...base, TIMED_SHADOW_COHORT: "*" }],
    ["cohort too long", { ...base, TIMED_SHADOW_COHORT: Array.from({ length: TAP_COHORT_MAX + 1 }, (_, i) => i.toString(16).padStart(16, "0")).join(",") }],
  ];
  for (const [name, env] of off) assert.deepEqual(tapConfig(env), { on: false }, name);
  const on = [
    // 3f-3: any valid rate above TAP_RATE_MAX counts as TAP_RATE_MAX (0.01)
    [base, 0.01, null], [{ ...base, TIMED_SHADOW_SAMPLE: "1" }, 0.01, null], [{ ...base, TIMED_SHADOW_SAMPLE: "1.0" }, 0.01, null], [{ ...base, TIMED_SHADOW_SAMPLE: ".5" }, 0.01, null],
    [{ ...base, TIMED_SHADOW_SAMPLE: "0.01" }, 0.01, null], [{ ...base, TIMED_SHADOW_SAMPLE: "0.005" }, 0.005, null],
    [{ ...base, TIMED_SHADOW_SAMPLE: "0.000001" }, 0.000001, null], [{ ...base, TIMED_SHADOW_COHORT: "" }, 0.01, null],
    [{ ...base, TIMED_SHADOW_COHORT: ID }, 0.01, [ID]], [{ ...base, TIMED_SHADOW_COHORT: `${ID}, ${ID2}` }, 0.01, [ID, ID2]],
  ];
  for (const [env, rate, cohort] of on) {
    const c = tapConfig(env);
    assert.deepEqual([c.on, c.rate, c.cohort ? [...c.cohort] : null], [true, rate, cohort], JSON.stringify(env.TIMED_SHADOW_SAMPLE) + " " + JSON.stringify(env.TIMED_SHADOW_COHORT));
  }
  // a hostile env (getters that throw) is off, not an error
  const hostile = { get TIMED_SHADOW_MIRROR() { throw new Error("boom"); } };
  assert.deepEqual(tapConfig(hostile), { on: false });
  assert.deepEqual(b.calls.command, [], "reading the config never calls the object");
});

test("3f-1 BARRIER: the shadow RPC is held unresolved - observe returns undefined at once, the caller's promise resolves BEFORE the barrier is released, exactly 1 RPC", async () => {
  const b = binding({ hang: true }), ctx = ctxOf(), env = envOf(b);
  const order = [];
  const caller = (async () => { // a request handler: classic decided, the tap is told, the reply is returned
    const r = observe(ctx, env, OBS({ allow: false, reason: "tier_too_low" }));
    assert.equal(r, undefined, "void");
    assert.equal(b.calls.command.length, 0, "the RPC is not even issued inside the caller's synchronous path");
    return "classic reply";
  })();
  caller.then(() => order.push("caller"));
  assert.equal(await caller, "classic reply");
  assert.equal(ctx.jobs.length, 1, "the work was only handed to waitUntil");
  let jobDone = false;
  ctx.jobs[0].then(() => { jobDone = true; order.push("job"); });
  await tick(); await tick();
  assert.equal(b.calls.command.length, 1, "at most one shadow RPC per sampled request");
  assert.equal(jobDone, false, "the shadow RPC is still held: nothing waited for it");
  assert.deepEqual(order, ["caller"]);
  b.release();
  await Promise.all(ctx.jobs);
  assert.deepEqual(order, ["caller", "job"], "the caller finished before the barrier was released");
  const c = b.calls.command[0];
  assert.deepEqual(Object.keys(c), ["type", "observation"]);
  assert.equal(c.type, "observe");
  assert.equal(DO.observeShape(c.observation), true, "exactly the shape the object accepts");
  assert.deepEqual({ ...c.observation, at: null }, { id: ID, generation: 1, kind: "call", tool: "list_files", decision: "deny", reason: "tier_too_low", at: null });
  // a second observation of the SAME request (same ctx) is not sent: at most 1 RPC per request
  observe(ctx, env, OBS()); observe(ctx, env, OBS({ kind: "list" }));
  await tick();
  assert.deepEqual([ctx.jobs.length, b.calls.command.length], [1, 1]);
  // another request (another ctx) is its own observation
  const ctx2 = ctxOf();
  observe(ctx2, env, OBS({ kind: "list", tool: undefined }));
  await tick();
  assert.deepEqual([ctx2.jobs.length, b.calls.command.length], [1, 2]);
});

test("3f-1: throws, rejections, a missing binding, a quota error, a refused waitUntil and hostile input never propagate; observe is always void", async () => {
  const cases = [
    ["rejection (quota)", binding({ reject: true }), ctxOf()],
    ["command throws synchronously", binding({ throwCommand: true }), ctxOf()],
    ["namespace.get throws", binding({ throwGet: true }), ctxOf()],
    ["idFromName throws", binding({ throwId: true }), ctxOf()],
    ["waitUntil throws", binding(), { waitUntil() { throw new Error("waitUntil refused"); } }],
    ["no waitUntil", binding(), {}],
    ["no ctx", binding(), undefined],
    ["null ctx", binding(), null],
  ];
  for (const [name, b, ctx] of cases) {
    let r = "unset";
    assert.doesNotThrow(() => { r = observe(ctx, envOf(b), OBS()); }, name);
    assert.equal(r, undefined, name);
    await tick(); await tick();
    if (ctx && Array.isArray(ctx.jobs)) for (const j of ctx.jobs) assert.equal(await j, undefined, name + ": the handed promise resolves to nothing, never rejects");
  }
  // missing binding = off: nothing scheduled at all
  const ctx = ctxOf();
  assert.equal(observe(ctx, { TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "1" }, OBS()), undefined);
  assert.equal(ctx.jobs.length, 0);
  // hostile observations / random source
  const b = binding(), env = envOf(b);
  const bad = [undefined, null, "x", 7, {}, { id: ID }, OBS({ id: "nope" }), OBS({ kind: "sign-in" }), OBS({ allow: "yes" }), OBS({ at: NaN }), OBS({ at: "2026-12-18" }), OBS({ at: 9e15 }),
    { get id() { throw new Error("getter"); } }, new Proxy({}, { get() { throw new Error("proxy"); } })];
  for (const o of bad) { const c = ctxOf(); assert.equal(observe(c, env, o), undefined); assert.equal(c.jobs.length, 0, "not an observation: nothing scheduled"); }
  const c2 = ctxOf();
  assert.equal(observe(c2, env, OBS(), () => { throw new Error("random threw"); }), undefined);
  assert.equal(c2.jobs.length, 0);
  await tick();
  assert.equal(b.calls.command.length, 0);
  assert.deepEqual(unhandled, [], "no unhandled rejection anywhere");
});

test("3f-1 unselected requests: OFF, outside the cohort, or not sampled = 0 binding calls (not even a lookup beyond the on-check), 0 waitUntil calls, no capture", async () => {
  let reads = 0;
  const watched = () => new Proxy(OBS(), { get(t, k, r) { if (k !== "id") reads += 1; return Reflect.get(t, k, r); } });
  // OFF in every way: the random source is not even asked
  for (const extra of [{ TIMED_SHADOW_MIRROR: "off" }, { TIMED_SHADOW_MIRROR: "ON" }, { TIMED_SHADOW_SAMPLE: undefined }, { TIMED_SHADOW_SAMPLE: "0" }, { TIMED_SHADOW_SAMPLE: "7" }, { TIMED_SHADOW_COHORT: "junk" }]) {
    const b = binding(), ctx = ctxOf(); let asked = 0;
    for (let i = 0; i < 50; i++) observe(ctx, envOf(b, extra), watched(), () => { asked += 1; return 0; });
    await tick();
    assert.deepEqual([b.calls.command.length, ctx.jobs.length, asked, reads], [0, 0, 0, 0], JSON.stringify(extra));
    assert.deepEqual(b.touched.filter((k) => k !== "idFromName"), [], "only the mirror's on-check looked at the binding (typeof idFromName); no stub lookup");
  }
  {
    const env = { TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW_SAMPLE: "1" }, ctx = ctxOf(); // no binding
    for (let i = 0; i < 50; i++) observe(ctx, env, watched());
    assert.equal(ctx.jobs.length, 0);
  }
  // ON, but this connection is not in the cohort
  {
    const b = binding(), ctx = ctxOf(); let asked = 0;
    for (let i = 0; i < 50; i++) observe(ctx, envOf(b, { TIMED_SHADOW_COHORT: ID2 }), watched(), () => { asked += 1; return 0; });
    await tick();
    assert.deepEqual([b.calls.command.length, ctx.jobs.length, asked, reads], [0, 0, 0, 0]);
    assert.equal(b.touched.includes("get"), false);
  }
  // ON, in the cohort, the sampler says no (random >= rate)
  {
    const b = binding(); let n = 0;
    const ctxs = [];
    for (let i = 0; i < 50; i++) { const ctx = ctxOf(); ctxs.push(ctx); observe(ctx, envOf(b, { TIMED_SHADOW_SAMPLE: "0.1", TIMED_SHADOW_COHORT: ID }), watched(), () => { n += 1; return 0.1 + i / 100; }); }
    await tick();
    assert.deepEqual([b.calls.command.length, ctxs.reduce((a, c) => a + c.jobs.length, 0), n, reads], [0, 0, 50, 0]);
    assert.equal(b.touched.includes("get"), false);
  }
  // the sampler decides per request: 1 in 4 here -> exactly those are sent, one RPC each
  // (3f-3: rate "0.008" stays under the 0.01 cap; draws 0.007 = sampled, 0.009 = not)
  {
    const b = binding(); let i = 0;
    const ctxs = Array.from({ length: 40 }, () => ctxOf());
    for (const ctx of ctxs) observe(ctx, envOf(b, { TIMED_SHADOW_SAMPLE: "0.008" }), OBS(), () => (i++ % 4 === 0 ? 0.007 : 0.009));
    await tick();
    assert.deepEqual([b.calls.command.length, ctxs.filter((c) => c.jobs.length === 1).length, ctxs.filter((c) => c.jobs.length > 1).length], [10, 10, 0]);
  }
  // the default sampler: rate 1 always, a tiny rate (statistically) almost never
  {
    const b = binding(), ctx = ctxOf();
    observe(ctx, envOf(b), OBS());
    await tick();
    assert.equal(b.calls.command.length, 1);
  }
});

test("3f-1 capture: a bounded copy from closed vocabularies - no body, header, token, argument, path or URL can ride along", async () => {
  const b = binding(), ctx = ctxOf();
  const hostile = OBS({ allow: false, reason: CANARY, tool: "full_app", body: CANARY, headers: { authorization: CANARY }, token: CANARY, arguments: { path: "/secret/" + CANARY }, url: "https://x.trycloudflare.com/" + CANARY, label: CANARY, profile: { label: CANARY } });
  observe(ctx, envOf(b), hostile);
  await tick();
  const sent = JSON.stringify(b.calls.command);
  assert.doesNotMatch(sent, new RegExp(CANARY + "|trycloudflare|authorization|secret"));
  assert.deepEqual(Object.keys(b.calls.command[0].observation).sort(), ["at", "decision", "generation", "id", "kind", "reason", "tool"]);
  assert.equal(b.calls.command[0].observation.reason, "other", "an unknown reason code becomes the fixed fallback");
  // field by field
  const at = Date.parse("2026-12-18T01:00:00.000Z");
  assert.deepEqual(capture({ id: ID, kind: "wake", allow: false, reason: "connection_off", at }), { id: ID, generation: null, kind: "wake", tool: null, decision: "deny", reason: "connection_off", at: "2026-12-18T01:00:00.000Z" });
  assert.deepEqual(capture({ id: ID, kind: "list", allow: true, reason: "tier_too_low", at }).reason, "ok", "an allow is always ok");
  assert.equal(capture({ id: ID, kind: "call", allow: false, reason: "ok", at }).reason, "other", "a refusal is never ok");
  assert.equal(capture({ id: ID, kind: "call", allow: false, at }).reason, "other");
  for (const tool of ["has space", "a".repeat(65), "", 7, null, { toString: () => "x" }, "semi;colon", "quote\"", "new\nline", "<tag>"]) assert.equal(capture(OBS({ tool })).tool, null, String(tool));
  for (const tool of ["list_files", "github_api", "full_app", "resources/read", "a".repeat(64)]) assert.equal(capture(OBS({ tool })).tool, tool);
  for (const generation of [0, -1, 1.5, "1", null, undefined, 2 ** 60, NaN]) assert.equal(capture(OBS({ generation })).generation, null, String(generation));
  assert.equal(capture(OBS({ generation: 7 })).generation, 7);
  for (const k of OBSERVE_KINDS) for (const allow of [true, false]) for (const reason of [...OBSERVE_REASONS, "nonsense"]) {
    const c = capture(OBS({ kind: k, allow, reason }));
    assert.equal(DO.observeShape(c), true, `${k} ${allow} ${reason}`);
    assert.ok(OBSERVE_REASONS.includes(c.reason));
  }
  // the bound: whatever comes in, what goes out is small
  assert.ok(JSON.stringify(capture(OBS({ tool: "a".repeat(64), reason: "workflow_not_allowed", allow: false, generation: Number.MAX_SAFE_INTEGER, junk: "x".repeat(1e6) }))).length < 300);
});

test("3f-1 vocabularies are closed and in step: the mirror's, the object's and the admin route's lists are equal; every checkCall refusal code is known", () => {
  assert.deepEqual([...OBSERVE_KINDS], [...DO.OBSERVE_KINDS]);
  assert.deepEqual([...OBSERVE_REASONS], [...DO.OBSERVE_REASONS]);
  assert.deepEqual([..._vocab.OBS_COUNTS], [...DO.OBSERVE_COUNTERS]);
  assert.deepEqual([..._vocab.OBS_CLASSES], [...DO.OBSERVE_CLASSES]);
  assert.deepEqual([..._vocab.OBS_FIELDS], [...DO.OBSERVE_FIELDS]);
  for (const list of [OBSERVE_KINDS, OBSERVE_REASONS, DO.OBSERVE_COUNTERS, DO.OBSERVE_CLASSES, DO.OBSERVE_FIELDS]) {
    assert.ok(Object.isFrozen(list)); assert.equal(new Set(list).size, list.length);
    assert.ok(list.every((x) => /^[a-z_]{1,40}$/.test(x)) && !list.includes(CANARY));
  }
  const profiles = fs.readFileSync(new URL("../src/profiles.js", import.meta.url), "utf8");
  const codes = new Set([...profiles.matchAll(/\bno\("([a-z_]+)"/g)].map((m) => m[1]));
  assert.ok(codes.size >= 10 && codes.has("tier_too_low"), "the scan sees classic's refusal codes: " + codes.size);
  assert.deepEqual([...codes].filter((x) => !OBSERVE_REASONS.includes(x)), [], "a classic refusal code the tap would only report as 'other'");
});

test("3f-1 purity: timed-tap.js imports only the mirror module, names no binding, never awaits, reads no body / stream, touches no lock, OAuth, rate counter or runner; nothing imports it yet (dark)", () => {
  const dir = new URL("../src/", import.meta.url);
  const codeOnly = (t) => t.split("\n").map((l) => l.replace(/\s*\/\/.*$/, "")).join("\n");
  const t = codeOnly(fs.readFileSync(new URL("timed-tap.js", dir), "utf8"));
  assert.deepEqual([...t.matchAll(/^\s*import\b[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]), ["./timed-mirror.js"]);
  assert.doesNotMatch(t, /\bimport\(/, "no dynamic import");
  assert.doesNotMatch(t, /\bTIMED_SHADOW\b/, "the binding is named only by timed-mirror.js");
  assert.doesNotMatch(t, /\bawait\b|\basync\b/, "the tap never awaits");
  assert.doesNotMatch(t, /\.clone\(|\.text\(|\.json\(|\.arrayBuffer\(|\.formData\(|getReader|\.body\b|\bheaders\b|\bfetch\(/, "no body, stream or header is read");
  assert.doesNotMatch(t, /rateOk|\block\b|oauth|runner|\bSTATE\b|AUTH_GUARD|WAKE_LOCK|console\./i, "no lock, OAuth, rate counter, runner, KV or log");
  assert.equal((t.match(/waitUntil\(/g) || []).length, 1, "one hand-over");
  assert.equal((t.match(/observeShadow\(/g) || []).length, 1, "one RPC call site");
  // the mirror module still imports nothing; the helper is one RPC
  const m = codeOnly(fs.readFileSync(new URL("timed-mirror.js", dir), "utf8"));
  assert.doesNotMatch(m, /^\s*import\b|\bimport\(/m);
  assert.match(m, /export function observeShadow\(env, obs\) \{ return shadowStub\(env\)\.command\(\{ type: "observe", observation: obs \}\); \}/);
  const b = binding();
  const p = observeShadow({ TIMED_SHADOW: b.ns }, { x: 1 });
  assert.ok(p instanceof Promise);
  assert.deepEqual(b.calls.command, [{ type: "observe", observation: { x: 1 } }]);
  // 3f-2 (wired): index.js is the ONLY other source file that names the tap module, and it uses observe() alone;
  // no file but the mirror module and the tap names the RPC helper
  for (const f of fs.readdirSync(dir).filter((x) => /\.m?js$/.test(x) && x !== "timed-tap.js")) {
    const s = codeOnly(fs.readFileSync(new URL(f, dir), "utf8"));
    if (f !== "index.js") assert.doesNotMatch(s, /timed-tap/, f + ": only index.js imports the tap");
    assert.doesNotMatch(s, /tapConfig/, f);
    if (f !== "timed-mirror.js") assert.doesNotMatch(s, /observeShadow/, f);
  }
});

test("3f-1 status route: sampled / compared / matched / mismatched / uncomparable / dropped + redacted differences; closed vocabularies; absent = null", async () => {
  const kv = { async get() { return null; } };
  const mk = (observeValue, mode = "ok") => {
    const log = [];
    const stub = { async command(c) { log.push(c); if (mode === "throw") throw new Error(CANARY); return { ok: true, shadow_only: true, seeded: true, rows: 1, live_grants: 0, connections_with_grant: 0, bulk_rows: 50, gate: null, last_reconcile: null, ...(observeValue === undefined ? {} : { observe: observeValue }) }; } };
    return { env: { TIMED_SHADOW: { idFromName: () => "id", get: () => stub }, TIMED_SHADOW_MIRROR: "on", STATE: kv }, log };
  };
  const body = async (x) => { const r = await timedStatus(x.env); assert.equal(r.status, 200); const t = await r.text(); return { t, b: JSON.parse(t) }; };
  // counts and samples, as the object reports them
  const good = { sampled: 11, compared: 6, matched: 4, mismatched: 2, uncomparable: 3, damaged: 2, dropped: 1, baseline_drift: 1, grant_difference: 1, samples: [
    { at: "2026-12-18T01:00:00.000Z", kind: "call", class: "baseline_drift", field: "off_state", classic: "deny", reason: "connection_disabled", model: "no_grant" },
    { at: "2026-12-18T01:00:01.000Z", kind: "call", class: "grant_difference", field: "elevated", classic: "deny", reason: "tier_too_low", model: "active" }] };
  const a = await body(mk(good));
  assert.deepEqual(Object.keys(a.b), ["shadow_only", "mode", "shadow", "sync", "last_reconcile", "observations", "lists"]);
  assert.deepEqual(a.b.observations, { sampled: 11, compared: 6, matched: 4, mismatched: 2, uncomparable: 3, damaged: 2, dropped: 1, baseline_drift: 1, grant_difference: 1, differences: good.samples });
  // hostile values: every one becomes a fixed word or null; nothing else leaves
  const evil = { sampled: CANARY, compared: -1, matched: 1.5, mismatched: "2", uncomparable: null, dropped: 3, baseline_drift: CANARY, label: CANARY, id: ID, samples: [
    { at: CANARY, kind: CANARY, class: CANARY, field: CANARY, classic: CANARY, reason: CANARY, model: CANARY, id: ID, tool: CANARY, token: CANARY, url: "https://x.trycloudflare.com" },
    CANARY, null, 7, [CANARY]] };
  const e = await body(mk(evil));
  assert.doesNotMatch(e.t, new RegExp(CANARY + "|trycloudflare|" + ID));
  assert.deepEqual(e.b.observations, { sampled: null, compared: null, matched: null, mismatched: null, uncomparable: null, damaged: null, dropped: 3, baseline_drift: null, grant_difference: null,
    differences: [{ at: null, kind: "other", class: "other", field: "unknown_field", classic: "other", reason: "other", model: "other" }] });
  // more samples than the bound: only the newest 20 leave
  const many = await body(mk({ ...good, samples: Array.from({ length: 50 }, (_, i) => ({ ...good.samples[0], at: new Date(Date.UTC(2026, 11, 18, 1, 0, i)).toISOString() })) }));
  assert.equal(many.b.observations.differences.length, 20);
  assert.equal(many.b.observations.differences.at(-1).at, "2026-12-18T01:00:49.000Z");
  // an object that does not report them (older) / reports junk / cannot be reached
  for (const v of [undefined, null, "x", 7, [1]]) assert.equal((await body(mk(v))).b.observations, null, JSON.stringify(v));
  const down = await body(mk(good, "throw"));
  assert.equal(down.b.observations, null);
  assert.equal(down.b.shadow.available, false);
  // read-only: exactly one status command, as before
  const one = mk(good); await body(one);
  assert.deepEqual(one.log, [{ type: "status" }]);
});

test("3f-3 Free-tier guard: the rate is capped at 0.01 and an isolate sends at most TAP_PER_MIN observations per rolling minute, decided BEFORE any RPC", async () => {
  assert.equal(TAP_RATE_MAX, 0.01);
  assert.equal(TAP_PER_MIN, 60);
  const b = binding(), env = envOf(b, { TIMED_SHADOW_SAMPLE: "1" });
  // rate cap: with "1" asked, a random draw of 0.0101 is NOT sampled, 0.0099 is
  const c1 = ctxOf(); observe(c1, env, OBS(), () => 0.0101);
  const c2 = ctxOf(); observe(c2, env, OBS(), () => 0.0099);
  await tick(); await tick();
  assert.deepEqual([c1.jobs.length, c2.jobs.length, b.calls.command.length], [0, 1, 1]);
  // per-isolate budget: 60 more in the same minute would make 61 -> only 59 more are sent
  _resetTapBudget();
  let t = 1_000_000;
  _setTapClock(() => t); // 3f-9: the window runs on the hand-over clock
  const ctxs = Array.from({ length: TAP_PER_MIN + 5 }, () => ctxOf());
  for (const c of ctxs) observe(c, env, OBS(), () => 0);
  await tick(); await tick();
  assert.equal(ctxs.filter((c) => c.jobs.length).length, TAP_PER_MIN, "over the budget = not handed over");
  assert.equal(b.calls.command.length, 1 + TAP_PER_MIN, "no RPC beyond the budget");
  // a request over the budget may still be its own request later: the ctx was not marked as used
  t += 60_000;
  const late = ctxOf(); observe(late, env, OBS(), () => 0);
  await tick(); await tick();
  assert.equal(late.jobs.length, 1, "the rolling minute frees the budget");
  _setTapClock(null);
  // the budget uses no storage and no extra binding property beyond the RPC path
  assert.deepEqual(b.calls.command.every((c) => c.type === "observe"), true);
});

test("3f-9 budget on the hand-over clock: a fresh batch then a DELAYED batch (old, out-of-order decision clocks) in the same real minute sends at most TAP_PER_MIN", async () => {
  _resetTapBudget();
  let mono = 5_000;
  _setTapClock(() => mono);
  try {
    const b = binding(), env = envOf(b, { TIMED_SHADOW_SAMPLE: "1" });
    const now = Date.now();
    const fresh = Array.from({ length: TAP_PER_MIN }, () => ctxOf());
    for (const c of fresh) observe(c, env, OBS({ at: now }), () => 0);
    mono += 30_000; // half a real minute later, decisions made 2 minutes ago (and in reverse order) arrive
    const delayed = Array.from({ length: TAP_PER_MIN }, () => ctxOf());
    delayed.forEach((c, i) => observe(c, env, OBS({ at: now - 120_000 - i }), () => 0));
    await tick(); await tick();
    assert.equal(fresh.filter((c) => c.jobs.length).length, TAP_PER_MIN);
    assert.equal(delayed.filter((c) => c.jobs.length).length, 0, "old decision clocks do not free the window");
    assert.equal(b.calls.command.length, TAP_PER_MIN, "at most TAP_PER_MIN RPCs in one real minute");
    mono += 30_000; // a full real minute after the first batch: the window frees
    const next = ctxOf(); observe(next, env, OBS({ at: now - 999_999 }), () => 0);
    await tick(); await tick();
    assert.equal(next.jobs.length, 1);
    // a hand-over clock that throws or is not a number = not sent (never an error)
    _setTapClock(() => { throw new Error("clock"); });
    const c1 = ctxOf(); assert.equal(observe(c1, env, OBS(), () => 0), undefined);
    _setTapClock(() => NaN);
    const c2 = ctxOf(); observe(c2, env, OBS(), () => 0);
    await tick();
    assert.deepEqual([c1.jobs.length, c2.jobs.length], [0, 0]);
  } finally { _setTapClock(null); _resetTapBudget(); }
});
