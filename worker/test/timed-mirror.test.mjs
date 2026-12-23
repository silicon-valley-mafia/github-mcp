// Timed access step 3d (piece 1): the lifecycle mirror hook - OFF adds zero binding calls; ON never blocks or throws.
// 3b-3: mirrorScope returns a per-request env that owns the queue; the shared env is never written.
import test from "node:test";
import assert from "node:assert/strict";
import { noteLifecycle, flushMirror, mirrorScope, mirrorOn, validObservation, mirrorRequestId, MIRROR_MAX } from "../src/timed-mirror.js";

const ID = "aaaaaaaaaaaaaaaa";
function binding({ hang = false, throwGet = false, reject = false } = {}) {
  const calls = { idFromName: 0, get: 0, command: [] };
  let release;
  const barrier = new Promise((r) => { release = r; });
  const ns = {
    idFromName: (n) => { calls.idFromName += 1; return "id:" + n; },
    get: () => { calls.get += 1; if (throwGet) throw new Error("get failed"); return { command: (c) => { calls.command.push(c); return hang ? barrier.then(() => ({ ok: true })) : reject ? Promise.reject(new Error("quota")) : Promise.resolve({ ok: true }); } }; },
  };
  return { ns, calls, release: () => release() };
}
const ctxOf = () => { const jobs = []; return { jobs, waitUntil: (p) => jobs.push(p) }; };
const AT = new Date(Date.now() - 1000).toISOString();
const on = (b) => mirrorScope({ TIMED_SHADOW: b.ns, TIMED_SHADOW_MIRROR: "on" });

test("OFF (flag missing / not 'on' / no binding): noteLifecycle + flushMirror make ZERO binding calls and schedule nothing", () => {
  for (const env of [{ TIMED_SHADOW: binding().ns }, { TIMED_SHADOW: binding().ns, TIMED_SHADOW_MIRROR: "1" }, { TIMED_SHADOW_MIRROR: "on" }]) {
    const ctx = ctxOf();
    assert.equal(mirrorScope(env), env, "off: classic gets its env unchanged");
    noteLifecycle(env, { kind: "stop", stop_at: AT });
    flushMirror(env, ctx);
    assert.equal(ctx.jobs.length, 0);
    assert.equal(mirrorOn(env), false);
  }
  const b = binding(); const env = { TIMED_SHADOW: b.ns };
  const sc = mirrorScope(env); noteLifecycle(sc, { kind: "delete", id: ID }); flushMirror(sc, ctxOf());
  assert.deepEqual([b.calls.idFromName, b.calls.get, b.calls.command.length], [0, 0, 0]);
});

test("3b-3: mirrorScope never writes the shared env; two scopes of one env keep separate queues", async () => {
  const b = binding();
  const env = { TIMED_SHADOW: b.ns, TIMED_SHADOW_MIRROR: "on" };
  const A = mirrorScope(env), B = mirrorScope(env);
  assert.notEqual(A, env); assert.notEqual(A, B);
  assert.deepEqual(Object.getOwnPropertySymbols(env), [], "nothing stored on the shared env");
  assert.equal(Object.getPrototypeOf(A), env, "bindings / secrets / settings are inherited");
  noteLifecycle(Object.create(A), { kind: "reset", id: ID, live: false }); // A noted, then B starts (old code: B replaced A's queue)
  noteLifecycle(B, { kind: "delete", id: "bbbbbbbbbbbbbbbb" });
  noteLifecycle(env, { kind: "delete", id: "cccccccccccccccc" }); // an unscoped env: not observed (a gap), never a shared queue
  const ca = ctxOf(), cb = ctxOf();
  flushMirror(B, cb); flushMirror(A, ca); flushMirror(env, ctxOf());
  await Promise.all([...ca.jobs, ...cb.jobs]);
  assert.deepEqual(b.calls.command.map((c) => c.observation.id).sort(), [ID, "bbbbbbbbbbbbbbbb"]);
});

test("ON: flushMirror returns at once while the shadow RPC hangs (barrier); the work is only handed to waitUntil", async () => {
  const b = binding({ hang: true });
  const env = on(b);
  const inner = Object.create(env); // admin.js runs on Object.create(env) (state lock): same queue
  noteLifecycle(inner, { kind: "stop", stop_at: AT });
  noteLifecycle(inner, { kind: "reset", id: ID, live: false });
  const ctx = ctxOf();
  let returned = false;
  flushMirror(env, ctx); returned = true; // synchronous: nothing awaited
  assert.equal(returned, true);
  assert.equal(ctx.jobs.length, 1);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(b.calls.command.length, 1, "first observation in flight, the rest wait inside the background job only");
  b.release();
  await ctx.jobs[0];
  assert.equal(b.calls.command.length, 2);
  assert.equal(b.calls.command[0].type, "mirror"); assert.equal(b.calls.command[0].request_id, mirrorRequestId(b.calls.command[0].observation));
  // flushed: a second flush sends nothing
  const ctx2 = ctxOf(); flushMirror(env, ctx2); assert.equal(ctx2.jobs.length, 0);
});

test("ON: throws, rejections, a refused waitUntil and a missing scope never reach classic", async () => {
  for (const opt of [{ throwGet: true }, { reject: true }]) {
    const b = binding(opt);
    const env = on(b); noteLifecycle(env, { kind: "delete", id: ID });
    const ctx = ctxOf();
    assert.doesNotThrow(() => flushMirror(env, ctx));
    await assert.doesNotReject(ctx.jobs[0]);
  }
  const b = binding();
  const env = on(b); noteLifecycle(env, { kind: "delete", id: ID });
  assert.doesNotThrow(() => flushMirror(env, { waitUntil: () => { throw new Error("no"); } }));
  assert.doesNotThrow(() => flushMirror(env, undefined));
  const noScope = { TIMED_SHADOW: b.ns, TIMED_SHADOW_MIRROR: "on" };
  assert.doesNotThrow(() => noteLifecycle(noScope, { kind: "delete", id: ID }));
  assert.ok(b.calls.command.length <= 1, "at most the job handed to the refusing waitUntil started; no ctx = nothing");
});

test("observations: only server-derived shapes, bounded per request; content-derived request ids (retries replay)", () => {
  const b = binding();
  const env = on(b);
  for (let i = 0; i < MIRROR_MAX + 10; i++) noteLifecycle(env, { kind: "delete", id: ID });
  noteLifecycle(env, { kind: "delete", id: "ABC" }); noteLifecycle(env, { kind: "reset", id: ID, live: "yes" });
  noteLifecycle(env, { kind: "stop", stop_at: AT, label: "x" }); noteLifecycle(env, { kind: "grant", id: ID });
  const ctx = ctxOf(); flushMirror(env, ctx);
  assert.equal(ctx.jobs.length, 1);
  const now = Date.now(), at = new Date(now).toISOString();
  assert.equal(validObservation({ kind: "stop", stop_at: at, observed_at: at }, now), true);
  assert.equal(validObservation({ kind: "stop", stop_at: new Date(now + 5000).toISOString(), observed_at: at }, now), false, "stop after its observation");
  assert.equal(validObservation({ kind: "reset", id: ID, live: true, observed_at: at, profile: {} }, now), false);
  const s1 = mirrorRequestId({ kind: "stop", stop_at: AT, observed_at: at }), s2 = mirrorRequestId({ kind: "stop", stop_at: AT, observed_at: new Date(now + 1).toISOString() });
  assert.notEqual(s1, s2, "different observation stamps distinguish deliveries of the same Stop");
  assert.equal(s1,mirrorRequestId({kind:"stop",stop_at:AT,observed_at:at}));
  assert.notEqual(mirrorRequestId({ kind: "resume", stop_at: AT, observed_at: at }), s1);
});
