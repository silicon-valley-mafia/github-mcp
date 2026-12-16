// Timed access - step 2 of gaOA01 2026-12-16-timed-bulk-design.md (sections 2, 3, 8.2): the PURE model.
// No fetch, no env, no KV, no Date.now(): the clock is always injected as `now` (ms since epoch). Nothing imports this
// module yet (no route, no live behaviour change). Every function returns new values and never mutates its input.
//
//   validatePatch(patch, base, {now})      V1 scope: raise tier / add explicit repos to a restricted list / raise App risk
//   applyPatch(base, patch)                the elevated normalized profile (no validation)
//   timedDecision(base, grant, ctx)        {profile, elevated, reason, effective_end_at}; effectiveProfile = .profile
//   applyTimed(state, action, {now, limits}) -> {state, receipt, events}
//
// State (one document; the later PolicyBook stores the same records in SQLite):
//   { stop_epoch, seq, rows: { [connection_id]: Row }, grants: { [grant_id]: Grant }, receipts: { [request_id]: {fp, receipt} } }
//   Row   = { generation, policy_rev, row_rev, stored, raw_base, profile (normalized), deleted? }
//   Grant = { grant_id, connection_id, generation, grant_rev, start_at, end_at, stop_epoch, base_policy_rev, patch,
//             before: { stored, raw_base, normalized_base }, actor_ref, request_id, state, ended_at?, recorded_at?, reason? }
import { normalizeProfile, TIERS, DEFAULT_TIER, glob } from "./profiles.js";

export const DEFAULT_LIMITS = Object.freeze({ default_minutes: 60, min_minutes: 1, max_total_minutes: 1440, ceiling_minutes: 10080, max_active: 20, hard_max_active: 50 });
export const TERMINAL_REASONS = Object.freeze(["expired", "owner_ended", "permanent_edit", "reset", "deleted", "revoked", "emergency_stop", "feature_disabled"]);
export const PATCH_KEYS = Object.freeze(["tier", "add_repos", "full_app_max_risk"]);
export const ADD_REPOS_MAX = 50;
const MIN = 60000;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// Fields a grant can never touch (reported with a specific code so the page can explain why).
const REFUSED_FIELDS = {
  expires_at: "connection_end_date", oauth_idle_days: "oauth_idle", enabled: "enable_row",
  token_access: "credentials", token_choice: "credentials", extra_tokens: "credentials", token: "credentials", tokens: "credentials",
};

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isInt = (v) => Number.isInteger(v);
const iso = (ms) => new Date(ms).toISOString();
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const tierRank = (t) => TIERS.indexOf(t);
function stable(v) {
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
  if (isObj(v)) return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
// A deadline that is not a finite instant is treated as "already passed" (never as "no deadline").
const instant = (s) => (typeof s === "string" && s ? Date.parse(s) : NaN);
const unexpired = (profile, now) => !profile.expires_at || instant(profile.expires_at) > now;

// ---------- limits ----------
// Owner-adjustable values; the bounds themselves (ceiling, hard max) are invariants of the code.
export function resolveLimits(limits = {}) {
  const l = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(DEFAULT_LIMITS)) if (limits && isInt(limits[k]) && limits[k] > 0) l[k] = limits[k];
  l.ceiling_minutes = Math.min(l.ceiling_minutes, DEFAULT_LIMITS.ceiling_minutes);
  l.hard_max_active = Math.min(l.hard_max_active, DEFAULT_LIMITS.hard_max_active);
  l.max_total_minutes = Math.min(l.max_total_minutes, l.ceiling_minutes);
  l.max_active = Math.min(l.max_active, l.hard_max_active);
  l.min_minutes = Math.min(l.min_minutes, l.max_total_minutes);
  l.default_minutes = Math.min(Math.max(l.default_minutes, l.min_minutes), l.max_total_minutes);
  return l;
}

// ---------- patch (V1 scope) ----------
const no = (code, error, field) => ({ ok: false, code, error, ...(field ? { field } : {}) });
export function validatePatch(patch, base, { now } = {}) {
  if (!isObj(patch)) return no("bad_patch", "patch must be an object");
  const keys = Object.keys(patch);
  if (!keys.length) return no("empty_patch", "patch changes nothing");
  for (const k of keys) {
    if (k in REFUSED_FIELDS) return no(REFUSED_FIELDS[k], `a timed grant cannot change ${k}`, k);
    if (!PATCH_KEYS.includes(k)) return no("not_allowed", `a timed grant can only ${PATCH_KEYS.join(", ")}; not ${k}`, k);
  }
  if (!isObj(base)) return no("bad_base", "no baseline profile");
  const b = normalizeProfile(base, TIERS.includes(base.tier) ? base.tier : DEFAULT_TIER);
  if (!b.enabled) return no("row_disabled", "a timed grant cannot switch on a disabled connection");
  if (now !== undefined && (!Number.isFinite(now) || !unexpired(b, now))) return no("row_expired", "the connection has expired; a timed grant cannot extend it");
  const out = {};
  if ("tier" in patch) {
    if (!TIERS.includes(patch.tier)) return no("bad_tier", `tier must be one of ${TIERS.join(", ")}`, "tier");
    if (tierRank(patch.tier) <= tierRank(b.tier)) return no("not_a_raise", `tier ${patch.tier} is not above ${b.tier}`, "tier");
    out.tier = patch.tier;
  }
  if ("add_repos" in patch) {
    const a = patch.add_repos;
    if (!Array.isArray(a) || !a.length || a.length > ADD_REPOS_MAX) return no("bad_repos", `add_repos: 1..${ADD_REPOS_MAX} owner/repo names`, "add_repos");
    if (!b.repos.length) return no("not_restricted", "the connection already reaches every repository; nothing to add", "add_repos");
    const seen = new Set(), add = [];
    for (const r of a) {
      if (typeof r !== "string" || !REPO_RE.test(r)) return no("bad_repo", `explicit owner/repo only (no wildcards): ${String(r).slice(0, 80)}`, "add_repos");
      const lc = r.toLowerCase();
      if (seen.has(lc)) return no("duplicate_repo", `listed twice: ${r}`, "add_repos");
      if (b.repos.some((p) => glob(p.toLowerCase(), lc))) return no("already_allowed", `already allowed: ${r}`, "add_repos");
      seen.add(lc); add.push(r);
    }
    out.add_repos = add;
  }
  if ("full_app_max_risk" in patch) {
    const r = patch.full_app_max_risk;
    if (!isInt(r) || r < 1 || r > 5) return no("bad_risk", "full_app_max_risk: 1..5", "full_app_max_risk");
    if (!isObj(b.full_app)) return no("app_off", "App commands are off for this connection; a timed grant cannot switch them on", "full_app_max_risk");
    if (r <= b.full_app.max_risk) return no("not_a_raise", `App risk ${r} is not above ${b.full_app.max_risk}`, "full_app_max_risk");
    out.full_app_max_risk = r;
  }
  return { ok: true, patch: out };
}

export function applyPatch(base, patch) {
  const b = normalizeProfile(base, base.tier);
  const p = {};
  if (patch.tier) p.tier = patch.tier;
  if (patch.add_repos) p.repos = [...b.repos, ...patch.add_repos];
  if (patch.full_app_max_risk) p.full_app = { ...b.full_app, max_risk: patch.full_app_max_risk }; // allow/deny kept
  return normalizeProfile({ ...b, ...p }, b.tier);
}

// ---------- effective profile (call-time decision; zero writes) ----------
export function effectiveEndMs(grant, base) {
  const end = instant(grant && grant.end_at);
  const exp = base && base.expires_at ? instant(base.expires_at) : Infinity;
  return Math.min(end, Number.isNaN(exp) ? -Infinity : exp);
}
export function timedDecision(base, grant, ctx = {}) {
  const baseOnly = (reason) => ({ profile: base, elevated: false, reason });
  try {
    const { now, stop_epoch, generation, policy_rev, connection_id } = ctx;
    if (!grant) return baseOnly("no_grant");
    if (!isObj(base) || !isObj(grant)) return baseOnly("invalid");
    if (!Number.isFinite(now)) return baseOnly("bad_clock");
    if (grant.state !== "active") return baseOnly("not_active");
    if (connection_id !== undefined && grant.connection_id !== connection_id) return baseOnly("other_connection");
    if (!isInt(grant.generation) || grant.generation !== generation) return baseOnly("generation");
    if (!isInt(grant.stop_epoch) || grant.stop_epoch !== stop_epoch) return baseOnly("stop_epoch");
    if (!isInt(grant.base_policy_rev) || grant.base_policy_rev !== policy_rev) return baseOnly("policy_rev");
    if (!isInt(grant.grant_rev) || grant.grant_rev < 1) return baseOnly("grant_rev");
    if (base.enabled !== true) return baseOnly("disabled");
    if (!unexpired(base, now)) return baseOnly("connection_expired");
    const start = instant(grant.start_at), endMs = effectiveEndMs(grant, base);
    if (!Number.isFinite(start) || Number.isNaN(endMs) || !(start <= now)) return baseOnly("not_started");
    if (!(now < endMs)) return baseOnly("ended");
    const v = validatePatch(grant.patch, base, { now });
    if (!v.ok) return baseOnly("bad_patch:" + v.code);
    return { profile: applyPatch(base, v.patch), elevated: true, reason: "active", effective_end_at: iso(endMs) };
  } catch {
    return baseOnly("invalid");
  }
}
export function effectiveProfile(baseNormalized, grant, ctx = {}) { return timedDecision(baseNormalized, grant, ctx).profile; }

// ---------- state ----------
export function emptyState() { return { stop_epoch: 0, seq: 0, rows: {}, grants: {}, receipts: {} }; }
export function rowFrom(raw, { generation = 1, default_tier = DEFAULT_TIER } = {}) {
  const stored = isObj(raw);
  return { generation, policy_rev: 1, row_rev: 1, stored, raw_base: stored ? clone(raw) : null, profile: normalizeProfile(stored ? raw : {}, TIERS.includes(default_tier) ? default_tier : DEFAULT_TIER) };
}
export function activeGrantOf(state, id) {
  const row = state.rows[id];
  if (!row) return null;
  return Object.values(state.grants).find((g) => g.connection_id === id && g.generation === row.generation && g.state === "active") || null;
}
// "permission view" = everything but the cosmetic label: a change here is a deliberate permission edit.
const permView = (p) => { const { label, ...rest } = p; return stable(rest); };

// ---------- reducer ----------
const ROW_ACTIONS = new Set(["start", "extend", "end", "permanent_edit", "reset", "delete", "revoke"]);
export function applyTimed(stateIn, action, { now, limits } = {}) {
  const L = resolveLimits(limits);
  const state = clone(stateIn && isObj(stateIn) ? stateIn : emptyState());
  for (const k of ["rows", "grants", "receipts"]) if (!isObj(state[k])) state[k] = {};
  if (!isInt(state.stop_epoch)) state.stop_epoch = 0;
  if (!isInt(state.seq)) state.seq = 0;
  const events = [];
  const at = Number.isFinite(now) ? iso(now) : null;
  const refuse = (code, error, extra = {}) => ({ ok: false, action: action && action.type, code, error, ...extra });
  if (!at) return { state: clone(stateIn), receipt: refuse("bad_clock", "now must be a finite ms timestamp"), events };
  if (!isObj(action) || typeof action.type !== "string") return { state, receipt: refuse("bad_action", "action must be {type, ...}"), events };
  const type = action.type;

  // Idempotency: one receipt per request_id. Same body again -> the SAME receipt, no change, no events.
  const rid = action.request_id;
  const needsRid = type !== "expire";
  if (needsRid && (typeof rid !== "string" || !rid || rid.length > 200)) return { state, receipt: refuse("request_id_required", "request_id (string) is required"), events };
  const fp = stable(action);
  if (rid && state.receipts[rid]) {
    const r = state.receipts[rid];
    if (r.fp === fp) return { state, receipt: clone(r.receipt), events };
    return { state, receipt: refuse("request_id_reused", "this request_id was already used for a different request"), events };
  }
  const done = (receipt) => {
    const rc = { ...receipt, action: type, ...(rid ? { request_id: rid } : {}), at };
    if (rid) state.receipts[rid] = { fp, receipt: rc };
    return { state, receipt: clone(rc), events };
  };

  const endGrant = (g, reason, endedMs = now) => {
    g.state = "ended"; g.reason = reason; g.ended_at = iso(endedMs); g.recorded_at = at;
    events.push({ type: "grant-ended", event_id: "grant-ended:" + g.grant_id, grant_id: g.grant_id, connection_id: g.connection_id, generation: g.generation, reason, ended_at: g.ended_at, recorded_at: at });
  };
  // A due deadline settles BEFORE any later administrative action (also at equal timestamps).
  const settle = (g) => {
    if (!g || g.state !== "active") return false;
    const row = state.rows[g.connection_id];
    const endMs = effectiveEndMs(g, row && row.profile);
    if (!row || row.deleted || g.generation !== row.generation) { endGrant(g, "revoked"); return true; }
    if (!(now < endMs)) { endGrant(g, "expired", Number.isFinite(endMs) ? Math.min(endMs, now) : now); return true; }
    return false;
  };

  let row = null, active = null;
  if (ROW_ACTIONS.has(type)) {
    row = state.rows[action.id];
    if (!row || row.deleted) return done(refuse("unknown_connection", "no such connection"));
    if (action.generation !== undefined && action.generation !== row.generation) return done(refuse("stale_generation", "this connection was replaced (reset/deleted) since the request was made", { generation: row.generation }));
    active = activeGrantOf(state, action.id);
    if (settle(active)) active = null;
  }

  switch (type) {
    case "start": {
      if (action.generation !== row.generation) return done(refuse("stale_generation", "generation is required and must match", { generation: row.generation }));
      if (action.base_rev !== row.policy_rev) return done(refuse("stale_policy", "the permanent policy changed since the request was made", { policy_rev: row.policy_rev }));
      if (action.stop_epoch !== state.stop_epoch) return done(refuse("stale_stop", "an emergency stop happened since the request was made", { stop_epoch: state.stop_epoch }));
      if (active) return done(refuse("active_grant", "this connection already has an active timed grant", { grant_id: active.grant_id, grant_rev: active.grant_rev, end_at: active.end_at }));
      const live = Object.values(state.grants).filter((g) => g.state === "active" && now < effectiveEndMs(g, (state.rows[g.connection_id] || {}).profile)).length;
      if (live >= L.max_active) return done(refuse("too_many_grants", `at most ${L.max_active} timed grants at once`));
      const d = action.duration_minutes === undefined ? L.default_minutes : action.duration_minutes;
      if (!isInt(d) || d < L.min_minutes || d > L.max_total_minutes) return done(refuse("bad_duration", `duration: ${L.min_minutes}..${L.max_total_minutes} whole minutes`));
      if (!unexpired(row.profile, now)) return done(refuse("row_expired", "the connection has expired"));
      const v = validatePatch(action.patch, row.profile, { now });
      if (!v.ok) return done(refuse(v.code, v.error, v.field ? { field: v.field } : {}));
      state.seq += 1;
      const g = {
        grant_id: `tg_${action.id}_${row.generation}_${state.seq}`, connection_id: action.id, generation: row.generation, grant_rev: 1,
        start_at: at, end_at: iso(now + d * MIN), stop_epoch: state.stop_epoch, base_policy_rev: row.policy_rev, patch: v.patch,
        before: { stored: row.stored, raw_base: clone(row.raw_base), normalized_base: clone(row.profile) },
        actor_ref: typeof action.actor_ref === "string" ? action.actor_ref.slice(0, 80) : "admin", request_id: rid, state: "active",
      };
      state.grants[g.grant_id] = g;
      const eff = iso(effectiveEndMs(g, row.profile));
      events.push({ type: "grant-started", event_id: "grant-started:" + g.grant_id, grant_id: g.grant_id, connection_id: g.connection_id, generation: g.generation, start_at: g.start_at, end_at: g.end_at, effective_end_at: eff, patch: clone(g.patch) });
      return done({ ok: true, grant_id: g.grant_id, grant_rev: 1, start_at: g.start_at, end_at: g.end_at, effective_end_at: eff });
    }
    case "extend": {
      const g = state.grants[action.grant_id];
      if (!g || g.connection_id !== action.id) return done(refuse("unknown_grant", "no such grant for this connection"));
      if (g.state !== "active") return done(refuse("not_active", "this grant has ended; start a new grant", { reason: g.reason, ended_at: g.ended_at }));
      if (action.grant_rev !== g.grant_rev) return done(refuse("stale_grant", "the grant changed since the request was made", { grant_rev: g.grant_rev, end_at: g.end_at }));
      if (action.stop_epoch !== undefined && action.stop_epoch !== state.stop_epoch) return done(refuse("stale_stop", "an emergency stop happened since the request was made"));
      if (action.base_rev !== undefined && action.base_rev !== row.policy_rev) return done(refuse("stale_policy", "the permanent policy changed since the request was made"));
      const add = action.add_minutes;
      if (!isInt(add) || add < L.min_minutes || add > L.max_total_minutes) return done(refuse("bad_duration", `add_minutes: ${L.min_minutes}..${L.max_total_minutes} whole minutes`));
      const oldEnd = instant(g.end_at), startMs = instant(g.start_at);
      const cap = Math.min(startMs + L.max_total_minutes * MIN, row.profile.expires_at ? instant(row.profile.expires_at) : Infinity);
      const newEnd = Math.min(oldEnd + add * MIN, cap);
      if (!(newEnd > oldEnd)) return done({ ok: true, changed: false, capped: true, grant_id: g.grant_id, grant_rev: g.grant_rev, end_at: g.end_at, effective_end_at: iso(effectiveEndMs(g, row.profile)) });
      const old_end_at = g.end_at;
      g.end_at = iso(newEnd); g.grant_rev += 1;
      events.push({ type: "grant-extended", event_id: `grant-extended:${g.grant_id}:${g.grant_rev}`, grant_id: g.grant_id, connection_id: g.connection_id, generation: g.generation, old_end_at, new_end_at: g.end_at });
      return done({ ok: true, changed: true, capped: newEnd < oldEnd + add * MIN, grant_id: g.grant_id, grant_rev: g.grant_rev, old_end_at, end_at: g.end_at, effective_end_at: iso(effectiveEndMs(g, row.profile)) });
    }
    case "end": {
      const g = state.grants[action.grant_id];
      if (!g || g.connection_id !== action.id) return done(refuse("unknown_grant", "no such grant for this connection"));
      if (g.state !== "active") return done(refuse("not_active", "this grant has already ended", { reason: g.reason, ended_at: g.ended_at }));
      if (action.grant_rev !== g.grant_rev) return done(refuse("stale_grant", "the grant changed since the request was made", { grant_rev: g.grant_rev }));
      endGrant(g, "owner_ended");
      return done({ ok: true, grant_id: g.grant_id, reason: "owner_ended", ended_at: g.ended_at });
    }
    case "expire": { // reconciliation by grant id (cron / next admin mutation); no request_id needed
      const g = state.grants[action.grant_id];
      if (!g) return done(refuse("unknown_grant", "no such grant"));
      if (g.state !== "active") return done(refuse("not_active", "already ended", { reason: g.reason }));
      if (!settle(g)) return done(refuse("not_due", "the grant is not due yet", { end_at: g.end_at }));
      return done({ ok: true, grant_id: g.grant_id, reason: g.reason, ended_at: g.ended_at });
    }
    case "permanent_edit": {
      if (!isObj(action.profile)) return done(refuse("bad_profile", "profile (object) is required"));
      const next = normalizeProfile(action.profile, row.profile.tier);
      const permission = permView(next) !== permView(row.profile);
      const rawChanged = !row.stored || stable(action.profile) !== stable(row.raw_base);
      let ended = null;
      if (permission && active) { endGrant(active, "permanent_edit"); ended = active.grant_id; } // ends BEFORE the edit
      if (permission) row.policy_rev += 1;
      if (permission || rawChanged) row.row_rev += 1;
      row.stored = true; row.raw_base = clone(action.profile); row.profile = next;
      if (permission || rawChanged) events.push({ type: "row-edited", connection_id: action.id, generation: row.generation, permission, policy_rev: row.policy_rev, row_rev: row.row_rev });
      return done({ ok: true, permission, policy_rev: row.policy_rev, row_rev: row.row_rev, ...(ended ? { ended_grant: ended } : {}), ...(active && !permission ? { kept_grant: active.grant_id } : {}) });
    }
    case "reset": {
      let ended = null;
      if (active) { endGrant(active, "reset"); ended = active.grant_id; }
      const raw = isObj(action.profile) ? action.profile : null; // e.g. resetRow's labelled default for a live OAuth row
      const def = TIERS.includes(action.default_tier) ? action.default_tier : DEFAULT_TIER;
      Object.assign(row, { generation: row.generation + 1, policy_rev: row.policy_rev + 1, row_rev: row.row_rev + 1, stored: !!raw, raw_base: clone(raw), profile: normalizeProfile(raw || {}, def) });
      events.push({ type: "row-reset", connection_id: action.id, generation: row.generation });
      return done({ ok: true, generation: row.generation, ...(ended ? { ended_grant: ended } : {}) });
    }
    case "delete":
    case "revoke": {
      const reason = type === "revoke" ? "revoked" : "deleted";
      let ended = null;
      if (active) { endGrant(active, reason); ended = active.grant_id; }
      state.rows[action.id] = { generation: row.generation + 1, deleted: true }; // tombstone: an old timer/undo cannot attach
      events.push({ type: "row-" + reason, connection_id: action.id, generation: row.generation + 1 });
      return done({ ok: true, ...(ended ? { ended_grant: ended } : {}) });
    }
    case "stop":
    case "disable_feature": {
      const reason = type === "stop" ? "emergency_stop" : "feature_disabled";
      const ended = [];
      for (const g of Object.values(state.grants).sort((a, b) => a.grant_id.localeCompare(b.grant_id))) {
        if (g.state !== "active") continue;
        if (!settle(g)) endGrant(g, reason);
        ended.push(g.grant_id);
      }
      if (type === "stop") state.stop_epoch += 1; // monotonic: Resume never lowers it
      return done({ ok: true, stop_epoch: state.stop_epoch, ended });
    }
    default:
      return done(refuse("unknown_action", "unknown action " + String(type).slice(0, 40)));
  }
}
