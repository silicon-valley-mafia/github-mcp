// Timed access step 3d: mirror COMMITTED classic lifecycle changes (Stop / Resume, reset, delete) into the shadow
// object. Shadow only: classic decides everything; nothing here can change a classic answer.
//
//   noteLifecycle(env, obs)  called by classic code AFTER its profile write succeeded. Synchronous, returns nothing,
//                            never throws, never touches the binding: it only queues a bounded observation for this
//                            request. OFF (TIMED_SHADOW_MIRROR !== "on" or no TIMED_SHADOW binding) = nothing at all.
//   flushMirror(env, ctx)    called by index.js AFTER the classic response is built (outside the sign-in / state lock):
//                            hands the queued observations to ctx.waitUntil and returns at once. Never awaited, never
//                            joined; scheduling errors and rejections are swallowed. waitUntil is best effort (a lost
//                            observation is a GAP the shadow object fences and a later seed repairs), not a queue.
//
// Observation shapes (server-derived values only; no labels, bodies, tokens or profiles):
//   { kind: "stop",   stop_at }            classic data.paused.at of the Stop that was just written
//   { kind: "resume", stop_at }            data.paused.at of the Stop that was just lifted
//   { kind: "reset",  id, live }           admin reset of one connection (live = a live OAuth sign-in kept it listed)
//   { kind: "delete", id }                 the connection row was removed by classic
// Each carries observed_at = the Worker's clock right after the classic commit (orders it against delayed seeds).

export const MIRROR_MAX = 64; // observations per request (an emergency Stop is ONE observation, not one per row)
const QUEUE = Symbol.for("timed.mirror.queue");
const KINDS = new Set(["stop", "resume", "reset", "delete"]);
const ISO = (s) => typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s;
const CONN = /^[a-f0-9]{16}$/;

export function mirrorOn(env) {
  try { return !!env && env.TIMED_SHADOW_MIRROR === "on" && !!env.TIMED_SHADOW && typeof env.TIMED_SHADOW.idFromName === "function"; } catch { return false; }
}

// Called once per request by index.js before classic runs: gives this request its own (inherited) queue.
export function mirrorScope(env) {
  try { if (mirrorOn(env)) Object.defineProperty(env, QUEUE, { value: [], configurable: true }); } catch { /* never affects classic */ }
}

export function validObservation(o, now = Date.now()) {
  if (!o || typeof o !== "object" || !KINDS.has(o.kind) || !ISO(o.observed_at)) return false;
  const keys = Object.keys(o).sort().join(",");
  if (o.kind === "stop" || o.kind === "resume") return keys === "kind,observed_at,stop_at" && ISO(o.stop_at) && Date.parse(o.stop_at) <= Date.parse(o.observed_at) && Date.parse(o.observed_at) <= now + 60000;
  if (o.kind === "reset") return keys === "id,kind,live,observed_at" && CONN.test(o.id) && typeof o.live === "boolean";
  return keys === "id,kind,observed_at" && CONN.test(o.id);
}

export function noteLifecycle(env, obs) {
  try {
    if (!mirrorOn(env)) return;
    const q = env[QUEUE];
    if (!Array.isArray(q) || q.length >= MIRROR_MAX) return; // no scope (or full) = not observed: a gap, fenced later
    const o = { ...obs, observed_at: new Date().toISOString() };
    if (validObservation(o)) q.push(o);
  } catch { /* never affects classic */ }
}

// The request id of an observation is derived from its content, so a retried delivery is a replay, never a second
// effect (the object also orders by observed_at / stop_at, never by arrival).
export function mirrorRequestId(o) {
  const t = o.kind === "stop" || o.kind === "resume" ? o.stop_at : o.observed_at;
  return `mirror:${o.kind}:${o.id || "all"}:${Date.parse(t)}`;
}

export function flushMirror(env, ctx) {
  let q;
  try { q = mirrorOn(env) ? env[QUEUE] : null; } catch { q = null; }
  if (!Array.isArray(q) || q.length === 0) return;
  if (!ctx || typeof ctx.waitUntil !== "function") return; // nowhere to hand it: not observed (a gap), never awaited
  const items = q.splice(0, q.length);
  try {
    const p = (async () => {
      const ns = env.TIMED_SHADOW;
      const stub = ns.get(ns.idFromName("timed-shadow"));
      for (const o of items) {
        try { await stub.command({ type: "mirror", request_id: mirrorRequestId(o), observation: o }); } catch { /* best effort */ }
      }
    })().catch(() => {});
    ctx.waitUntil(p);
  } catch { /* no ctx / waitUntil refused: dropped (a gap) */ }
}
