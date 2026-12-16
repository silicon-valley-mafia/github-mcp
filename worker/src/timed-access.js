// Timed access - step 2 of gaOA01 2026-12-16-timed-bulk-design.md (sections 2, 3, 8.2): the PURE model.
// No fetch, no env, no KV, no Date.now(): the clock is always injected as `now` (ms since epoch). Nothing imports this
// module yet (no route, no live behaviour change). Every function returns new values and never mutates its input.
//
// Round A (gaOA01 PR #437 review M1-M5):
//   M1 admission needs a validated connection identity + a valid current grant record, read from ONE snapshot: admit().
//   M2 Stop and feature-off are explicit, persistent gates (stop_active / feature_enabled), not just an epoch bump.
//      Resume / feature-on are explicit, advance the epoch again (never decrement), and never reissue a grant.
//   M3 extend / end / lifecycle intents REQUIRE generation (+ base_rev / stop_epoch where the design says so) and are
//      checked against the grant's captured versions and the current row.
//   M4 permanent edits are TYPED: owned classic fields are merged into the current raw record (opaque top-level and
//      unknown nested members kept); a normalized no-op on an inherited row stays inherited; a full replacement must
//      carry trusted provenance; reset takes only a trusted reset result (an optional kept OAuth label).
//   M5 receipts keep only safe result metadata + a bounded, non-reversible fingerprint of the request; never the body.
//
// Provisional defaults (gaOA01 recommendations A1-A10, owner answers O1-O7 pending; all marked PROVISIONAL below).
//
// State (one document; the later PolicyBook stores the same records in SQLite):
//   { stop_epoch, stop_active, feature_enabled, default_tier, seq, rows, grants, receipts }
//   Row   = { generation, policy_rev, row_rev, stored, raw_base, profile (normalized) } | { generation, deleted: true }
//   Grant = { grant_id, connection_id, generation, grant_rev, start_at, end_at, stop_epoch, base_policy_rev, patch,
//             before: { stored, raw_base, normalized_base }, actor_ref, request_id, state, ended_at?, recorded_at?, reason? }
import { normalizeProfile, TIERS, DEFAULT_TIER, glob } from "./profiles.js";

export const DEFAULT_LIMITS = Object.freeze({
  default_minutes: 60, min_minutes: 1, max_total_minutes: 1440, ceiling_minutes: 10080, max_active: 20, hard_max_active: 50,
  receipt_days: 7, // PROVISIONAL (A3 / O6): retry window 1..30 days; afterwards a tombstone blocks re-execution
});
const RECEIPT_DAYS_MAX = 30;
export const TERMINAL_REASONS = Object.freeze(["expired", "owner_ended", "permanent_edit", "reset", "deleted", "revoked", "emergency_stop", "feature_disabled"]);
export const PATCH_KEYS = Object.freeze(["tier", "add_repos", "full_app_max_risk"]);
export const ACTOR_CLASSES = Object.freeze(["admin", "system/cron", "import", "restore"]); // M5: trusted classes, no free text
export const ACTIONS = Object.freeze(["start", "extend", "end", "expire", "permanent_edit", "reset", "delete", "revoke", "stop", "resume", "disable_feature", "enable_feature"]);
// Fields the classic connection form owns (worker/src/profiles.js normalizeProfile). Anything else on a raw row is opaque.
export const CLASSIC_OWNED = Object.freeze(Object.keys(normalizeProfile({})));
const FULL_APP_OWNED = ["max_risk", "allow", "deny", "tokens"];
export const ADD_REPOS_MAX = 50; // PROVISIONAL (A9 / O2): payload cap, not an approved spec limit
const REPO_NAME_MAX = 140;
const MIN = 60000;
const MAX_MS = 8.64e15; // largest Date the ECMAScript clock can represent
const ID_RE = /^[a-f0-9]{16}$/;
const RID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const REFUSED_FIELDS = {
  expires_at: "connection_end_date", oauth_idle_days: "oauth_idle", enabled: "enable_row",
  token_access: "credentials", token_choice: "credentials", extra_tokens: "credentials", token: "credentials", tokens: "credentials",
};

const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isInt = (v) => Number.isInteger(v);
const isVer = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const validNow = (now) => typeof now === "number" && Number.isFinite(now) && Math.abs(now) <= MAX_MS - DEFAULT_LIMITS.ceiling_minutes * MIN;
const iso = (ms) => new Date(ms).toISOString();
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const tierRank = (t) => TIERS.indexOf(t);
export const validConnectionId = (id) => typeof id === "string" && ID_RE.test(id);
function stable(v) {
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
  if (isObj(v)) return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
// M5: bounded, non-reversible request fingerprint (4 x 32-bit FNV-1a lanes = 32 hex). Detects "same request_id, different
// body" without keeping the body. Not a cryptographic MAC: the PolicyBook step may switch to SHA-256 (async WebCrypto).
export function fingerprint(value) {
  const s = stable(value);
  let out = "";
  for (const seed of [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b]) {
    let h = seed >>> 0;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    h ^= s.length; h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return out;
}
const instant = (s) => (typeof s === "string" && s ? Date.parse(s) : NaN);
const unexpired = (profile, now) => !profile.expires_at || instant(profile.expires_at) > now;

// ---------- limits ----------
export function resolveLimits(limits = {}) {
  const l = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(DEFAULT_LIMITS)) if (limits && isInt(limits[k]) && limits[k] > 0) l[k] = limits[k];
  l.ceiling_minutes = Math.min(l.ceiling_minutes, DEFAULT_LIMITS.ceiling_minutes);
  l.hard_max_active = Math.min(l.hard_max_active, DEFAULT_LIMITS.hard_max_active);
  l.max_total_minutes = Math.min(l.max_total_minutes, l.ceiling_minutes);
  l.max_active = Math.min(l.max_active, l.hard_max_active);
  l.min_minutes = Math.min(l.min_minutes, l.max_total_minutes);
  l.default_minutes = Math.min(Math.max(l.default_minutes, l.min_minutes), l.max_total_minutes);
  l.receipt_days = Math.min(l.receipt_days, RECEIPT_DAYS_MAX);
  return l;
}

// ---------- patch (V1 scope) ----------
// M5: error texts never echo caller-supplied values; `field` is only ever a known field name.
const no = (code, error, field) => ({ ok: false, code, error, ...(field ? { field } : {}) });
export function validatePatch(patch, base, { now } = {}) {
  if (!isObj(patch)) return no("bad_patch", "patch must be an object");
  const keys = Object.keys(patch);
  if (!keys.length) return no("empty_patch", "patch changes nothing");
  for (const k of keys) {
    if (own(REFUSED_FIELDS, k)) return no(REFUSED_FIELDS[k], `a timed grant cannot change ${k}`, k);
    if (!PATCH_KEYS.includes(k)) return no("not_allowed", `a timed grant can only ${PATCH_KEYS.join(", ")}`);
  }
  if (!isObj(base)) return no("bad_base", "no baseline profile");
  if (!validNow(now)) return no("bad_clock", "eligibility needs the current time"); // M10 (early): clock required
  const b = normalizeProfile(base, TIERS.includes(base.tier) ? base.tier : DEFAULT_TIER);
  if (!b.enabled) return no("row_disabled", "a timed grant cannot switch on a disabled connection");
  if (!unexpired(b, now)) return no("row_expired", "the connection has expired; a timed grant cannot extend it");
  const out = {};
  if (own(patch, "tier")) {
    if (!TIERS.includes(patch.tier)) return no("bad_tier", `tier must be one of ${TIERS.join(", ")}`, "tier");
    if (tierRank(patch.tier) <= tierRank(b.tier)) return no("not_a_raise", `tier ${patch.tier} is not above ${b.tier}`, "tier");
    out.tier = patch.tier;
  }
  if (own(patch, "add_repos")) {
    const a = patch.add_repos;
    if (!Array.isArray(a) || !a.length || a.length > ADD_REPOS_MAX) return no("bad_repos", `add_repos: 1..${ADD_REPOS_MAX} owner/repo names`, "add_repos");
    if (!b.repos.length) return no("not_restricted", "the connection already reaches every repository; nothing to add", "add_repos");
    const seen = new Set(), add = [];
    for (const r of a) {
      // A9: explicit names only, bounded, no wildcard, no "." / ".." parts or double dots (never admissible)
      if (typeof r !== "string" || r.length > REPO_NAME_MAX || !REPO_RE.test(r) || r.includes("..") || r.split("/").some((p) => p === "." || p === ".."))
        return no("bad_repo", "explicit owner/repo names only (no wildcards)", "add_repos");
      const lc = r.toLowerCase();
      if (seen.has(lc)) return no("duplicate_repo", "a repository is listed twice", "add_repos");
      if (b.repos.some((p) => glob(p.toLowerCase(), lc))) return no("already_allowed", "a repository is already allowed", "add_repos");
      seen.add(lc); add.push(r);
    }
    out.add_repos = add;
  }
  if (own(patch, "full_app_max_risk")) {
    const r = patch.full_app_max_risk;
    if (!isInt(r) || r < 1 || r > 5) return no("bad_risk", "full_app_max_risk: 1..5", "full_app_max_risk");
    if (!isObj(b.full_app)) return no("app_off", "App commands are off for this connection; a timed grant cannot switch them on", "full_app_max_risk");
    if (r <= b.full_app.max_risk) return no("not_a_raise", `App risk ${r} is not above ${b.full_app.max_risk}`, "full_app_max_risk");
    out.full_app_max_risk = r;
  }
  return { ok: true, patch: out };
}

// Unchecked transform (NOT an authorization API): the elevated normalized view of a validated patch.
export function applyPatch(base, patch) {
  const b = normalizeProfile(base, base.tier);
  const p = {};
  if (patch.tier) p.tier = patch.tier;
  if (patch.add_repos) p.repos = [...b.repos, ...patch.add_repos];
  if (patch.full_app_max_risk) p.full_app = { ...b.full_app, max_risk: patch.full_app_max_risk }; // allow/deny kept
  return normalizeProfile({ ...b, ...p }, b.tier);
}

// ---------- admission (call-time decision; zero writes) ----------
export function effectiveEndMs(grant, base) {
  const end = instant(grant && grant.end_at);
  const exp = base && base.expires_at ? instant(base.expires_at) : Infinity;
  return Math.min(end, Number.isNaN(exp) ? -Infinity : exp);
}
const GRANT_ID_RE = /^tg_([a-f0-9]{16})_(\d{1,15})_(\d{1,15})$/;
// ctx MUST carry: now, connection_id (16-hex), generation (>=1), policy_rev (>=1), stop_epoch (>=0),
// stop_active === false and feature_enabled === true. Missing or malformed -> the exact permanent base.
export function timedDecision(base, grant, ctx = {}) {
  const baseOnly = (reason) => ({ profile: base, elevated: false, reason });
  try {
    const { now, stop_epoch, generation, policy_rev, connection_id, stop_active, feature_enabled } = ctx || {};
    if (!grant) return baseOnly("no_grant");
    if (!isObj(base) || !isObj(grant)) return baseOnly("invalid");
    if (!validNow(now)) return baseOnly("bad_clock");
    if (!validConnectionId(connection_id)) return baseOnly("no_identity"); // M1: identity is required, not optional
    if (feature_enabled !== true) return baseOnly("feature_off");          // M2
    if (stop_active !== false) return baseOnly("stopped");                 // M2: unknown = stopped
    if (!isVer(generation, 1) || !isVer(policy_rev, 1) || !isVer(stop_epoch, 0)) return baseOnly("bad_context");
    if (grant.state !== "active") return baseOnly("not_active");
    const m = typeof grant.grant_id === "string" ? GRANT_ID_RE.exec(grant.grant_id) : null;
    if (!m || m[1] !== connection_id || Number(m[2]) !== grant.generation) return baseOnly("bad_grant_id");
    if (grant.connection_id !== connection_id) return baseOnly("other_connection");
    if (!isVer(grant.generation, 1) || grant.generation !== generation) return baseOnly("generation");
    if (!isVer(grant.stop_epoch, 0) || grant.stop_epoch !== stop_epoch) return baseOnly("stop_epoch");
    if (!isVer(grant.base_policy_rev, 1) || grant.base_policy_rev !== policy_rev) return baseOnly("policy_rev");
    if (!isVer(grant.grant_rev, 1)) return baseOnly("grant_rev");
    if (base.enabled !== true) return baseOnly("disabled");
    if (!unexpired(base, now)) return baseOnly("connection_expired");
    const start = instant(grant.start_at), end = instant(grant.end_at), endMs = effectiveEndMs(grant, base);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) return baseOnly("bad_interval");
    if (end - start > DEFAULT_LIMITS.ceiling_minutes * MIN) return baseOnly("bad_interval"); // never trust > hard ceiling
    if (!(start <= now)) return baseOnly("not_started");
    if (!(now < endMs)) return baseOnly("ended");
    const v = validatePatch(grant.patch, base, { now });
    if (!v.ok) return baseOnly("bad_patch:" + v.code);
    return { profile: applyPatch(base, v.patch), elevated: true, reason: "active", effective_end_at: iso(endMs) };
  } catch {
    return baseOnly("invalid");
  }
}
export function effectiveProfile(baseNormalized, grant, ctx = {}) { return timedDecision(baseNormalized, grant, ctx).profile; }

// M1: the single-snapshot admission. A missing / deleted row is UNAVAILABLE (profile null), never "ordinary access".
export function admit(state, connection_id, now) {
  if (!isObj(state) || !validConnectionId(connection_id)) return { available: false, profile: null, elevated: false, reason: "no_identity" };
  const row = isObj(state.rows) && own(state.rows, connection_id) ? state.rows[connection_id] : null;
  if (!isObj(row) || row.deleted || !isObj(row.profile)) return { available: false, profile: null, elevated: false, reason: "no_row" };
  const d = timedDecision(row.profile, activeGrantOf(state, connection_id), {
    now, connection_id, generation: row.generation, policy_rev: row.policy_rev, stop_epoch: state.stop_epoch,
    stop_active: state.stop_active, feature_enabled: state.feature_enabled,
  });
  return { available: true, ...d };
}

// ---------- state ----------
// feature_enabled defaults to FALSE (M2: unknown = no elevation); the owner switch turns it on explicitly.
export function emptyState({ feature_enabled = false, default_tier = DEFAULT_TIER } = {}) {
  return { stop_epoch: 0, stop_active: false, feature_enabled: feature_enabled === true, default_tier: TIERS.includes(default_tier) ? default_tier : DEFAULT_TIER, seq: 0, rows: {}, grants: {}, receipts: {} };
}
// raw = the stored raw row (opaque fields included) or null/undefined for an inherited row (stored:false).
export function rowFrom(raw, { generation = 1, default_tier = DEFAULT_TIER } = {}) {
  const stored = isObj(raw);
  const def = TIERS.includes(default_tier) ? default_tier : DEFAULT_TIER;
  return { generation, policy_rev: 1, row_rev: 1, stored, raw_base: stored ? clone(raw) : null, profile: normalizeProfile(stored ? raw : {}, def) };
}
export function activeGrantOf(state, id) {
  const row = isObj(state.rows) && own(state.rows, id) ? state.rows[id] : null;
  if (!row || row.deleted) return null;
  return Object.values(state.grants).find((g) => g.connection_id === id && g.generation === row.generation && g.state === "active") || null;
}
const permView = (p) => { const { label, ...rest } = p; return stable(rest); };
const changedFields = (a, b) => CLASSIC_OWNED.filter((k) => stable(a[k]) !== stable(b[k]));

// M4: merge a typed permanent edit into the current raw record.
//   { kind: "owned", fields, form?: boolean, create_override?: boolean }
//     form:true  = a whole classic form: every owned field is replaced (omitted owned fields -> their default)
//     form:false = a partial edit: only the owned fields present are replaced (e.g. a rename)
//     Non-owned keys in `fields` are ignored (never installed). Opaque top-level keys of the raw row and unknown
//     nested members of a retained full_app object are kept. A normalized no-op on an inherited row stays inherited
//     unless create_override:true (a deliberate legacy explicit save).
//   { kind: "replace", raw, provenance: "server_merge" } = intentional full replacement by a trusted server merge.
function mergeEdit(row, edit, defTier) {
  if (!isObj(edit)) return { error: "bad_edit" };
  if (edit.kind === "replace") {
    if (edit.provenance !== "server_merge" || !isObj(edit.raw)) return { error: "untrusted_replace" };
    return { raw: clone(edit.raw), profile: normalizeProfile(edit.raw, defTier), stored: true, replace: true };
  }
  if (edit.kind !== "owned" || !isObj(edit.fields)) return { error: "bad_edit" };
  const fields = {};
  for (const k of CLASSIC_OWNED) if (own(edit.fields, k)) fields[k] = edit.fields[k];
  const current = row.profile;
  const next = edit.form === true ? normalizeProfile(fields, defTier) : normalizeProfile({ ...current, ...fields }, defTier);
  const oldRaw = row.stored && isObj(row.raw_base) ? row.raw_base : {};
  const keys = edit.form === true ? CLASSIC_OWNED : Object.keys(fields);
  const raw = clone(oldRaw);
  for (const k of keys) raw[k] = clone(next[k]);
  if (keys.includes("full_app") && isObj(raw.full_app) && isObj(oldRaw.full_app)) {
    for (const [k, v] of Object.entries(oldRaw.full_app)) if (!FULL_APP_OWNED.includes(k)) raw.full_app[k] = clone(v); // unknown nested kept
  }
  const profile = normalizeProfile(raw, defTier);
  if (!row.stored && stable(profile) === stable(current) && edit.create_override !== true) return { noop: true, raw: null, profile: current, stored: false };
  return { raw, profile, stored: true };
}

// ---------- reducer ----------
const ROW_ACTIONS = new Set(["start", "extend", "end", "permanent_edit", "reset", "delete", "revoke"]);
const SAFE_RECEIPT_KEYS = ["ok", "action", "code", "error", "field", "request_id", "at", "grant_id", "grant_rev", "start_at", "end_at", "effective_end_at", "old_end_at",
  "changed", "capped", "reason", "ended_at", "permission", "policy_rev", "row_rev", "generation", "stop_epoch", "stop_active", "feature_enabled", "ended", "ended_grant", "kept_grant", "stored", "noop", "changed_fields"];
const safeReceipt = (r) => { const o = {}; for (const k of SAFE_RECEIPT_KEYS) if (own(r, k) && r[k] !== undefined) o[k] = clone(r[k]); return o; };

export function applyTimed(stateIn, action, { now, limits } = {}) {
  const L = resolveLimits(limits);
  const events = [];
  const type = isObj(action) && ACTIONS.includes(action.type) ? action.type : "unknown"; // M5: never echo caller text
  const refuse = (code, error, extra = {}) => ({ ok: false, action: type, code, error, ...extra });
  if (!validNow(now)) return { state: clone(stateIn), receipt: refuse("bad_clock", "now must be a representable ms timestamp"), events };
  const state = clone(isObj(stateIn) ? stateIn : emptyState());
  for (const k of ["rows", "grants", "receipts"]) if (!isObj(state[k])) state[k] = {};
  if (!isInt(state.stop_epoch)) state.stop_epoch = 0;
  if (!isInt(state.seq)) state.seq = 0;
  const at = iso(now);
  if (!isObj(action) || type === "unknown") return { state, receipt: refuse("unknown_action", "unknown action"), events };

  // A3 (PROVISIONAL): receipts older than receipt_days become tombstones (fingerprint + time only). A late retry of a
  // tombstoned request is refused, never re-executed. Receipts of a still-active grant's start are kept.
  const horizon = now - L.receipt_days * 86400000;
  for (const [k, r] of Object.entries(state.receipts)) {
    if (!r || r.tombstone || !(Date.parse(r.at) < horizon)) continue;
    const g = r.receipt && r.receipt.grant_id && state.grants[r.receipt.grant_id];
    if (g && g.state === "active") continue;
    state.receipts[k] = { fp: r.fp, at: r.at, tombstone: true };
  }

  const rid = action.request_id;
  if (type !== "expire" && (typeof rid !== "string" || !RID_RE.test(rid))) return { state, receipt: refuse("request_id_required", "request_id (1..128 of A-Z a-z 0-9 . _ : -) is required"), events };
  const fp = fingerprint(action);
  if (rid && own(state.receipts, rid)) {
    const r = state.receipts[rid];
    if (r.fp !== fp) return { state, receipt: refuse("request_id_reused", "this request_id was already used for a different request"), events };
    if (r.tombstone) return { state, receipt: refuse("request_expired", "this request is older than the retry window; it was not executed again"), events };
    return { state, receipt: clone(r.receipt), events };
  }
  const actor = action.actor_ref === undefined ? (type === "expire" ? "system/cron" : "admin") : action.actor_ref;
  if (!ACTOR_CLASSES.includes(actor)) return { state, receipt: refuse("bad_actor", `actor_ref must be one of ${ACTOR_CLASSES.join(", ")}`), events };
  const done = (receipt) => {
    const rc = safeReceipt({ ...receipt, action: type, ...(rid ? { request_id: rid } : {}), at });
    if (rid) state.receipts[rid] = { fp, at, receipt: rc };
    return { state, receipt: clone(rc), events };
  };

  const endGrant = (g, reason, endedMs = now, extra = {}) => {
    g.state = "ended"; g.reason = reason; g.ended_at = iso(endedMs); g.recorded_at = at;
    events.push({ type: "grant-ended", event_id: "grant-ended:" + g.grant_id, grant_id: g.grant_id, connection_id: g.connection_id, generation: g.generation, reason, ended_at: g.ended_at, recorded_at: at, actor, ...extra });
  };
  const settle = (g) => {
    if (!g || g.state !== "active") return false;
    const row = own(state.rows, g.connection_id) ? state.rows[g.connection_id] : null;
    if (!row || row.deleted || g.generation !== row.generation) { endGrant(g, "revoked"); return true; }
    const endMs = effectiveEndMs(g, row.profile);
    if (!(now < endMs)) { endGrant(g, "expired", Number.isFinite(endMs) ? Math.min(endMs, now) : now); return true; }
    return false;
  };
  const gateRefusal = () => {
    if (state.feature_enabled !== true) return refuse("feature_disabled", "timed access is switched off");
    if (state.stop_active !== false) return refuse("stopped", "an emergency stop is active; resume first");
    return null;
  };

  let row = null, active = null;
  if (ROW_ACTIONS.has(type)) {
    if (!validConnectionId(action.id)) return done(refuse("bad_id", "id must be a 16-hex connection id"));
    row = own(state.rows, action.id) ? state.rows[action.id] : null;
    if (!row || row.deleted) return done(refuse("unknown_connection", "no such connection"));
    // M3: every row intent is generation-scoped (a legacy adapter supplies the current one inside its transaction)
    if (!isVer(action.generation, 1) || action.generation !== row.generation) return done(refuse("stale_generation", "generation is required and must match the current connection", { generation: row.generation }));
    active = activeGrantOf(state, action.id);
    if (settle(active)) active = null; // a due deadline settles BEFORE the later action (equal timestamps too)
  }
  const defTier = TIERS.includes(state.default_tier) ? state.default_tier : DEFAULT_TIER;

  switch (type) {
    case "start": {
      const gate = gateRefusal(); if (gate) return done(gate);
      if (action.base_rev !== row.policy_rev) return done(refuse("stale_policy", "the permanent policy changed since the request was made", { policy_rev: row.policy_rev }));
      if (action.stop_epoch !== state.stop_epoch) return done(refuse("stale_stop", "an emergency stop or switch change happened since the request was made", { stop_epoch: state.stop_epoch }));
      if (active) return done(refuse("active_grant", "this connection already has an active timed grant", { grant_id: active.grant_id, grant_rev: active.grant_rev, end_at: active.end_at }));
      // A6: only current-generation live grants of existing rows hold a slot
      const live = Object.values(state.grants).filter((g) => {
        const r = own(state.rows, g.connection_id) ? state.rows[g.connection_id] : null;
        return g.state === "active" && r && !r.deleted && r.generation === g.generation && now < effectiveEndMs(g, r.profile);
      }).length;
      if (live >= L.max_active) return done(refuse("too_many_grants", `at most ${L.max_active} timed grants at once`));
      const d = action.duration_minutes === undefined ? L.default_minutes : action.duration_minutes;
      // A1 (PROVISIONAL): out-of-policy duration is REJECTED, never silently clamped
      if (!isInt(d) || d < L.min_minutes || d > L.max_total_minutes) return done(refuse("bad_duration", `duration: ${L.min_minutes}..${L.max_total_minutes} whole minutes`));
      const v = validatePatch(action.patch, row.profile, { now });
      if (!v.ok) return done(refuse(v.code, v.error, v.field ? { field: v.field } : {}));
      const gid = `tg_${action.id}_${row.generation}_${state.seq + 1}`;
      if (own(state.grants, gid)) return done(refuse("corrupt_state", "grant id already in use; state not changed"));
      state.seq += 1;
      const g = {
        grant_id: gid, connection_id: action.id, generation: row.generation, grant_rev: 1,
        start_at: at, end_at: iso(now + d * MIN), stop_epoch: state.stop_epoch, base_policy_rev: row.policy_rev, patch: v.patch,
        before: { stored: row.stored, raw_base: clone(row.raw_base), normalized_base: clone(row.profile) },
        actor_ref: actor, request_id: rid, state: "active",
      };
      state.grants[gid] = g;
      const eff = iso(effectiveEndMs(g, row.profile));
      events.push({ type: "grant-started", event_id: "grant-started:" + gid, grant_id: gid, connection_id: g.connection_id, generation: g.generation, start_at: g.start_at, end_at: g.end_at, effective_end_at: eff, patch: clone(g.patch), actor, recorded_at: at });
      return done({ ok: true, grant_id: gid, grant_rev: 1, start_at: g.start_at, end_at: g.end_at, effective_end_at: eff });
    }
    case "extend": {
      const gate = gateRefusal(); if (gate) return done(gate);
      const g = own(state.grants, action.grant_id) ? state.grants[action.grant_id] : null;
      if (!g || g.connection_id !== action.id) return done(refuse("unknown_grant", "no such grant for this connection"));
      if (g.state !== "active") return done(refuse("not_active", "this grant has ended; start a new grant", { reason: g.reason, ended_at: g.ended_at }));
      // M3: the design's preconditions are REQUIRED, and the grant's captured versions must still be current
      if (action.base_rev !== row.policy_rev || g.base_policy_rev !== row.policy_rev) return done(refuse("stale_policy", "the permanent policy changed since the request was made", { policy_rev: row.policy_rev }));
      if (action.stop_epoch !== state.stop_epoch || g.stop_epoch !== state.stop_epoch) return done(refuse("stale_stop", "an emergency stop or switch change happened since the request was made", { stop_epoch: state.stop_epoch }));
      if (g.generation !== row.generation) return done(refuse("stale_generation", "the grant belongs to an earlier connection", { generation: row.generation }));
      if (action.grant_rev !== g.grant_rev) return done(refuse("stale_grant", "the grant changed since the request was made", { grant_rev: g.grant_rev, end_at: g.end_at }));
      const add = action.add_minutes;
      if (!isInt(add) || add < L.min_minutes || add > L.max_total_minutes) return done(refuse("bad_duration", `add_minutes: ${L.min_minutes}..${L.max_total_minutes} whole minutes`));
      const oldEnd = instant(g.end_at), startMs = instant(g.start_at);
      const cap = Math.min(startMs + L.max_total_minutes * MIN, row.profile.expires_at ? instant(row.profile.expires_at) : Infinity);
      const newEnd = Math.min(oldEnd + add * MIN, cap);
      // A2 (PROVISIONAL): already at the cap = successful no-op (changed:false, capped:true), same revision, no event
      if (!(newEnd > oldEnd)) return done({ ok: true, changed: false, capped: true, grant_id: g.grant_id, grant_rev: g.grant_rev, end_at: g.end_at, effective_end_at: iso(effectiveEndMs(g, row.profile)) });
      const old_end_at = g.end_at;
      g.end_at = iso(newEnd); g.grant_rev += 1;
      events.push({ type: "grant-extended", event_id: `grant-extended:${g.grant_id}:${g.grant_rev}`, grant_id: g.grant_id, connection_id: g.connection_id, generation: g.generation, grant_rev: g.grant_rev, old_end_at, new_end_at: g.end_at, actor, recorded_at: at });
      return done({ ok: true, changed: true, capped: newEnd < oldEnd + add * MIN, grant_id: g.grant_id, grant_rev: g.grant_rev, old_end_at, end_at: g.end_at, effective_end_at: iso(effectiveEndMs(g, row.profile)) });
    }
    case "end": {
      const g = own(state.grants, action.grant_id) ? state.grants[action.grant_id] : null;
      if (!g || g.connection_id !== action.id) return done(refuse("unknown_grant", "no such grant for this connection"));
      if (g.state !== "active") return done(refuse("not_active", "this grant has already ended", { reason: g.reason, ended_at: g.ended_at }));
      if (g.generation !== row.generation) return done(refuse("stale_generation", "the grant belongs to an earlier connection", { generation: row.generation })); // M3
      if (action.grant_rev !== g.grant_rev) return done(refuse("stale_grant", "the grant changed since the request was made", { grant_rev: g.grant_rev }));
      endGrant(g, "owner_ended");
      return done({ ok: true, grant_id: g.grant_id, reason: "owner_ended", ended_at: g.ended_at });
    }
    case "expire": {
      const g = own(state.grants, action.grant_id) ? state.grants[action.grant_id] : null;
      if (!g) return done(refuse("unknown_grant", "no such grant"));
      if (g.state !== "active") return done(refuse("not_active", "already ended", { reason: g.reason }));
      if (!settle(g)) return done(refuse("not_due", "the grant is not due yet", { end_at: g.end_at }));
      return done({ ok: true, grant_id: g.grant_id, reason: g.reason, ended_at: g.ended_at });
    }
    case "permanent_edit": {
      // optional version-aware guard: an expected row/policy revision is honoured, never silently overwritten
      if (action.expected_row_rev !== undefined && action.expected_row_rev !== row.row_rev) return done(refuse("stale_row", "the connection changed since the request was made", { row_rev: row.row_rev }));
      if (action.base_rev !== undefined && action.base_rev !== row.policy_rev) return done(refuse("stale_policy", "the permanent policy changed since the request was made", { policy_rev: row.policy_rev }));
      const m = mergeEdit(row, action.edit, defTier);
      if (m.error) return done(refuse(m.error, m.error === "untrusted_replace" ? "a full replacement needs a trusted server merge" : "edit must be {kind:\"owned\", fields} or {kind:\"replace\", raw, provenance}"));
      if (m.noop) return done({ ok: true, noop: true, permission: false, stored: false, policy_rev: row.policy_rev, row_rev: row.row_rev, ...(active ? { kept_grant: active.grant_id } : {}) });
      const changed = changedFields(row.profile, m.profile);
      const permission = permView(m.profile) !== permView(row.profile);
      const rawChanged = stable(m.raw) !== stable(row.raw_base) || m.stored !== row.stored;
      let ended = null;
      if (permission && active) { endGrant(active, "permanent_edit", now, { changed_fields: changed }); ended = active.grant_id; } // A7: typed change on the terminal event
      if (permission) row.policy_rev += 1;
      if (permission || rawChanged) row.row_rev += 1;
      row.stored = m.stored; row.raw_base = m.raw; row.profile = m.profile;
      if (permission || rawChanged) events.push({ type: "row-edited", connection_id: action.id, generation: row.generation, permission, changed_fields: changed, policy_rev: row.policy_rev, row_rev: row.row_rev, actor, recorded_at: at, ...(m.replace ? { full_replace: true } : {}) });
      return done({ ok: true, permission, changed_fields: changed, stored: row.stored, policy_rev: row.policy_rev, row_rev: row.row_rev, ...(ended ? { ended_grant: ended } : {}), ...(active && !permission ? { kept_grant: active.grant_id } : {}) });
    }
    case "reset": {
      // M4 / A4: only a trusted reset result: an optional kept OAuth label (resetRow keeps a live sign-in listed at
      // the default tier). No caller-owned replacement profile. The generation always advances.
      if (action.keep_label !== undefined && (typeof action.keep_label !== "string" || !action.keep_label.startsWith("OAuth: ") || action.keep_label.length > 120)) return done(refuse("bad_reset", "keep_label must be the OAuth row's own label"));
      if (own(action, "profile")) return done(refuse("bad_reset", "reset takes no profile; it returns the connection to the default"));
      let ended = null;
      if (active) { endGrant(active, "reset"); ended = active.grant_id; }
      const raw = action.keep_label ? { tier: defTier, label: action.keep_label } : null;
      Object.assign(row, { generation: row.generation + 1, policy_rev: row.policy_rev + 1, row_rev: row.row_rev + 1, stored: !!raw, raw_base: raw, profile: normalizeProfile(raw || {}, defTier) });
      events.push({ type: "row-reset", connection_id: action.id, generation: row.generation, actor, recorded_at: at });
      return done({ ok: true, generation: row.generation, ...(ended ? { ended_grant: ended } : {}) });
    }
    case "delete":
    case "revoke": {
      const reason = type === "revoke" ? "revoked" : "deleted";
      let ended = null;
      if (active) { endGrant(active, reason); ended = active.grant_id; }
      state.rows[action.id] = { generation: row.generation + 1, deleted: true }; // A5: tombstone; only explicit adoption may reuse it (later step)
      events.push({ type: "row-" + reason, connection_id: action.id, generation: row.generation + 1, actor, recorded_at: at });
      return done({ ok: true, ...(ended ? { ended_grant: ended } : {}) });
    }
    case "stop":
    case "disable_feature": {
      const isStop = type === "stop";
      if (isStop && state.stop_active === true) return done(refuse("already_stopped", "an emergency stop is already active"));
      if (!isStop && state.feature_enabled === false) return done(refuse("already_disabled", "timed access is already switched off"));
      const reason = isStop ? "emergency_stop" : "feature_disabled";
      const ended = [];
      for (const g of Object.values(state.grants).sort((a, b) => a.grant_id.localeCompare(b.grant_id))) {
        if (g.state !== "active") continue;
        if (!settle(g)) endGrant(g, reason); // A10: a due grant is recorded `expired` (deadline wins); Stop still applies
        ended.push(g.grant_id);
      }
      if (isStop) state.stop_active = true; else state.feature_enabled = false;
      state.stop_epoch += 1; // the timed-access fence: never decremented
      return done({ ok: true, stop_epoch: state.stop_epoch, stop_active: state.stop_active, feature_enabled: state.feature_enabled, ended });
    }
    case "resume":
    case "enable_feature": {
      // A8 / M2: explicit; advances the fence again (anything prepared before is stale); never reissues a grant.
      // Baseline enablement / resume membership stays with the permanent writer.
      const isResume = type === "resume";
      if (isResume && state.stop_active !== true) return done(refuse("not_stopped", "no emergency stop is active"));
      if (!isResume && state.feature_enabled === true) return done(refuse("already_enabled", "timed access is already switched on"));
      if (isResume) state.stop_active = false; else state.feature_enabled = true;
      state.stop_epoch += 1;
      return done({ ok: true, stop_epoch: state.stop_epoch, stop_active: state.stop_active, feature_enabled: state.feature_enabled });
    }
  }
  return done(refuse("unknown_action", "unknown action"));
}
