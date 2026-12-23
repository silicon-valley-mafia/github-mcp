// Timed access step 3e-1 (plan section 4): shadow-only admin diagnostics. Reached ONLY from admin.js, after its own
// session checks, and ONLY while the mirror is on (TIMED_SHADOW_MIRROR=on + binding); off = these routes do not exist.
//   GET  /admin/api/timed-shadow/status   mode, sync / lag, counts, gate state, the last reconcile (counts + codes)
//   POST /admin/api/timed-shadow/preview  { id }: classic vs model for ONE connection, nothing written anywhere
// Rules kept here:
//   - every answer says shadow_only: true; nothing here is read back by classic, sign-in or MCP routes
//   - REDACTED by construction: every value that leaves is built field by field from numbers, booleans, instants and
//     short reason codes ([a-z_]). No label, no token, no header, no body text, no error message, no tunnel URL.
//     The only identifiers are connection ids and the shadow grant id (itself: connection id + two counters).
//   - the shadow object is asked outside every lock (admin.js calls this with no lock held); an unavailable shadow is
//     a diagnostic of THIS route (status: 200 with available:false; preview: 503), never an error anywhere else
//   - classic is only READ (the permissions document); no classic write, no KV write, no shadow write
import { mirrorOn, shadowStub, RECON_DELETES_KEY, RECON_OAUTH_KEY, RECON_PENDING_KEY, OBSERVE_KINDS, OBSERVE_REASONS } from "./timed-mirror.js";
import { loadProfiles, profileFor, TIERS } from "./profiles.js";
import { reconcileOutcome } from "./timed-reconcile.js";
import { translateRow, COPIED_FIELDS } from "./timed-classic.js"; // 3e-2: the ONE Worker-side importer besides the shadow object (pinned)
import { parseRunnerSetting, TIMED_MIRROR_SETTINGS } from "./runner-settings.js";

export const TIMED_STATUS_PATH = "/admin/api/timed-shadow/status";
export const TIMED_PREVIEW_PATH = "/admin/api/timed-shadow/preview";
export const TIMED_LAG_LATE_S = 900; // the reconcile runs every 5 minutes: 3 missed runs = late

const CONN = /^[a-f0-9]{16}$/;
const CODE = /^[a-z_]{1,40}$/;
const GRANT = /^tg_[a-f0-9]{16}_\d{1,15}_\d{1,15}$/;
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
// Review of 3e, item 3: CLOSED vocabularies. A value leaves only when it is one of these known words; anything else
// (however harmless it looks) becomes the fixed fallback "other" / "unknown_field". A character pattern is not enough.
// TIMED_CODES = every reason / outcome code of the model (timed-access.js), the object (timed-shadow-do.js), the
// classic translation and these routes; a test keeps it in step with those sources.
export const TIMED_CODES = Object.freeze([
  "active", "active_grant", "active_index", "already_allowed", "already_disabled", "already_enabled", "already_stopped", "app_off", "bad_actor", "bad_answer", "bad_base", "bad_clock", "bad_count",
  "bad_date", "bad_duration", "bad_gate", "bad_gate_ids", "bad_grant_id", "bad_id", "bad_json", "bad_limit", "bad_observation", "bad_patch", "bad_receipt", "bad_record", "bad_release", "bad_repo",
  "bad_repos", "bad_request", "bad_reset", "bad_revision", "bad_risk", "bad_seed_receipt", "bad_sync", "bad_type", "classic_unreadable", "connection_expired", "corrupt_state", "credentials",
  "current_tier_required", "default_tier", "disabled", "duplicate_field", "duplicate_repo", "empty_patch", "enable_row", "ended", "feature_disabled", "feature_integrity", "feature_off",
  "fence_incomplete", "global_switch", "grant_index", "invalid_field", "mirror_integrity", "no_deadline", "no_gate", "no_grant", "no_identity", "no_row", "no_state", "not_a_raise", "not_active", "not_allowed",
  "not_due", "not_owned", "not_permission", "not_restricted", "not_seeded", "not_started", "not_stopped", "other", "over_ceiling", "read_error", "receipt_mismatch", "reconcile_pending",
  "refusal_integrity", "request_expired", "request_id_required", "request_id_reused", "row_disabled", "row_expired", "rpc_failed", "seed_integrity", "seed_rejected", "stale", "stale_generation",
  "stale_grant", "stale_policy", "stale_row", "stale_stop", "stopped", "storage_error", "sync_generation", "terms_mismatch", "throws", "token_conflict", "too_many_grants", "too_many_rows",
  "unavailable", "unknown_action", "unknown_connection", "unknown_grant", "unrepresentable", "unsynchronized", "untranslatable"]);
// schema field names: the request fields of these routes, the permission fields a patch may raise, and the few
// structural names the model / translation report
export const TIMED_FIELDS = Object.freeze(["action", "request_id", "enabled", "id", "generation", "base_rev", "stop_epoch", "patch", "duration_minutes", "grant_id", "grant_rev", "add_minutes",
  "tier", "expires_at", "allow_tools", "deny_tools", "repos", "write_branches", "deny_paths", "api_rules", "calls_per_minute", "oauth_idle_days", "workflow_writes", "extra_tokens", "token_choice", "token_access",
  "full_app", "copy_needs_workflows", "add_repos", "full_app_max_risk", "label", "listing", "profile", "row", "paths", "limits"]);
const GATE_STATES = ["stopped", "resumed", "gap"];
const RECON_GATE = ["applied", "adopted", "noted", "in_sync", "stale", "gap", "duplicate", "replay", "refused"]; // = the object's RECON_GATE_OUTCOMES (pinned by a test)
const END_REASONS = ["expired", "owner_ended", "permanent_edit", "reset", "deleted", "revoked", "emergency_stop", "feature_disabled"]; // = the model's TERMINAL_REASONS (pinned by a test)
const code = (v, d = "other") => (typeof v === "string" && TIMED_CODES.includes(v) ? v : d);
const fieldName = (v) => (typeof v === "string" && TIMED_FIELDS.includes(v) ? v : "unknown_field");
const tierName = (v) => (typeof v === "string" && TIERS.includes(v) ? v : null);
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const bool = (v) => v === true;
const iso = (v) => (typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v ? v : null);
const J = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export const timedAdminOn = (env) => mirrorOn(env);

// one RPC to the shadow object; any failure is a CODE, never the error's text
async function ask(env, f) {
  try {
    const r = await f(shadowStub(env));
    return isObj(r) ? { r } : { fail: "bad_answer" };
  } catch { return { fail: "rpc_failed" }; }
}
const RECON_COUNTS = ["deleted", "seeded", "skipped", "seed_refused", "stale_grant", "unsynchronized"];
function reconView(v) {
  if (!isObj(v) || !iso(v.at) || !isObj(v.summary)) return null;
  const s = {};
  for (const k of RECON_COUNTS) if (count(v.summary[k]) !== null) s[k] = v.summary[k];
  if (typeof v.summary.gate === "string") s.gate = RECON_GATE.includes(v.summary.gate) ? v.summary.gate : "other";
  if (v.summary.failed === true) s.failed = true;
  if (v.summary.partial === true) s.partial = true;
  const outcome = reconcileOutcome(s);
  const last_success_at = outcome === "success" ? v.at : iso(v.last_success_at);
  return { at: v.at, last_success_at, outcome, summary: s };
}
function gateView(g) {
  if (!isObj(g)) return null;
  return { stop_active: bool(g.stop_active), stop_epoch: count(g.stop_epoch), feature_enabled: bool(g.feature_enabled),
    state: typeof g.state === "string" ? (GATE_STATES.includes(g.state) ? g.state : "other") : null, stop_at: iso(g.stop_at), seen: iso(g.seen) };
}
// 3f-1: the sampled observations (counts + redacted mismatch samples). Every value from a closed list or a number.
const OBS_COUNTS = ["sampled", "compared", "matched", "mismatched", "uncomparable", "dropped", "baseline_drift", "grant_difference", "damaged"];
const OBS_CLASSES = ["baseline_drift", "grant_difference"], OBS_FIELDS = ["off_state", "elevated"]; // = the object's lists (pinned by a test)
const pick = (v, list) => (typeof v === "string" && list.includes(v) ? v : "other");
function observeView(v) {
  if (!isObj(v)) return null;
  const out = {};
  for (const k of OBS_COUNTS) out[k] = count(v[k]);
  out.differences = (Array.isArray(v.samples) ? v.samples : []).slice(-20).filter(isObj).map((x) => ({ at: iso(x.at), kind: pick(x.kind, OBSERVE_KINDS), class: pick(x.class, OBS_CLASSES),
    field: OBS_FIELDS.includes(x.field) ? x.field : "unknown_field", classic: x.classic === "allow" ? "allow" : x.classic === "deny" ? "deny" : "other", reason: pick(x.reason, OBSERVE_REASONS), model: code(x.model) }));
  return out;
}
async function listSize(env, key, kind) {
  try {
    const v = await env.STATE.get(key, "json");
    if (v === null || v === undefined) return 0;
    if (kind === "array") return Array.isArray(v) ? v.length : null;
    return isObj(v) ? Object.keys(v).length : null;
  } catch { return null; }
}

export async function timedStatus(env, now = Date.now()) {
  const batch = parseRunnerSetting("TIMED_SHADOW_RECONCILE_BATCH", env.TIMED_SHADOW_RECONCILE_BATCH, TIMED_MIRROR_SETTINGS).value;
  const out = {
    shadow_only: true,
    // feature = the shadow's own switch (3e-3): "on" | "off", "unknown" while the shadow cannot be read. Default off.
    mode: { mirror: "on", enforcement: "off", feature: "unknown", reconcile_batch: count(Number(batch)) },
    shadow: { available: false, reason: "unavailable", detail: "rpc_failed" },
    sync: { state: "unknown", last_reconcile_at: null, last_success_at: null, last_attempt_outcome: null, lag_s: null, late: null },
    last_reconcile: null,
    // the reconcile's own KV lists: sizes only
    // 3f-1: sampled observations of classic decisions (null until the shadow answers; all zero while the tap is off)
    observations: null,
    lists: { oauth_recorded: await listSize(env, RECON_OAUTH_KEY, "array"), oauth_pending: await listSize(env, RECON_PENDING_KEY, "array"), deletes_outstanding: await listSize(env, RECON_DELETES_KEY, "object") },
  };
  const a = await ask(env, (stub) => stub.command({ type: "status" }));
  if (a.fail) { out.shadow.detail = a.fail; return J(out); }
  const r = a.r;
  if (r.ok !== true) { out.shadow = { available: false, reason: code(r.reason, "unavailable"), detail: code(r.detail !== undefined ? r.detail : r.receipt && r.receipt.code) }; return J(out); }
  const gate = gateView(r.gate);
  out.shadow = { available: true, seeded: bool(r.seeded), rows: count(r.rows), live_grants: count(r.live_grants), connections_with_grant: count(r.connections_with_grant), bulk_rows: count(r.bulk_rows), maintenance_skipped: count(r.maintenance_skipped), gate };
  out.mode.feature = gate ? (gate.feature_enabled ? "on" : "off") : "off"; // an unseeded shadow has no gate yet: off
  out.last_reconcile = reconView(r.last_reconcile);
  out.observations = observeView(r.observe);
  const success = out.last_reconcile?.last_success_at ?? null;
  const outcome = out.last_reconcile?.outcome ?? null;
  const last = success ? Date.parse(success) : NaN;
  const lag = Number.isFinite(last) ? Math.max(0, Math.floor((now - last) / 1000)) : null;
  out.sync = {
    state: !out.shadow.seeded ? "not_seeded" : gate && gate.state === "gap" ? "gap"
      : outcome === "failed" || outcome === "partial" ? outcome
      : lag === null ? "no_reconcile_seen" : lag > TIMED_LAG_LATE_S ? "late" : "ok",
    last_success_at: success, last_attempt_outcome: outcome,
    last_reconcile_at: out.last_reconcile ? out.last_reconcile.at : null, lag_s: lag, late: lag === null ? null : lag > TIMED_LAG_LATE_S,
  };
  return J(out);
}

// classic vs model for one connection. Reads: classic's permissions document (KV) and ONE shadow read. Writes: none.
export async function timedPreview(env, body, now = Date.now()) {
  if (!isObj(body) || Object.keys(body).join(",") !== "id" || typeof body.id !== "string" || !CONN.test(body.id)) {
    return J({ shadow_only: true, error: "body must be { id }: one connection id (16 hex characters)" }, 400);
  }
  const id = body.id;
  let data = null;
  try { data = await loadProfiles(env); } catch { data = null; }
  if (!isObj(data)) return J({ shadow_only: true, id, error: "classic permissions could not be read", reason: "classic_unreadable" }, 503);
  const conns = isObj(data.connections) ? data.connections : {};
  const has = Object.prototype.hasOwnProperty.call(conns, id);
  const p = profileFor(data, id, env) || {};
  const exp = typeof p.expires_at === "string" && Number.isFinite(Date.parse(p.expires_at)) ? Date.parse(p.expires_at) : null;
  const classic = { stored: has, tier: tierName(p.tier), enabled: p.enabled !== false,
    expires_at: exp === null ? null : new Date(exp).toISOString(), expired: exp !== null && exp <= now };
  // 3e-2 (owner decision): the classic -> model translation of this row, as the seed would send it. Redacted like
  // everything else: whether it is stored, its tier / enabled / end date, and the NAMES of the copied fields - no
  // field values (no repository names, rules or token names), no label. Not translatable -> the code and the field.
  let tr = null;
  try { tr = translateRow(has ? conns[id] : null, id, { default_tier: profileFor({ connections: {} }, "", env).tier }); } catch { tr = null; }
  const tp = tr && tr.ok === true && isObj(tr.row) && isObj(tr.row.profile) ? tr.row.profile : null;
  const texp = tp && typeof tp.expires_at === "string" && Number.isFinite(Date.parse(tp.expires_at)) ? new Date(Date.parse(tp.expires_at)).toISOString() : null;
  const translation = tp
    ? { ok: true, stored: tr.row.stored === true, tier: tierName(tp.tier), enabled: tp.enabled !== false, expires_at: texp,
      fields: isObj(tr.row.raw_base) ? Object.keys(tr.row.raw_base).filter((k) => COPIED_FIELDS.includes(k)).sort() : [] }
    // not translatable: the translation's own reason and field, each from its closed list
    : { ok: false, code: code(tr && (tr.reason !== undefined ? tr.reason : tr.code)), ...(tr && typeof tr.field === "string" ? { field: fieldName(tr.field) } : {}) };
  const base = { shadow_only: true, id, at: new Date(now).toISOString(), classic, translation };
  const a = await ask(env, (stub) => stub.read(id));
  if (a.fail) return J({ ...base, model: { available: false, reason: "unavailable", detail: a.fail }, comparison: { comparable: false, same: null, differences: [] }, error: "shadow unavailable" }, 503);
  const r = a.r;
  if (r.ok !== true || r.available !== true || !isObj(r.row) || !isObj(r.decision)) {
    return J({ ...base, model: { available: false, reason: code(r.reason, "unavailable"), ...(r.detail !== undefined ? { detail: code(r.detail) } : {}) },
      ...(r.detail === "no_identity" ? { error: "The connection ID is missing or invalid." } : {}),
      comparison: { comparable: false, same: null, differences: [] } });
  }
  const g = isObj(r.grant) ? r.grant : null;
  const model = {
    available: true, generation: count(r.row.generation), policy_rev: count(r.row.policy_rev), row_rev: count(r.row.row_rev), stored: bool(r.row.stored),
    elevated: bool(r.decision.elevated), decision: code(r.decision.reason),
    grant: g ? { grant_id: typeof g.grant_id === "string" && GRANT.test(g.grant_id) ? g.grant_id : null, grant_rev: count(g.grant_rev), end_at: g.end_at === null ? null : iso(g.end_at) } : null,
    gate: isObj(r.gate) ? { stop_epoch: count(r.gate.stop_epoch), stop_active: bool(r.gate.stop_active), feature_enabled: bool(r.gate.feature_enabled) } : null,
  };
  // field NAMES only; "elevated" = the model would grant more than classic does now (classic alone decides)
  const differences = [];
  if (!translation.ok) differences.push("classic_uncomparable");
  if (model.stored !== classic.stored) differences.push("stored");
  const classicOff = !classic.enabled || classic.expired, modelOff = model.decision === "disabled" || model.decision === "connection_expired";
  if (classicOff !== modelOff) differences.push("off_state");
  if (model.elevated) differences.push("elevated");
  return J({ ...base, model, comparison: { comparable: translation.ok, same: differences.length === 0, differences } });
}

// ---------- 3e-2: shadow-only grant commands ----------
// POST /admin/api/timed-shadow/grants  { action: "start" | "extend" | "end", request_id, ...guards }
//   start   id, generation, base_rev (the row's policy_rev), stop_epoch, patch; duration_minutes optional
//           (left out = the default, 60 minutes; null = until ended; no maximum - owner answers Q1)
//   extend  id, generation, grant_id, grant_rev, base_rev, stop_epoch, add_minutes (null = until ended)
//   end     id, generation, grant_id, grant_rev
// The guards come from the preview (generation, policy_rev, gate.stop_epoch, grant_id, grant_rev). The body is checked
// field by field: nothing else is accepted - in particular no profile / effective profile. `patch` is the list of
// RAISES for the shadow grant; the object's reducer validates it (every permission field may be raised, owner Q2).
// The answer is given only after the object's transaction committed (the RPC is awaited). Classic is not read or
// written here; a shadow grant changes no live right. A changed guard is { applied:false, reason:"stale" } with 200.
export const TIMED_GRANTS_PATH = "/admin/api/timed-shadow/grants";
const RID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,99}$/; // no ":" - the object stores it as "admin:<request_id>", apart from mirror / seed ids
const ver = (v, min) => Number.isSafeInteger(v) && v >= min;
const minutes = (v) => v === null || ver(v, 1);
const GRANT_FIELDS = {
  start: { req: ["id", "generation", "base_rev", "stop_epoch", "patch"], opt: ["duration_minutes"] },
  extend: { req: ["id", "generation", "grant_id", "grant_rev", "base_rev", "stop_epoch", "add_minutes"], opt: [] },
  end: { req: ["id", "generation", "grant_id", "grant_rev"], opt: [] },
};
const FIELD_OK = {
  id: (v) => typeof v === "string" && CONN.test(v), generation: (v) => ver(v, 1), base_rev: (v) => ver(v, 1), stop_epoch: (v) => ver(v, 0), grant_rev: (v) => ver(v, 1),
  grant_id: (v, b) => typeof v === "string" && GRANT.test(v) && typeof b.id === "string" && v.startsWith(`tg_${b.id}_`),
  patch: (v) => isObj(v), duration_minutes: minutes, add_minutes: minutes,
};
const STALE = ["stale_policy", "stale_stop", "stale_generation", "stale_grant", "stale_row"];
// Only this boundary turns public JSON into a shadow mutation. Never
// forward a caller's actor, raw replacement or OAuth directory assertion.
export function hasTimedTrustFields(body) {
  const pending=[body];
  while(pending.length){
    const node=pending.pop();
    if(!node || typeof node!=="object")continue;
    for(const k of Object.keys(node)){
      if(k==="provenance" || k==="actor_ref" || k==="directory" || k==="directory.source" ||
         (k==="edit" && node[k]?.kind==="replace"))return true;
      if(node[k] && typeof node[k]==="object")pending.push(node[k]);
    }
  }
  return false;
}
function clientAction(body,feature=false) {
  if(hasTimedTrustFields(body))return null;
  const request_id="admin:"+body.request_id;
  if(feature)return {type:"feature",request_id,enabled:body.enabled};
  const spec=GRANT_FIELDS[body.action];
  const cmd={type:body.action,request_id,actor_ref:"admin"};
  for(const k of [...spec.req,...spec.opt])if(Object.hasOwn(body,k))cmd[k]=body[k];
  return cmd;
}
const NOT_AN_OUTCOME = ["not_seeded"]; // the object wrote nothing and recorded nothing: retryable
function receiptView(rc) { // numbers, instants, booleans and codes of the object's receipt; never its text
  const o = {};
  if (typeof rc.grant_id === "string" && GRANT.test(rc.grant_id)) o.grant_id = rc.grant_id;
  for (const k of ["grant_rev", "policy_rev", "stop_epoch", "generation"]) if (count(rc[k]) !== null) o[k] = rc[k];
  for (const k of ["start_at", "old_end_at", "ended_at"]) if (iso(rc[k])) o[k] = rc[k];
  for (const k of ["end_at", "effective_end_at"]) if (rc[k] === null || iso(rc[k])) o[k] = rc[k]; // null = until ended
  for (const k of ["changed", "capped"]) if (typeof rc[k] === "boolean") o[k] = rc[k];
  if (typeof rc.reason === "string") o.reason = END_REASONS.includes(rc.reason) ? rc.reason : "other";
  return o;
}
// ---------- 3e-3: the shadow's feature switch ----------
// POST /admin/api/timed-shadow/feature  { enabled: true | false, request_id }
// Default: off (a new shadow grants nothing until the owner switches it on here). Switching off ends the live SHADOW
// grants in the model (ended, not deleted) and stops new ones; it touches no classic right. Idempotent by request_id;
// answered after the object's commit; no lock held.
export const TIMED_FEATURE_PATH = "/admin/api/timed-shadow/feature";
export async function timedFeature(env, body, logLocked) {
  const bad = (error, field) => J({ shadow_only: true, applied: false, reason: "bad_request", retryable: false, error, ...(field ? { field } : {}) }, 400);
  if (!isObj(body)) return bad("the body must be a JSON object");
  for (const k of Object.keys(body)) if (k !== "enabled" && k !== "request_id") return bad("the body is { enabled, request_id }", "unknown_field"); // the name is never echoed
  if (typeof body.enabled !== "boolean") return bad("enabled must be true or false", "enabled");
  if (typeof body.request_id !== "string" || !RID.test(body.request_id)) return bad("request_id is required: 8 to 100 letters, digits, dot, underscore or dash", "request_id");
  const head = { shadow_only: true, action: body.enabled ? "enable" : "disable", request_id: body.request_id };
  const cmd=clientAction(body,true);
  if(!cmd)return bad("Server-owned fields are not accepted","unknown_field");
  const a = await ask(env, (stub) => stub.command(cmd));
  const rc = !a.fail && isObj(a.r.receipt) ? a.r.receipt : null;
  if (!rc) return J({ ...head, applied: false, reason: "unavailable", retryable: true, detail: a.fail ? a.fail : code(a.r.detail), error: "shadow unavailable" }, 503);
  if (rc.ok !== true && NOT_AN_OUTCOME.includes(rc.code)) return J({ ...head, applied: false, reason: rc.code, retryable: true, error: "shadow not ready" }, 503);
  const gate = { ...(typeof rc.feature_enabled === "boolean" ? { feature_enabled: rc.feature_enabled } : {}), ...(count(rc.stop_epoch) !== null ? { stop_epoch: rc.stop_epoch } : {}), ...(typeof rc.stop_active === "boolean" ? { stop_active: rc.stop_active } : {}) };
  if (rc.ok === true && a.r.ok === true) {
    await logLocked?.(env, `timed feature ${head.action} revision ${count(rc.stop_epoch) ?? 'unavailable'}`).catch(() => {});
    const ended = Array.isArray(rc.ended) ? rc.ended.filter((g) => typeof g === "string" && GRANT.test(g)) : null;
    return J({ ...head, applied: true, result: { ...gate, ...(ended ? { ended_grants: ended.length, ended } : {}), ...(count(rc.remaining) !== null ? { remaining: rc.remaining } : {}) } });
  }
  const why = code(rc.code);
  return J({ ...head, applied: false, reason: STALE.includes(why) ? "stale" : why, retryable: false, ...(STALE.includes(why) ? { detail: why } : {}), ...(Object.keys(gate).length ? { current: gate } : {}) });
}

export async function timedGrants(env, body, logLocked) {
  const bad = (error, field) => J({ shadow_only: true, applied: false, reason: "bad_request", retryable: false, error, ...(field ? { field } : {}) }, 400);
  if (!isObj(body)) return bad("the body must be a JSON object");
  const spec = typeof body.action === "string" && Object.prototype.hasOwnProperty.call(GRANT_FIELDS, body.action) ? GRANT_FIELDS[body.action] : null;
  if (!spec) return bad('action must be "start", "extend" or "end"', "action");
  if (typeof body.request_id !== "string" || !RID.test(body.request_id)) return bad("request_id is required: 8 to 100 letters, digits, dot, underscore or dash", "request_id");
  const known = ["action", "request_id", ...spec.req, ...spec.opt];
  for (const k of Object.keys(body)) if (!known.includes(k)) return bad(`${body.action} does not take this field`, "unknown_field"); // the name is never echoed
  for (const k of spec.req) if (!Object.prototype.hasOwnProperty.call(body, k)) return bad(`${body.action} needs this field`, k);
  for (const k of [...spec.req, ...spec.opt]) if (Object.prototype.hasOwnProperty.call(body, k) && !FIELD_OK[k](body[k], body)) return bad("this field has the wrong form", k);
  const cmd=clientAction(body);
  if(!cmd)return bad("Server-owned fields are not accepted","unknown_field");
  const head = { shadow_only: true, action: body.action, request_id: body.request_id };
  const a = await ask(env, (stub) => stub.command(cmd)); // answers only after the object's transaction
  const rc = !a.fail && isObj(a.r.receipt) ? a.r.receipt : null;
  // The ONLY retryable answers (503, retryable:true): the object could not be reached or did not commit, or it is
  // not seeded yet. Nothing was recorded for the request id; the same request may be sent again.
  if (!rc) return J({ ...head, applied: false, reason: "unavailable", retryable: true, detail: a.fail ? a.fail : code(a.r.detail), error: "shadow unavailable" }, 503);
  if (rc.ok !== true && NOT_AN_OUTCOME.includes(rc.code)) return J({ ...head, applied: false, reason: rc.code, retryable: true, error: "shadow not ready" }, 503);
  // Every other answer is the DEFINITIVE outcome of this request id (recorded by the object in its transaction): the
  // identical request gets it again, whatever changed since; a refusal never turns into a grant on a retry.
  if (rc.ok === true && a.r.ok === true) {
    const result = receiptView(rc);
    await logLocked?.(env, `timed grants ${head.action} revision ${result.grant_rev ?? result.policy_rev ?? 'unavailable'}`).catch(() => {});
    return J({ ...head, applied: true, result });
  }
  const why = code(rc.code);
  const cur = receiptView(rc);
  delete cur.reason;
  return J({ ...head, applied: false, reason: STALE.includes(why) ? "stale" : why, retryable: false, ...(STALE.includes(why) ? { detail: why } : {}),
    ...(typeof rc.field === "string" ? { field: fieldName(rc.field) } : {}), ...(Object.keys(cur).length ? { current: cur } : {}) });
}

export const _vocab = Object.freeze({ GATE_STATES, RECON_GATE, END_REASONS, OBS_COUNTS, OBS_CLASSES, OBS_FIELDS }); // tests: pinned against the model / the object
