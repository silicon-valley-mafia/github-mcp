// Timed access step 3f-1: the sampled observation tap (plan sections 1 and 3). Since 3f-2 index.js (and
// nothing else) calls observe() at its already-made decisions; off by default. Shadow only: classic alone decides; nothing here can change a reply.
//
//   tapConfig(env)            { on: false } unless ALL hold: the lifecycle mirror is on (TIMED_SHADOW_MIRROR exactly
//                             "on" and the binding present - asked through the mirror module, the only file that names
//                             the binding), TIMED_SHADOW_SAMPLE is a plain decimal rate in (0, 1] (default: unset = 0 =
//                             off; capped at TAP_RATE_MAX = 0.01), and TIMED_SHADOW_COHORT is empty / unset (= every connection) or a comma list of
//                             connection ids. Any invalid value = off.
//   observe(ctx, env, obs)    returns undefined, always. obs = an ALREADY-MADE classic decision:
//                             { id, generation?, kind: "list" | "call" | "files" | "wake", tool?, allow, reason?, at }
//                             (at = the decision's own clock, ms). Off / outside the cohort / not sampled = no work at
//                             all: no capture, no binding call, no waitUntil. Sampled = a bounded copy (closed
//                             vocabularies; never a body, header, token, argument or path) handed to ctx.waitUntil.
//                             Never awaited; throws and rejections are swallowed; at most ONE shadow RPC per request
//                             (per ctx). It reads no stream, clones nothing, and touches no lock, OAuth, rate counter
//                             or runner. No ctx.waitUntil = nothing sent (best effort; a lost observation is nothing).
import { mirrorOn, observeShadow, OBSERVE_KINDS, OBSERVE_REASONS } from "./timed-mirror.js";

export const TAP_COHORT_MAX = 200; // connection ids in TIMED_SHADOW_COHORT
// 3f-3 Free-tier guard (gaOA01 review #6), enforced BEFORE any RPC, without storage, lock or extra call:
//   - the sample rate is capped at TAP_RATE_MAX (a higher valid TIMED_SHADOW_SAMPLE counts as TAP_RATE_MAX);
//   - each Worker isolate sends at most TAP_PER_MIN observations per rolling minute (in-memory; over it = not sent).
// Live sampling stays OFF by default (TIMED_SHADOW_SAMPLE unset); a canary needs the owner's opt-in (step 3g).
export const TAP_RATE_MAX = 0.01;
export const TAP_PER_MIN = 60;
// 3f-9 (gaOA01 re-review item 6): the window runs on the HAND-OVER time, read from a monotonic clock
// (performance.now, never Date.now: classic's clock reads stay exactly main's). Decision clocks can be old or out of
// order (delayed batches) and must not widen the window.
const sent = []; // hand-over times (monotonic ms) of this isolate, newest last, at most TAP_PER_MIN entries
const MONO = () => (typeof performance !== "undefined" && performance && typeof performance.now === "function" ? performance.now() : 0);
let tapClock = MONO;
export function _resetTapBudget() { sent.length = 0; }
export function _setTapClock(f) { tapClock = typeof f === "function" ? f : MONO; } // tests only
function budgetOk(now) {
  while (sent.length && now - sent[0] >= 60000) sent.shift();
  if (sent.length >= TAP_PER_MIN) return false;
  sent.push(now);
  return true;
}
const OFF = Object.freeze({ on: false });
const RATE = /^(?:0?\.\d{1,6}|0|1(?:\.0{1,6})?)$/; // a plain decimal; no sign, exponent, percent or spaces
const CONN = /^[a-f0-9]{16}$/;
const TOOL = /^[A-Za-z0-9_.:\/-]{1,64}$/;
const done = new WeakSet(); // ctx objects that already handed one observation over

// One bounded entry per isolate. Never retain the request env or binding.
let cached;
function parseTap(raw, c) {
    if (typeof raw !== "string" || !RATE.test(raw)) return OFF;
    const rate = Number(raw);
    if (!(rate > 0 && rate <= 1)) return OFF;
    const capped = Math.min(rate, TAP_RATE_MAX);
    if (c === undefined || c === null || c === "") return Object.freeze({ on: true, rate: capped, cohort: null });
    if (typeof c !== "string" || c.length > TAP_COHORT_MAX * 18) return OFF;
    const ids = c.split(",").map((x) => x.trim());
    if (ids.length > TAP_COHORT_MAX || !ids.every((x) => CONN.test(x))) return OFF;
    const set = new Set(ids);
    // Object.freeze alone does not prevent Set.add/delete.
    const cohort = Object.freeze({size:set.size, has:id=>set.has(id), [Symbol.iterator]:()=>set.values()});
    return Object.freeze({ on: true, rate: capped, cohort });
}
export function tapConfig(env) {
  try {
    if (!mirrorOn(env)) return OFF; // recheck the binding even on a hit
    const mirror = env.TIMED_SHADOW_MIRROR, raw = env.TIMED_SHADOW_SAMPLE, c = env.TIMED_SHADOW_COHORT;
    if (mirror !== "on" || typeof raw !== "string" || raw.length > 8 ||
        (c != null && (typeof c !== "string" || c.length > TAP_COHORT_MAX * 18))) return OFF;
    if (!cached || cached.mirror !== mirror || cached.raw !== raw || cached.c !== c)
      cached = {mirror, raw, c, value:parseTap(raw,c)};
    return cached.value;
  } catch { return OFF; }
}

// the bounded copy: null = not an observation (nothing is sent)
export function capture(obs) {
  try {
    if (!obs || typeof obs !== "object" || typeof obs.id !== "string" || !CONN.test(obs.id) || !OBSERVE_KINDS.includes(obs.kind) || typeof obs.allow !== "boolean") return null;
    if (typeof obs.at !== "number" || !Number.isFinite(obs.at) || Math.abs(obs.at) > 8.64e15 - 60000) return null;
    const reason = obs.allow ? "ok" : typeof obs.reason === "string" && obs.reason !== "ok" && OBSERVE_REASONS.includes(obs.reason) ? obs.reason : "other";
    return { id: obs.id, generation: Number.isSafeInteger(obs.generation) && obs.generation >= 1 ? obs.generation : null, kind: obs.kind,
      tool: typeof obs.tool === "string" && TOOL.test(obs.tool) ? obs.tool : null, decision: obs.allow ? "allow" : "deny", reason, at: new Date(obs.at).toISOString() };
  } catch { return null; }
}

export function observe(ctx, env, obs, random = Math.random) {
  try {
    const cfg = tapConfig(env);
    if (!cfg.on) return;
    if (cfg.cohort && !(obs && cfg.cohort.has(obs.id))) return;
    if (!(random() < cfg.rate)) return; // not sampled: zero work
    if (!ctx || typeof ctx.waitUntil !== "function" || done.has(ctx)) return;
    const o = capture(obs);
    if (!o) return;
    let mono;
    try { mono = Number(tapClock()); } catch { return; }
    if (!Number.isFinite(mono) || !budgetOk(mono)) return; // 3f-3 / 3f-9: per-isolate ceiling on the hand-over time, checked before dispatch
    done.add(ctx);
    // the RPC is issued from a later microtask, inside a promise whose every outcome is swallowed
    const p = Promise.resolve().then(() => observeShadow(env, o)).then(() => {}, () => {});
    ctx.waitUntil(p);
  } catch { /* never affects classic */ }
}
