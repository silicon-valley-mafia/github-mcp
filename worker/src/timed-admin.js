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
import { mirrorOn, shadowStub, RECON_DELETES_KEY, RECON_OAUTH_KEY, RECON_PENDING_KEY } from "./timed-mirror.js";
import { loadProfiles, profileFor } from "./profiles.js";
import { parseRunnerSetting, TIMED_MIRROR_SETTINGS } from "./runner-settings.js";

export const TIMED_STATUS_PATH = "/admin/api/timed-shadow/status";
export const TIMED_PREVIEW_PATH = "/admin/api/timed-shadow/preview";
export const TIMED_LAG_LATE_S = 900; // the reconcile runs every 5 minutes: 3 missed runs = late

const CONN = /^[a-f0-9]{16}$/;
const CODE = /^[a-z_]{1,40}$/;
const GRANT = /^tg_[a-f0-9]{16}_\d{1,15}_\d{1,15}$/;
const TIERS_SEEN = /^[a-z-]{1,30}$/;
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const code = (v, d = "unknown") => (typeof v === "string" && CODE.test(v) ? v : d);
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
const RECON_COUNTS = ["deleted", "seeded", "skipped", "seed_refused", "stale_grant"];
function reconView(v) {
  if (!isObj(v) || !iso(v.at) || !isObj(v.summary)) return null;
  const s = {};
  for (const k of RECON_COUNTS) if (count(v.summary[k]) !== null) s[k] = v.summary[k];
  if (typeof v.summary.gate === "string") s.gate = code(v.summary.gate);
  if (v.summary.failed === true) s.failed = true;
  return { at: v.at, summary: s };
}
function gateView(g) {
  if (!isObj(g)) return null;
  return { stop_active: bool(g.stop_active), stop_epoch: count(g.stop_epoch), feature_enabled: bool(g.feature_enabled),
    state: typeof g.state === "string" ? code(g.state) : null, stop_at: iso(g.stop_at), seen: iso(g.seen) };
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
    mode: { mirror: "on", enforcement: "off", reconcile_batch: count(Number(batch)) },
    shadow: { available: false, reason: "unavailable", detail: "rpc_failed" },
    sync: { state: "unknown", last_reconcile_at: null, lag_s: null, late: null },
    last_reconcile: null,
    // the reconcile's own KV lists: sizes only
    lists: { oauth_recorded: await listSize(env, RECON_OAUTH_KEY, "array"), oauth_pending: await listSize(env, RECON_PENDING_KEY, "array"), deletes_outstanding: await listSize(env, RECON_DELETES_KEY, "object") },
  };
  const a = await ask(env, (stub) => stub.command({ type: "status" }));
  if (a.fail) { out.shadow.detail = a.fail; return J(out); }
  const r = a.r;
  if (r.ok !== true) { out.shadow = { available: false, reason: code(r.reason, "unavailable"), detail: code(r.detail !== undefined ? r.detail : r.receipt && r.receipt.code) }; return J(out); }
  const gate = gateView(r.gate);
  out.shadow = { available: true, seeded: bool(r.seeded), rows: count(r.rows), live_grants: count(r.live_grants), connections_with_grant: count(r.connections_with_grant), bulk_rows: count(r.bulk_rows), gate };
  out.last_reconcile = reconView(r.last_reconcile);
  const last = out.last_reconcile ? Date.parse(out.last_reconcile.at) : NaN;
  const lag = Number.isFinite(last) ? Math.max(0, Math.floor((now - last) / 1000)) : null;
  out.sync = {
    state: !out.shadow.seeded ? "not_seeded" : gate && gate.state === "gap" ? "gap" : lag === null ? "no_reconcile_seen" : lag > TIMED_LAG_LATE_S ? "late" : "ok",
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
  const classic = { stored: has, tier: typeof p.tier === "string" && TIERS_SEEN.test(p.tier) ? p.tier : null, enabled: p.enabled !== false,
    expires_at: exp === null ? null : new Date(exp).toISOString(), expired: exp !== null && exp <= now };
  // (the classic-to-model translation itself stays inside the shadow object: this Worker module does not import it;
  // a row the object could not translate shows up below as model unavailable / unsynchronized)
  const base = { shadow_only: true, id, at: new Date(now).toISOString(), classic };
  const a = await ask(env, (stub) => stub.read(id));
  if (a.fail) return J({ ...base, model: { available: false, reason: "unavailable", detail: a.fail }, comparison: { comparable: false, same: null, differences: [] }, error: "shadow unavailable" }, 503);
  const r = a.r;
  if (r.ok !== true || r.available !== true || !isObj(r.row) || !isObj(r.decision)) {
    return J({ ...base, model: { available: false, reason: code(r.reason, "unavailable"), ...(r.detail !== undefined ? { detail: code(r.detail) } : {}) }, comparison: { comparable: false, same: null, differences: [] } });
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
  if (model.stored !== classic.stored) differences.push("stored");
  const classicOff = !classic.enabled || classic.expired, modelOff = model.decision === "disabled" || model.decision === "connection_expired";
  if (classicOff !== modelOff) differences.push("off_state");
  if (model.elevated) differences.push("elevated");
  return J({ ...base, model, comparison: { comparable: true, same: differences.length === 0, differences } });
}
