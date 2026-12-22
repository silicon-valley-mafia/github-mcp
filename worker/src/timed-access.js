// Timed access - step 2 of gaOA01 2026-12-16-timed-bulk-design.md (sections 2, 3, 8.2): the PURE model.
// No fetch, no env, no KV, no Date.now(): the clock is always injected as `now` (ms since epoch). Nothing imports this
// module yet (no route, no live behaviour change). Every function returns new values and never mutates its input.
//
// Round A (gaOA01 PR #437 review M1-M5):
//   M1 admission needs a validated connection identity + a valid current grant record, read from ONE snapshot: admit().
//   M2 Stop and feature-off are explicit, persistent gates (stop_active / feature_enabled), not just an epoch bump.
//      Resume / feature-on are explicit, advance the epoch again (never decrement), and never reissue a grant.
//   M3 extend / end / lifecycle intents REQUIRE generation (+ base_rev / stop_epoch where the design says so).
//   M4 permanent edits are TYPED and merge only classic-owned fields into the current raw record.
//   M5 receipts keep only safe result metadata + a bounded, non-reversible fingerprint of the request; never the body.
// Round B (M6-M10):
//   M6 every emitted change has a stable, distinct event_id (row changes also a history_id), before/after versions,
//      operation_id, trusted actor/source and the UTC recording time; terminal events keep effective and recorded time.
//   M7 live grants are indexed (active_ids, bounded by hard_max_active records). Stop / feature-off end only LIVE
//      grants; overdue or orphaned records are settled by the bounded `reconcile` step (20 per pass, max 50).
//   M8 set-like permission lists (repos, tools, write branches, API rules - matched with any-of glob, case-insensitive)
//      are compared by meaning: a reorder / case change / duplicate is not a permission edit (row_rev still moves).
//   M9 a provisional `not_due` is never cached; at/after the deadline the recorded terminal outcome is returned.
//   M10 initialisation (emptyState) is separate from loading (loadState validates); damaged state is refused unchanged,
//      ids / counters / timestamps are validated, an unrepresentable clock is `bad_clock`, never a throw.
//
// Step 2b (owner answers 2026-12-17, handoff/bridge/briefs/2026-12-17-timed-access-owner-answers.md):
//   Q1 duration: default 60 min, NO maximum by default (max_total_minutes null = unlimited; an "until I end it" grant
//      has end_at null). A max the owner configures still applies. No hard duration ceiling in code.
//   Q6 limits: max_active 20 and bulk_rows 50 are settings; the code ceilings are far higher (LIMIT_CEILINGS).
//   Q2 scope (piece 2b-2): ANY permission field may be raised temporarily (RAISE_RULES below define "raise" per field). Ending a
//      grant reveals the current permanent base (the before-image is the truth; nothing is copied back).
//      expires_at may be extended temporarily; the grant still ends at the EARLIER of its own end and that raised
//      expiry. Credential visibility may be raised by NAME/policy only; the model never carries a token value.
//      Out of scope (invariants): switching on a disabled row, global locks / kill switches, label / listing
//      (not permissions), reviving an already-expired connection (no resurrection).
//      Each raised field records its permanent value: before.normalized_base[field] (the before-image) and the
//      grant-started event's `raised` list [{field, from, to}]. End / Stop / expiry / reset revert exactly those fields
//      (admission without the grant = the permanent row). A permanent edit of a permission while the grant runs
//      ENDS the grant (owner Q3), so the edited value is the one that remains: the edit is the new revert target.
//
// State (one document; the later PolicyBook stores the same records in SQLite):
//   { stop_epoch, stop_active, feature_enabled, default_tier, seq, rows, grants, active_ids, receipts }
//   Row   = { generation, policy_rev, row_rev, stored, raw_base, profile (normalized) } | { generation, deleted: true }
//   Grant = { grant_id, connection_id, generation, grant_rev, start_at, end_at, stop_epoch, base_policy_rev, patch,
//             before: { stored, policy_rev, row_rev, normalized_base }, terms_hash, actor_ref, request_id, state, ended_at?,
//             recorded_at?, reason? }
//   Piece 2b-4 (gaOA01 PR #439 blockers 2 and 5):
//   - before.normalized_base holds ONLY the validated permission fields (classic schema minus presentation); the raw
//     row (opaque / unknown / possibly credential-bearing extensions) stays on the permanent revision and is
//     referenced by (policy_rev, row_rev), never copied into a grant, receipt or event.
//   - terms_hash binds the approved canonical patch to the grant revision (id, generation, grant_rev, stop epoch,
//     base policy revision, start, end). Admission elevates only when the stored patch IS the canonical form of
//     itself and its hash matches; any other patch - even a legal raise - gives the permanent profile. The hash is
//     keyed by the shadow adapter when configured; legacy checksums are shadow-only.
//   active_ids = grant ids whose record is still `active` (live, overdue or orphaned) - the only grants Stop looks at.
import { normalizeProfile, TIERS, DEFAULT_TIER, glob, parseIdleDays, parseWorkflowWrites, parseExtraTokens, parseTokenChoice, parseTokenAccess, tokenAccessProblem } from "./profiles.js";
// R4: classic's own App-policy parser (pure; profiles.js already depends on it)
import { parseFullAppPolicy } from "./full-app.js";

// Owner settings (admin page) with their defaults. max_total_minutes null = no maximum (owner Q1).
export const DEFAULT_LIMITS = Object.freeze({
  default_minutes: 60, min_minutes: 1, max_total_minutes: null,
  max_active: 20, // live grants at once (owner Q6 default)
  hard_max_active: 50, // active records incl. overdue ones awaiting reconcile (keeps Stop bounded; owner Q6 "20/50")
  add_repos_max: 50, // repositories one grant may add with add_repos (owner Q6 rule: default 50, ceiling 1000)
  bulk_rows: 50, // rows per bulk change (owner Q6 default; the bulk action itself is a later step)
  receipt_days: 7, // retry / undo window, 1..30 days (owner Q6: "undo 7 days as proposed"); then a tombstone
  history_days: 30, // ended rows and post-retry tombstone retention
  reconcile_batch: 20, // M7: overdue settlements per reconcile pass
});
// Code ceilings: settings are clamped to these, never beyond. Deliberately far above the defaults (owner Q6:
// no 50 ceiling while developing). There is NO duration ceiling (owner Q1).
export const LIMIT_CEILINGS = Object.freeze({ ADD_REPOS_CEILING: 1000, MAX_ACTIVE_CEILING: 1000, HARD_MAX_ACTIVE_CEILING: 1000, BULK_ROWS_CEILING: 1000, RECEIPT_DAYS_CEILING: 30, HISTORY_DAYS_CEILING:365, RECONCILE_BATCH_CEILING: 1000 });
const RECEIPT_DAYS_MAX = LIMIT_CEILINGS.RECEIPT_DAYS_CEILING, RECONCILE_MAX = LIMIT_CEILINGS.RECONCILE_BATCH_CEILING;
export const TERMINAL_REASONS = Object.freeze(["expired", "owner_ended", "permanent_edit", "reset", "deleted", "revoked", "emergency_stop", "feature_disabled"]);
// Owner Q2: every permission field of the classic schema may be raised (enabled / label / listing are not).
export const RAISABLE = Object.freeze(["tier", "expires_at", "allow_tools", "deny_tools", "repos", "write_branches", "deny_paths", "api_rules", "calls_per_minute",
  "oauth_idle_days", "workflow_writes", "extra_tokens", "token_choice", "token_access", "full_app", "copy_needs_workflows"]);
export const PATCH_ALIASES = Object.freeze(["add_repos", "full_app_max_risk"]); // step-2 shorthands, converted to repos / full_app
export const PATCH_KEYS = Object.freeze([...RAISABLE, ...PATCH_ALIASES]);

export const ACTOR_CLASSES = Object.freeze(["admin", "system/cron", "import", "restore"]); // M5: trusted classes, no free text
export const ACTIONS = Object.freeze(["start", "extend", "end", "expire", "reconcile", "permanent_edit", "reset", "delete", "revoke", "stop", "resume", "disable_feature", "enable_feature"]);
// R4: the classic editor's schema, pinned explicitly (worker/src/admin.js connection form, rf()). NOT derived from
// normalizeProfile: a field a future normalizer adds is not classic-owned until it is added here on purpose.
export const CLASSIC_OWNED = Object.freeze(["tier", "enabled", "label", "expires_at", "allow_tools", "deny_tools", "repos", "write_branches", "deny_paths", "api_rules",
  "listing", "calls_per_minute", "oauth_idle_days", "workflow_writes", "extra_tokens", "token_choice", "token_access", "full_app", "copy_needs_workflows"]);
// R4: owned-input validators, the same rules classic applies before normalizing (admin.js /admin/api/connection).
// A value they refuse is refused here too (never silently normalized to a default).
const OWNED_VALIDATORS = {
  tier: (v) => v === undefined || TIERS.includes(v),
  // 2b-7: ONLY null (no expiry) or a parseable date string; false, 0, "", numbers, booleans, objects, arrays refused
  expires_at: (v) => validExpiry(v),
  oauth_idle_days: (v) => parseIdleDays(v) !== undefined,
  workflow_writes: (v) => parseWorkflowWrites(v) !== undefined,
  extra_tokens: (v) => parseExtraTokens(v) !== undefined,
  token_choice: (v) => parseTokenChoice(v) !== undefined,
  token_access: (v) => parseTokenAccess(v) !== undefined,
  full_app: (v) => parseFullAppPolicy(v) !== undefined,
};
// M8: lists enforcement matches with "any entry matches" (glob, case-insensitive): order, case and duplicates don't
// change meaning. deny_paths is NOT here (sent to the runner as an ordered list; equivalence not proven).
export const SET_LIKE = Object.freeze(["repos", "allow_tools", "deny_tools", "write_branches", "api_rules"]);
const FULL_APP_OWNED = ["max_risk", "allow", "deny", "tokens"];
// technical input bounds for list values (payload sanity, not a scope limit)
export const PATCH_LIST_MAX = 1000, PATCH_ENTRY_MAX = 200, PATCH_PAYLOAD_MAX = 100000; // entries a raised list may ADD to the permanent one; chars per entry
const REPO_NAME_MAX = 140;
const MIN = 60000;
const MAX_MS = 8.64e15;
const ID_RE = /^[a-f0-9]{16}$/;
// R5: canonical opaque request-ID format: starts with a letter or digit (so never "__proto__"-style), 1..128 of
// A-Z a-z 0-9 . _ : -, and never an Object.prototype member name ("constructor", "toString", ...). Receipts are
// written with defineProperty, so even a key that slipped through could not change a prototype.
const RID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const validRid = (s) => typeof s === "string" && RID_RE.test(s) && !(s in Object.prototype);
const putReceipt = (map, rid, v) => Object.defineProperty(map, rid, { value: v, writable: true, enumerable: true, configurable: true });
// R5: a persisted receipt is data; only JSON-safe, bounded values of the known safe keys are accepted on load
const jsonSafe = (v, d = 2) => v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 2000)
  || (d > 0 && Array.isArray(v) && v.length <= 100 && v.every((x) => jsonSafe(x, d - 1)))
  || (d > 0 && isObj(v) && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length <= 50 && Object.values(v).every((x) => jsonSafe(x, d - 1)));
function receiptProblem(rid, e) {
  if (!isObj(e) || !FP_RE.test(e.fp) || !isIso(e.at)) return "receipt";
  const keys = Object.keys(e).sort().join(",");
  if (e.tombstone !== undefined) return e.tombstone === true && keys === "at,fp,tombstone" ? null : "receipt tombstone";
  if (keys !== "at,fp,receipt") return "receipt keys";
  const r = e.receipt;
  if (!isObj(r) || Object.getPrototypeOf(r) !== Object.prototype) return "receipt body";
  if (!Object.keys(r).every((k) => SAFE_RECEIPT_KEYS.includes(k))) return "receipt field";
  if (typeof r.ok !== "boolean" || !ACTIONS.includes(r.action) || r.request_id !== rid || r.at !== e.at) return "receipt identity";
  // typed id lists (Stop / feature-off `ended`, reconcile `settled`, edit `changed_fields`) are bounded by their own
  // validators below (up to the 1000 ceilings), not by the generic 100-element JSON bound
  if (!Object.entries(r).every(([k, v]) => TYPED_LISTS.has(k) || jsonSafe(v))) return "receipt value";
  // R5 round E: every key has a typed domain, and each action/outcome has its own required + allowed keys
  for (const [k, v] of Object.entries(r)) if (!own(RECEIPT_TYPES, k) || !RECEIPT_TYPES[k](v)) return "receipt type";
  const has = (k) => own(r, k);
  if (r.ok === false) {
    if (!has("code") || !has("error")) return "receipt outcome";
    return null; // refusal extras vary, but every one is typed above
  }
  if (has("code") || has("error")) return "receipt outcome";
  const spec = RECEIPT_OK[r.action];
  if (!spec) return "receipt outcome";
  const req = typeof spec.req === "function" ? spec.req(r) : spec.req;
  if (!req.every(has)) return "receipt outcome";
  if (!Object.keys(r).every((k) => RECEIPT_COMMON.includes(k) || spec.allow.includes(k) || req.includes(k))) return "receipt outcome";
  return null;
}
const TYPED_LISTS = new Set(["ended", "settled", "changed_fields"]);
const isGid = (v) => typeof v === "string" && GRANT_ID_RE.test(v);
const isBool = (v) => typeof v === "boolean";
const RECEIPT_TYPES = {
  ok: isBool, action: (v) => ACTIONS.includes(v), request_id: validRid, at: (v) => isIso(v),
  code: (v) => typeof v === "string" && /^[a-z_]{1,40}$/.test(v), error: (v) => typeof v === "string" && v.length <= 300,
  field: (v) => typeof v === "string" && /^[a-z_.]{1,60}$/.test(v), problem: (v) => typeof v === "string" && /^[a-z_ ]{0,60}$/.test(v),
  grant_id: isGid, ended_grant: isGid, kept_grant: isGid,
  grant_rev: (v) => isVer(v, 1), policy_rev: (v) => isVer(v, 1), row_rev: (v) => isVer(v, 1), generation: (v) => isVer(v, 1),
  stop_epoch: (v) => isVer(v, 0), remaining: (v) => isVer(v, 0),
  // end_at / effective_end_at null = until ended (owner Q1)
  start_at: (v) => isIso(v), end_at: (v) => v === null || isIso(v), effective_end_at: (v) => v === null || isIso(v), old_end_at: (v) => isIso(v), ended_at: (v) => isIso(v), recorded_at: (v) => isIso(v),
  changed: isBool, capped: isBool, stop_active: isBool, feature_enabled: isBool, stored: isBool, noop: isBool, permission: isBool, replay: isBool,
  reason: (v) => TERMINAL_REASONS.includes(v),
  changed_fields: (v) => Array.isArray(v) && new Set(v).size === v.length && v.every((x) => CLASSIC_OWNED.includes(x)),
  ended: (v) => Array.isArray(v) && v.length <= LIMIT_CEILINGS.HARD_MAX_ACTIVE_CEILING && new Set(v).size === v.length && v.every(isGid),
  settled: (v) => Array.isArray(v) && v.length <= LIMIT_CEILINGS.RECONCILE_BATCH_CEILING && new Set(v).size === v.length && v.every(isGid),
};
const RECEIPT_COMMON = ["ok", "action", "request_id", "at"];
const GATE = ["stop_epoch", "stop_active", "feature_enabled"];
const RECEIPT_OK = {
  start: { req: ["grant_id", "grant_rev", "start_at", "end_at", "effective_end_at"], allow: [] },
  extend: { req: ["changed", "capped", "grant_id", "grant_rev", "end_at", "effective_end_at"], allow: ["old_end_at"] },
  end: { req: ["grant_id", "reason", "ended_at"], allow: [] },
  expire: { req: ["grant_id", "reason", "ended_at", "recorded_at"], allow: ["replay"] },
  reconcile: { req: ["settled", "remaining", "changed"], allow: [] },
  permanent_edit: { req: (r) => (r.noop === true ? ["noop", "permission", "stored", "policy_rev", "row_rev"] : ["permission", "changed_fields", "stored", "policy_rev", "row_rev"]), allow: ["noop", "ended_grant", "kept_grant"] },
  reset: { req: ["generation"], allow: ["ended_grant"] },
  delete: { req: [], allow: ["ended_grant"] }, revoke: { req: [], allow: ["ended_grant"] },
  stop: { req: [...GATE, "ended", "remaining"], allow: [] }, disable_feature: { req: [...GATE, "ended", "remaining"], allow: [] },
  resume: { req: GATE, allow: [] }, enable_feature: { req: GATE, allow: [] },
};
const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const GRANT_ID_RE = /^tg_([a-f0-9]{16})_(\d{1,15})_(\d{1,15})$/;
const FP_RE = /^(?:[0-9a-f]{32}|h1:[0-9a-f]{64})$/;
// Never part of a timed grant (owner invariants): switching on a disabled row, global locks / kill switches,
// credential VALUES (only names / policies are raisable), cosmetic fields.
const REFUSED_FIELDS = {
  enabled: "enable_row", label: "not_permission", listing: "not_permission",
  token: "credentials", tokens: "credentials", token_value: "credentials", secret: "credentials", password: "credentials", pat: "credentials", private_key: "credentials",
  stop_active: "global_switch", feature_enabled: "global_switch", code_lock: "global_switch", lock: "global_switch", kill_switch: "global_switch", full_app_server: "global_switch",
};

const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isInt = (v) => Number.isInteger(v);
const isVer = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const validNow = (now) => typeof now === "number" && Number.isFinite(now) && Math.abs(now) <= MAX_MS - MIN;
const iso = (ms) => new Date(ms).toISOString();
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const tierRank = (t) => TIERS.indexOf(t);
export const validConnectionId = (id) => typeof id === "string" && ID_RE.test(id);
// canonical UTC instant: parses AND round-trips (rejects "2026-02-30", local-time forms, out-of-range years)
const isIso = (s) => typeof s === "string" && Number.isFinite(Date.parse(s)) && Math.abs(Date.parse(s)) <= MAX_MS && iso(Date.parse(s)) === s;
function stable(v) {
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
  if (isObj(v)) return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
export function fingerprint(value, sign, purpose = "request") {
  const s = stable(value);
  if (sign) return "h1:" + sign("timed/v1/" + purpose + "\0" + s);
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
// a stored end date: null or a parseable date string (normalizeProfile passes the value through untouched)
const validExpiry = (v) => v === null || (typeof v === "string" && v !== "" && Number.isFinite(Date.parse(v)));
const unexpired = (profile, now) => !profile.expires_at || instant(profile.expires_at) > now;

// ---------- limits ----------
export function resolveLimits(limits = {}) {
  const l = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(DEFAULT_LIMITS)) if (limits && isSafePos(limits[k])) l[k] = limits[k];
  if (limits && limits.max_total_minutes === null) l.max_total_minutes = null; // explicit "no maximum"
  l.hard_max_active = Math.min(l.hard_max_active, LIMIT_CEILINGS.HARD_MAX_ACTIVE_CEILING);
  l.max_active = Math.min(l.max_active, LIMIT_CEILINGS.MAX_ACTIVE_CEILING, l.hard_max_active);
  l.bulk_rows = Math.min(l.bulk_rows, LIMIT_CEILINGS.BULK_ROWS_CEILING);
  l.add_repos_max = Math.min(l.add_repos_max, LIMIT_CEILINGS.ADD_REPOS_CEILING);
  if (l.max_total_minutes !== null) l.min_minutes = Math.min(l.min_minutes, l.max_total_minutes);
  l.default_minutes = Math.max(l.default_minutes, l.min_minutes);
  if (l.max_total_minutes !== null) l.default_minutes = Math.min(l.default_minutes, l.max_total_minutes);
  l.receipt_days = Math.min(l.receipt_days, RECEIPT_DAYS_MAX);
  l.history_days = Math.max(l.receipt_days,Math.min(l.history_days,LIMIT_CEILINGS.HISTORY_DAYS_CEILING));
  l.reconcile_batch = Math.min(l.reconcile_batch, RECONCILE_MAX);
  return l;
}
const isSafePos = (v) => Number.isSafeInteger(v) && v > 0;
// owner Q6: validate owner settings as SAVED (admin page): refuse rather than clamp a value over its code ceiling.
const SETTING_CEILING = { add_repos_max: "ADD_REPOS_CEILING", max_active: "MAX_ACTIVE_CEILING", hard_max_active: "HARD_MAX_ACTIVE_CEILING", bulk_rows: "BULK_ROWS_CEILING", receipt_days: "RECEIPT_DAYS_CEILING", history_days:"HISTORY_DAYS_CEILING", reconcile_batch: "RECONCILE_BATCH_CEILING" };
export function checkLimits(input = {}) {
  if (!isObj(input)) return { ok: false, code: "bad_limit", field: "limits" };
  for (const k of Object.keys(input)) {
    if (!own(DEFAULT_LIMITS, k)) return { ok: false, code: "bad_limit", field: "limits" };
    const v = input[k];
    if (k === "max_total_minutes" && v === null) continue; // no maximum (owner Q1)
    if (!isSafePos(v)) return { ok: false, code: "bad_limit", field: k };
    if (own(SETTING_CEILING, k) && v > LIMIT_CEILINGS[SETTING_CEILING[k]]) return { ok: false, code: "over_ceiling", field: k, max: LIMIT_CEILINGS[SETTING_CEILING[k]] };
  }
  if (isSafePos(input.max_active) && isSafePos(input.hard_max_active) && input.max_active > input.hard_max_active) return { ok: false, code: "bad_limit", field: "max_active" };
  return { ok: true, limits: resolveLimits(input) };
}
// owner Q6: one bulk change touches at most limits.bulk_rows rows (default 50, a setting up to BULK_ROWS_CEILING)
export function bulkCheck(count, limits) {
  const L = resolveLimits(limits);
  if (!isSafePos(count)) return { ok: false, code: "bad_count", max: L.bulk_rows };
  return count <= L.bulk_rows ? { ok: true, max: L.bulk_rows } : { ok: false, code: "too_many_rows", max: L.bulk_rows };
}
// a duration in minutes from `fromMs` that stays representable as an ISO instant
const endAfter = (fromMs, minutes) => { const e = fromMs + minutes * MIN; return Number.isFinite(e) && Math.abs(e) <= MAX_MS ? e : NaN; };

// ---------- patch (owner Q2: any permission field may be raised) ----------
// A patch is { field: temporary value } for RAISABLE fields (+ the two step-2 shorthands). validatePatch returns the
// CANONICAL patch: normalized temporary values keyed by field. Each value must be a strict RAISE of the permanent
// base under that field's rule below; the elevated view is base + patch; when the grant ends the view is simply the
// (current) permanent base again - nothing is written back. A value classic would refuse is refused (bad_value).
const no = (code, error, field) => ({ ok: false, code, error, ...(field ? { field } : {}) });
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const listVal = (v, max) => {
  if (!Array.isArray(v) || v.length > max) return undefined;
  const out = [];
  for (const x of v) { if (typeof x !== "string") return undefined; const t = x.trim(); if (!t || t.length > PATCH_ENTRY_MAX || CTRL_RE.test(t)) return undefined; out.push(t); }
  return out;
};
// The Worker matches every glob-style list (repos, tools, write branches, API rules, workflow repos) with
// profiles.js glob(): new RegExp(..., "is") - case-insensitive WITHOUT the "u" flag. Two entries are the same for
// enforcement exactly when this key is equal: ECMAScript non-Unicode Canonicalize per UTF-16 code unit
// (toUpperCase of the unit; kept when that is not a single unit or would map a non-ASCII unit to ASCII). So "k" and
// "K" are one entry, but the Kelvin sign U+212A or "ſ" stay distinct, as in the Worker.
export function matchKey(v) {
  const t = String(v);
  let out = "";
  for (let i = 0; i < t.length; i++) {
    const ch = t[i], u = ch.toUpperCase();
    out += u.length !== 1 || (ch.charCodeAt(0) >= 128 && u.charCodeAt(0) < 128) ? ch : u;
  }
  return out;
}
const lcSet = (a) => new Set(a.map(matchKey));
// token names and App patterns are already canonical from their own parsers (parseTokenAccess / parseExtraTokens
// lower-case names; parseFullAppPolicy canonicalizes patterns): compared exactly as the Worker uses them
const exactSet = (a) => new Set(a);
// canonical list: de-duplicated case-insensitively (enforcement matches any-of, case-insensitive), first spelling kept
const dedupe = (a) => { const seen = new Set(); return a.filter((x) => { const k = matchKey(x); if (seen.has(k)) return false; seen.add(k); return true; }); };
const covers = (big, small) => { for (const x of small) if (!big.has(x)) return false; return true; }; // big ⊇ small
const strictSuper = (v, b) => { const V = lcSet(v), B = lcSet(b); return covers(V, B) && V.size > B.size; };
const ALL = "*";
const idleDays = (d) => (d === null ? 30 : d === 0 ? Infinity : d);
// workflow_writes reach: "off" = nothing, "on" = all, list = includes minus excludes ("all minus excludes" when it has
// only exclusions). A raise must be PROVABLE from the lists alone (glob subsets are not inferred).
function workflowRaise(v, b) {
  if (v === "off" || stable(v) === stable(b)) return false;
  if (b === "off" || v === "on") return b !== "on";
  if (b === "on") return false;
  const inc = (w) => lcSet(w.filter((x) => !x.startsWith("!"))), exc = (w) => lcSet(w.filter((x) => x.startsWith("!")).map((x) => x.slice(1)));
  const vi = inc(v), ve = exc(v), bi = inc(b), be = exc(b);
  if (!covers(be, ve)) return false; // v may only drop exclusions
  if (vi.size === bi.size && covers(vi, bi) && ve.size === be.size) return false; // same lists reordered: no-op
  if (vi.size === 0) return true; // v = all minus (a subset of b's exclusions)
  if (bi.size === 0) return false; // b reaches "all minus", v an include list: not provable
  return covers(vi, bi);
}
// reach comparisons where ALL = unrestricted
const reachCovers = (big, small) => big === ALL || (small !== ALL && covers(big, small));
const reachEq = (a, b) => reachCovers(a, b) && reachCovers(b, a);
// the GitHub identities a profile may use (profiles.js tokenAccessHeader / extraTokensHeader): an allow-list in
// token_access names main / reserve / extra tokens itself; "default" = main + reserve + extras per extra_tokens
// ("default" = all unless read-only). Names only - never a token value.
export function tokenIdentities(p) {
  if (Array.isArray(p.token_access)) {
    const s = exactSet(p.token_access);
    return { main: s.has("main"), reserve: s.has("reserve"), extras: new Set([...s].filter((x) => x !== "main" && x !== "reserve")) };
  }
  const e = p.extra_tokens;
  return { main: true, reserve: true, extras: Array.isArray(e) ? exactSet(e) : e === "all" || (e === "default" && p.tier !== "read-only") ? ALL : new Set() };
}
const idsCover = (a, b) => (a.main || !b.main) && (a.reserve || !b.reserve) && reachCovers(a.extras, b.extras);
// Full App policy: an EMPTY allow-list permits every command within the risk / deny limits (full-app.js:170)
const appAllow = (x) => (x.allow.length ? exactSet(x.allow) : ALL);
const OPEN_LISTS = ["allow_tools", "repos", "write_branches", "api_rules"]; // [] = no restriction
// field -> (value, base, composed-so-far) => { value } | [code, message]
const RAISE_RULES = {
  tier: (v, b) => (!TIERS.includes(v) ? ["bad_tier", `tier must be one of ${TIERS.join(", ")}`] : tierRank(v) <= tierRank(b.tier) ? ["not_a_raise", `tier ${v} is not above ${b.tier}`] : { value: v }),
  // the connection's end date may be moved LATER (or removed) while the grant runs; it reverts to the permanent
  // value when the grant ends, and the grant still ends no later than its own end_at
  expires_at: (v, b) => {
    if (!b.expires_at) return ["not_a_raise", "the connection has no end date"];
    if (v === null) return { value: null };
    if (!isIso(v)) return ["bad_value", "expires_at must be a canonical UTC instant or null"];
    return instant(v) > instant(b.expires_at) ? { value: v } : ["not_a_raise", "expires_at is not later than the current end date"];
  },
  ...Object.fromEntries(OPEN_LISTS.map((k) => [k, (v, b) => {
    // bounds count DISTINCT entries (a duplicate in the permanent list never changes the decision): raw payload up
    // to 2x (distinct permanent + additions), canonical value = de-duplicated, at most distinct permanent + 1000
    // the decision counts DISTINCT entries only (stored duplicates never change it); PATCH_PAYLOAD_MAX is an absolute
    // input-size guard, independent of the permanent list
    const room = lcSet(b[k]).size + PATCH_LIST_MAX;
    // Preserve a full copy of a duplicate-heavy permanent list plus its
    // additions (2b-6). Duplicates never increase the distinct limit.
    const raw = listVal(v, Math.min(PATCH_PAYLOAD_MAX, Math.max(room * 2, b[k].length + PATCH_LIST_MAX)));
    const l = raw && dedupe(raw);
    if (!l || l.length > room || (k === "repos" && l.some((r) => r.includes("..")))) return ["bad_value", `${k}: the current entries plus up to ${PATCH_LIST_MAX} more`];
    if (!b[k].length) return ["not_restricted", `${k} is not restricted; nothing to raise`];
    if (!l.length) return { value: [] }; // lift the restriction
    return strictSuper(l, b[k]) ? { value: l } : ["not_a_raise", `${k} must keep every current entry and add at least one`];
  }])),
  deny_tools: (v, b) => {
    const room = lcSet(b.deny_tools).size + PATCH_LIST_MAX;
    const raw = listVal(v, Math.min(PATCH_PAYLOAD_MAX, room * 2));
    const l = raw && dedupe(raw);
    if (!l) return ["bad_value", "deny_tools: a list of patterns"];
    if (!b.deny_tools.length) return ["not_restricted", "nothing is denied"];
    const V = lcSet(l), B = lcSet(b.deny_tools);
    return covers(B, V) && V.size < B.size ? { value: l } : ["not_a_raise", "deny_tools may only drop current entries"];
  },
  deny_paths: (v, b) => { // ordered list (runner): the temporary list must be a strict subsequence of the base
    const l = listVal(v, b.deny_paths.length);
    if (!l) return ["bad_value", "deny_paths: a list of patterns"];
    if (!b.deny_paths.length) return ["not_restricted", "no path is protected"];
    let i = 0;
    for (const x of b.deny_paths) if (i < l.length && l[i] === x) i++;
    return i === l.length && l.length < b.deny_paths.length ? { value: l } : ["not_a_raise", "deny_paths may only drop current entries (order kept)"];
  },
  calls_per_minute: (v, b) => {
    if (b.calls_per_minute === null) return ["not_restricted", "calls are not rate limited"];
    if (v === null) return { value: null };
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return ["bad_value", "calls_per_minute: a positive number or null (unlimited)"];
    return v > b.calls_per_minute ? { value: v } : ["not_a_raise", "calls_per_minute is not higher"];
  },
  // OPEN (step 3): a sign-in's idle limit is applied at token refresh; the adapter must re-apply the base on end
  oauth_idle_days: (v, b) => {
    const p = parseIdleDays(v);
    if (p === undefined) return ["bad_value", "oauth_idle_days: empty, off, or 1..3650"];
    return idleDays(p) > idleDays(b.oauth_idle_days) ? { value: p } : ["not_a_raise", "the idle limit is not longer"];
  },
  workflow_writes: (v, b) => {
    const p = parseWorkflowWrites(v);
    if (p === undefined) return ["bad_value", "workflow_writes: off, on, or a list"];
    return workflowRaise(p, b.workflow_writes) ? { value: p } : ["not_a_raise", "workflow writes must reach more (provably) than now"];
  },
  // credential VISIBILITY by name only; the model never sees a token value
  // token_access / extra_tokens are judged TOGETHER on the identities the composed profile permits (see
  // validatePatch): here only the value itself is checked
  extra_tokens: (v) => { const p = parseExtraTokens(v); return p === undefined ? ["bad_value", "extra_tokens: default, all, none, or token names"] : { value: p }; },
  token_access: (v) => { const p = parseTokenAccess(v); return p === undefined ? ["bad_value", "token_access: default or token names"] : { value: p }; },
  token_choice: (v, b) => {
    const p = parseTokenChoice(v);
    if (p === undefined) return ["bad_value", "token_choice: auto, user or reserve"];
    return b.token_choice !== "auto" && p === "auto" ? { value: p } : ["not_a_raise", "only lifting a pinned identity (to auto) is a raise"];
  },
  full_app: (v, b) => {
    const p = parseFullAppPolicy(v);
    if (p === undefined) return ["bad_value", "full_app: off or a policy"];
    if (p === "off") return ["not_a_raise", "switching App commands off is not a raise"];
    if (!isObj(b.full_app)) return { value: p }; // this connection's App commands on (the server-wide switch stays global)
    const o = b.full_app, pa = appAllow(p), oa = appAllow(o), pd = exactSet(p.deny), od = exactSet(o.deny);
    const keeps = p.max_risk >= o.max_risk && reachCovers(pa, oa) && covers(od, pd) && (p.tokens === true || o.tokens !== true);
    const more = p.max_risk > o.max_risk || !reachEq(pa, oa) || pd.size < od.size || (p.tokens === true && o.tokens !== true);
    return keeps && more ? { value: p } : ["not_a_raise", "the App policy must permit strictly more (risk >=, every allowed command still allowed, deny only dropped)"];
  },
  copy_needs_workflows: (v, b) => (v !== false ? ["bad_value", "copy_needs_workflows: false"] : b.copy_needs_workflows !== true ? ["not_restricted", "copies are not restricted"] : { value: false }),
};
// add_repos: at most `max_repos` names (the add_repos_max setting at Start; at admission the code ceiling, so a
// later lower setting never invalidates a grant that was valid when it started)
export function validatePatch(patch, base, { now, admit: atAdmission = false, max_repos = DEFAULT_LIMITS.add_repos_max, default_tier = DEFAULT_TIER } = {}) {
  if (!isObj(patch)) return no("bad_patch", "patch must be an object");
  const keys = Object.keys(patch);
  if (!keys.length) return no("empty_patch", "patch changes nothing");
  for (const k of keys) {
    if (own(REFUSED_FIELDS, k)) return no(REFUSED_FIELDS[k], `a timed grant cannot change ${k}`, k);
    if (!PATCH_KEYS.includes(k)) return no("not_allowed", "not a raisable permission field");
  }
  if (own(patch, "add_repos") && own(patch, "repos")) return no("duplicate_field", "use repos or add_repos, not both", "repos");
  if (own(patch, "full_app_max_risk") && own(patch, "full_app")) return no("duplicate_field", "use full_app or full_app_max_risk, not both", "full_app");
  if (!isObj(base)) return no("bad_base", "no baseline profile");
  if (!validNow(now)) return no("bad_clock", "eligibility needs the current time");
  const b = normalizeProfile(base, TIERS.includes(base.tier) ? base.tier : default_tier);
  if (!b.enabled) return no("row_disabled", "a timed grant cannot switch on a disabled connection");
  const out = {};
  for (const k of RAISABLE) {
    if (!own(patch, k)) continue;
    const r = RAISE_RULES[k](patch[k], b, { tier: out.tier || b.tier });
    if (Array.isArray(r)) return no(r[0], r[1], k);
    out[k] = r.value;
  }
  // no resurrection: an expired connection cannot be revived by a grant. At admission a grant that raised the end
  // date keeps working until the EARLIER of its own end and that raised date (checked by the caller's cutoff).
  const exp = atAdmission && own(out, "expires_at") ? out.expires_at : b.expires_at;
  if (exp && !(instant(exp) > now)) return no("row_expired", "the connection has expired; a timed grant cannot revive it");
  const cap = isSafePos(max_repos) ? Math.min(max_repos, LIMIT_CEILINGS.ADD_REPOS_CEILING) : DEFAULT_LIMITS.add_repos_max;
  if (own(patch, "add_repos")) {
    const a = patch.add_repos;
    if (!Array.isArray(a) || !a.length || a.length > cap) return no("bad_repos", `add_repos: 1..${cap} owner/repo names`, "add_repos");
    if (!b.repos.length) return no("not_restricted", "the connection already reaches every repository; nothing to add", "add_repos");
    const seen = new Set(), add = [];
    for (const r of a) {
      if (typeof r !== "string" || r.length > REPO_NAME_MAX || !REPO_RE.test(r) || r.includes("..") || r.split("/").some((p) => p === "." || p === ".."))
        return no("bad_repo", "explicit owner/repo names only (no wildcards)", "add_repos");
      const key = matchKey(r);
      if (seen.has(key)) return no("duplicate_repo", "a repository is listed twice", "add_repos");
      if (b.repos.some((p) => glob(p, r))) return no("already_allowed", "a repository is already allowed", "add_repos"); // the Worker's own matcher
      seen.add(key); add.push(r);
    }
    // canonical: the temporary repos list, validated by the SAME rule a stored canonical patch meets at admission
    const r = RAISE_RULES.repos([...dedupe(b.repos), ...add], b);
    if (Array.isArray(r)) return no(r[0], r[1], "add_repos");
    out.repos = r.value;
  }
  // repositories ADDED by any route (add_repos or a widened repos list) are counted the same way at Start (against
  // the owner setting add_repos_max) and at admission (against the hard ceiling: a later lowered setting never
  // cuts a running grant). Lifting the restriction entirely (repos: []) is its own raise.
  if (Array.isArray(out.repos) && out.repos.length) {
    const had = lcSet(b.repos);
    const added = new Set(out.repos.map(matchKey).filter((x) => !had.has(x))).size;
    if (added > cap) return no("bad_repos", `at most ${cap} repository entries can be added (add_repos_max counts patterns, not matching repositories)`, own(patch, "add_repos") ? "add_repos" : "repos");
  }
  if (own(patch, "full_app_max_risk")) {
    const r = patch.full_app_max_risk;
    if (!isInt(r) || r < 1 || r > 5) return no("bad_risk", "full_app_max_risk: 1..5", "full_app_max_risk");
    if (!isObj(b.full_app)) return no("app_off", "App commands are off for this connection; use full_app to switch them on", "full_app_max_risk");
    if (r <= b.full_app.max_risk) return no("not_a_raise", `App risk ${r} is not above ${b.full_app.max_risk}`, "full_app_max_risk");
    const c = RAISE_RULES.full_app({ ...b.full_app, max_risk: r }, b); // the canonical form, same rule as admission
    if (Array.isArray(c)) return no(c[0], c[1], "full_app_max_risk");
    out.full_app = c.value;
  }
  // identities: every identity the permanent profile may use stays usable, and a raised token field must add one
  if (own(out, "token_access") || own(out, "extra_tokens")) {
    const before = tokenIdentities({ ...b, tier: out.tier || b.tier }), after = tokenIdentities(applyPatch(b, out));
    if (!idsCover(after, tokenIdentities(b)) || idsCover(before, after))
      return no("not_a_raise", "the GitHub identities it may use must strictly widen and keep every current one", own(out, "token_access") ? "token_access" : "extra_tokens");
  }
  if (tokenAccessProblem(applyPatch(b, out))) return no("token_conflict", "the raised token settings contradict each other (pin vs allowed tokens)", "token_choice");
  return { ok: true, patch: out };
}

// the elevated view: the permanent base with the canonical temporary values (step-2 shorthands still understood)
export function applyPatch(base, patch) {
  const b = normalizeProfile(base, base.tier);
  const p = {};
  for (const k of RAISABLE) if (own(patch, k)) p[k] = clone(patch[k]);
  if (patch.add_repos) p.repos = [...b.repos, ...patch.add_repos];
  if (patch.full_app_max_risk) p.full_app = { ...b.full_app, max_risk: patch.full_app_max_risk };
  return normalizeProfile({ ...b, ...p }, b.tier);
}
// the connection end date while the grant runs: a raised one (patch) or the permanent one (ms; Infinity = none)
const expiryMs = (base, patch) => {
  const v = isObj(patch) && own(patch, "expires_at") ? patch.expires_at : base && base.expires_at;
  return v === null || v === undefined || v === "" ? Infinity : instant(v);
};

// ---------- state validation (M10) ----------
// Separate from initialisation: loadState never invents a fence or a counter. Returns { ok, state } or
// { ok:false, code:"corrupt_state", problem } without changing anything. A missing active_ids index is derived
// (state written before round B); a present one must match the grants exactly.
export function loadState(raw) {
  const bad = (problem) => ({ ok: false, code: "corrupt_state", problem });
  if (!isObj(raw)) return bad("state is not an object");
  for (const k of ["stop_epoch", "seq"]) if (!isVer(raw[k], 0)) return bad(k);
  if (typeof raw.stop_active !== "boolean") return bad("stop_active");
  if (typeof raw.feature_enabled !== "boolean") return bad("feature_enabled");
  if (!TIERS.includes(raw.default_tier)) return bad("default_tier");
  for (const k of ["rows", "grants", "receipts"]) if (!isObj(raw[k]) || Object.getPrototypeOf(raw[k]) !== Object.prototype) return bad(k);
  if (own(raw,"spent_ids") && (!isObj(raw.spent_ids) || Object.getPrototypeOf(raw.spent_ids)!==Object.prototype ||
      Object.entries(raw.spent_ids).some(([id,v])=>!validRid(id) || v!==true || own(raw.receipts,id)))) return bad("spent ids");
  const derivedProfiles = {};
  for (const [id, row] of Object.entries(raw.rows)) {
    if (!validConnectionId(id) || !isObj(row) || !isVer(row.generation, 1)) return bad("row " + (validConnectionId(id) ? id : "id"));
    if (row.deleted === true) { if (Object.keys(row).length !== 2) return bad("tombstone " + id); continue; }
    if (!isVer(row.policy_rev, 1) || !isVer(row.row_rev, 1) || typeof row.stored !== "boolean" || !isObj(row.profile)) return bad("row " + id);
    if (row.stored ? !isObj(row.raw_base) : row.raw_base !== null) return bad("row raw " + id);
    // 2b-7: the RAW stored value is checked before normalizing (normalizeProfile maps false/0/"" to null = no expiry)
    if (row.stored && own(row.raw_base, "expires_at") && !validExpiry(row.raw_base.expires_at)) return bad("row expires_at " + id);
    // R3: the admission baseline is DERIVED from the authoritative raw row (or nothing, when inherited) and the
    // applicable default. The cached copy may differ only in a tier the default supplies; anything else is a
    // contradiction and the snapshot is refused (fail closed).
    const derived = normalizeProfile(row.stored ? row.raw_base : {}, raw.default_tier);
    const tierFromDefault = !(row.stored && TIERS.includes(row.raw_base.tier));
    const { tier: ct, ...cachedRest } = row.profile, { tier: dt, ...derivedRest } = derived;
    if (stable(cachedRest) !== stable(derivedRest) || (!tierFromDefault && ct !== dt)) return bad("row projection " + id);
    if (!validExpiry(derived.expires_at)) return bad("row expires_at " + id);
    derivedProfiles[id] = derived;
  }
  const active = [];
  const activeFor = new Set(); // R3: at most one active record per (connection_id, generation)
  const derivedCutoffs = {};
  for (const [gid, g] of Object.entries(raw.grants)) {
    const m = GRANT_ID_RE.exec(gid);
    if (!m || !isObj(g) || g.grant_id !== gid || g.connection_id !== m[1] || g.generation !== Number(m[2])) return bad("grant id");
    if (Number(m[3]) > raw.seq || Number(m[3]) < 1) return bad("grant seq " + gid);
    if (!isVer(g.generation, 1) || !isVer(g.grant_rev, 1) || !isVer(g.stop_epoch, 0) || !isVer(g.base_policy_rev, 1)) return bad("grant versions " + gid);
    if (g.stop_epoch > raw.stop_epoch) return bad("grant epoch " + gid);
    const row = own(raw.rows, g.connection_id) ? raw.rows[g.connection_id] : null;
    if (row && g.generation > row.generation) return bad("grant generation " + gid);
    // owner Q1: end_at null = "until ended" (no duration ceiling); a dated end must follow the start
    if (!isIso(g.start_at) || !(g.end_at === null || isIso(g.end_at))) return bad("grant times " + gid);
    const s = Date.parse(g.start_at), e = g.end_at === null ? Infinity : Date.parse(g.end_at);
    if (!(e > s)) return bad("grant interval " + gid);
    if (!isObj(g.patch) || !isObj(g.before) || !isObj(g.before.normalized_base)) return bad("grant body " + gid);
    // blocker 5: a before-image is exactly {stored, policy_rev, row_rev, normalized_base} with permission fields only
    if (Object.keys(g.before).sort().join(",") !== "normalized_base,policy_rev,row_rev,stored" || typeof g.before.stored !== "boolean"
      || !isVer(g.before.policy_rev, 1) || !isVer(g.before.row_rev, 1) || g.before.policy_rev !== g.base_policy_rev
      || Object.keys(g.before.normalized_base).sort().join(",") !== [...PERMISSION_FIELDS].sort().join(",")) return bad("grant before " + gid);
    { // deep: every nested value must be exactly what normalization produces (unknown nested members, wrong types,
      // non-canonical forms are refused, never carried across a reload)
      const nb = g.before.normalized_base;
      if (!TIERS.includes(nb.tier) || !validExpiry(nb.expires_at) || stable(permissionView(normalizeProfile(nb, nb.tier))) !== stable(nb)) return bad("grant before " + gid);
    }
    // 2b-8: the stored patch's expires_at is checked RAW, before any normalization / cutoff derivation: strictly null
    // or a parseable date string (false / 0 / "" would otherwise read as "no end date"). Other tampered-but-well-typed
    // patch content is not damaged state: admission's canonical-terms check (2b-4) falls back to the permanent base.
    if (own(g.patch, "expires_at") && !validExpiry(g.patch.expires_at)) return bad("grant patch " + gid);
    if (!FP_RE.test(g.terms_hash)) return bad("grant terms " + gid);
    // R6: a stored cutoff must be exactly the one its own before-image (+ its raised end date) implies; absent =
    // derived for older states; null = no cutoff at all (until ended, no connection end date)
    const cut = effectiveEndMs(g, g.before.normalized_base);
    if (cut === -Infinity || Number.isNaN(cut)) return bad("grant cutoff " + gid);
    if (g.effective_end_at !== undefined && (g.effective_end_at === null ? cut !== Infinity : !isIso(g.effective_end_at) || Date.parse(g.effective_end_at) !== cut)) return bad("grant cutoff " + gid);
    derivedCutoffs[gid] = isoOrNull(cut);
    if (g.state === "active") {
      const key = g.connection_id + ":" + g.generation;
      if (activeFor.has(key)) return bad("two active grants for one connection generation");
      activeFor.add(key); active.push(gid);
    } else if (g.state === "ended") { if (!TERMINAL_REASONS.includes(g.reason) || !isIso(g.ended_at) || !isIso(g.recorded_at)) return bad("grant end " + gid); }
    else return bad("grant state " + gid);
  }
  let ids = raw.active_ids;
  if (ids === undefined) ids = active.slice().sort();
  else if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.length !== active.length || !ids.every((x) => active.includes(x))) return bad("active_ids");
  if (ids.length > LIMIT_CEILINGS.HARD_MAX_ACTIVE_CEILING) return bad("active_ids over the hard limit");
  for (const [rid, r] of Object.entries(raw.receipts)) {
    if (!validRid(rid)) return bad("receipt id");
    const p = receiptProblem(rid, r);
    if (p) return bad(p);
  }
  const state = clone(raw);
  // R5: re-project every persisted receipt into a fresh map (exact safe shape), never trust the stored object
  const receipts = {};
  for (const [rid, r] of Object.entries(raw.receipts)) putReceipt(receipts, rid, r.tombstone ? { fp: r.fp, at: r.at, tombstone: true } : { fp: r.fp, at: r.at, receipt: safeReceipt(r.receipt) });
  state.receipts = receipts;
  for (const [gid, c] of Object.entries(derivedCutoffs)) state.grants[gid].effective_end_at = c; // R6
  state.active_ids = clone(ids);
  for (const [id, p] of Object.entries(derivedProfiles)) state.rows[id].profile = p; // the derived baseline is used
  return { ok: true, state };
}

// ---------- admission (call-time decision; zero writes) ----------
// effective end = the EARLIER of the grant's own end (null = until ended) and the connection end date that applies
// while it runs (a raised expires_at from the grant's patch, else the base's). Never later than end_at. Invalid
// data -> -Infinity (already ended).
export function effectiveEndMs(grant, base) {
  if (!isObj(grant)) return -Infinity;
  const end = grant.end_at === null ? Infinity : instant(grant.end_at);
  const exp = expiryMs(base, grant.patch);
  if (Number.isNaN(end) || Number.isNaN(exp)) return -Infinity;
  return Math.min(end, exp);
}
const isoOrNull = (ms) => (ms === Infinity ? null : iso(ms));
// R6: the grant generation's own effective cutoff = earlier of its end_at and the expiry of the policy it was
// granted on (before.normalized_base). Stored as effective_end_at at start/extend; derived for older records.
// Due ordering and terminal classification use this, never the (possibly replaced) current row's policy.
export function grantCutoffMs(grant) {
  if (!isObj(grant)) return -Infinity;
  if (grant.effective_end_at === null) return effectiveEndMs(grant, isObj(grant.before) ? grant.before.normalized_base : null) === Infinity ? Infinity : -Infinity;
  if (grant.effective_end_at !== undefined) return isIso(grant.effective_end_at) ? Date.parse(grant.effective_end_at) : -Infinity;
  return effectiveEndMs(grant, isObj(grant.before) ? grant.before.normalized_base : null);
}
export function timedDecision(base, grant, ctx = {}) {
  const baseOnly = (reason) => ({ profile: base, elevated: false, reason });
  try {
    const { now, stop_epoch, generation, policy_rev, connection_id, stop_active, feature_enabled } = ctx || {};
    if (!grant) return baseOnly("no_grant");
    if (!isObj(base) || !isObj(grant)) return baseOnly("invalid");
    if (!validNow(now)) return baseOnly("bad_clock");
    if (!validConnectionId(connection_id)) return baseOnly("no_identity");
    if (feature_enabled !== true) return baseOnly("feature_off");
    if (stop_active !== false) return baseOnly("stopped");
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
    const raisesExpiry = isObj(grant.patch) && own(grant.patch, "expires_at");
    if (!raisesExpiry && !unexpired(base, now)) return baseOnly("connection_expired");
    const start = instant(grant.start_at), end = grant.end_at === null ? Infinity : instant(grant.end_at);
    const endMs = Math.min(effectiveEndMs(grant, base), grantCutoffMs(grant));
    if (!Number.isFinite(start) || Number.isNaN(end) || !(end > start)) return baseOnly("bad_interval");
    if (!(start <= now)) return baseOnly("not_started");
    // blocker 2: eligibility at ISSUANCE - the connection was live (unexpired) at start_at (a raised expires_at can
    // only extend a live connection, never revive one)
    if (!unexpired(base, start)) return baseOnly("not_live_at_start");
    if (!(now < endMs)) return baseOnly(now < end ? "connection_expired" : "ended");
    const v = validatePatch(grant.patch, base, { now, admit: true, default_tier: ctx.default_tier, max_repos: LIMIT_CEILINGS.ADD_REPOS_CEILING });
    if (!v.ok) return baseOnly("bad_patch:" + v.code);
    // blocker 2: only the approved canonical terms of THIS revision elevate
    if (stable(v.patch) !== stable(grant.patch)) return baseOnly("not_canonical");
    if (grant.terms_hash !== termsHash(grant,ctx.sign)) return baseOnly("terms_mismatch");
    return { profile: applyPatch(base, v.patch), elevated: true, reason: "active", effective_end_at: isoOrNull(endMs) };
  } catch (error) {
    try { ctx?.onFault?.(error instanceof TypeError ? "TypeError" : "Error"); } catch { /* never affect admission */ }
    return baseOnly("invalid");
  }
}
export function effectiveProfile(baseNormalized, grant, ctx = {}) { return timedDecision(baseNormalized, grant, ctx).profile; }

export function admit(stateIn, connection_id, now, { sign, onFault } = {}) {
  const none = (reason) => ({ available: false, profile: null, elevated: false, reason });
  if (!validConnectionId(connection_id)) return none("no_identity");
  const L = loadState(stateIn);
  if (!L.ok) return none("corrupt_state"); // M10: damaged state is unavailability, never ordinary access
  const state = L.state;
  const row = own(state.rows, connection_id) ? state.rows[connection_id] : null;
  if (!row || row.deleted) return none("no_row");
  const d = timedDecision(row.profile, activeGrantOf(state, connection_id), {
    now, connection_id, generation: row.generation, policy_rev: row.policy_rev, stop_epoch: state.stop_epoch, default_tier: state.default_tier, sign, onFault,
    stop_active: state.stop_active, feature_enabled: state.feature_enabled,
  });
  return { available: true, ...d }; // R3: the derived baseline, never the cached copy
}

// ---------- state ----------
export function emptyState({ feature_enabled = false, default_tier = DEFAULT_TIER } = {}) {
  return { stop_epoch: 0, stop_active: false, feature_enabled: feature_enabled === true, default_tier: TIERS.includes(default_tier) ? default_tier : DEFAULT_TIER, seq: 0, rows: {}, grants: {}, active_ids: [], receipts: {} };
}
export function rowFrom(raw, { generation = 1, default_tier = DEFAULT_TIER } = {}) {
  const stored = isObj(raw);
  const def = TIERS.includes(default_tier) ? default_tier : DEFAULT_TIER;
  return { generation, policy_rev: 1, row_rev: 1, stored, raw_base: stored ? clone(raw) : null, profile: normalizeProfile(stored ? raw : {}, def) };
}
export function activeGrantOf(state, id) {
  const row = isObj(state.rows) && own(state.rows, id) ? state.rows[id] : null;
  if (!row || row.deleted) return null;
  const ids = Array.isArray(state.active_ids) ? state.active_ids : Object.keys(state.grants || {});
  for (const gid of ids) {
    const g = own(state.grants, gid) ? state.grants[gid] : null;
    if (g && g.connection_id === id && g.generation === row.generation && g.state === "active") return g;
  }
  return null;
}
// M8: canonical authorization view. Set-like lists: lower-case, unique, sorted (enforcement uses case-insensitive
// any-of glob); everything else (and the cosmetic label, which is dropped) as is.
export const PRESENTATION_ONLY = Object.freeze(["label", "listing"]);
// the validated, non-secret permission fields of a normalized profile (what a grant may record about its base)
export const PERMISSION_FIELDS = Object.freeze(CLASSIC_OWNED.filter((k) => !PRESENTATION_ONLY.includes(k)));
export const permissionView = (p) => Object.fromEntries(PERMISSION_FIELDS.map((k) => [k, clone(p[k])]));
// Bind only approved terms, in a distinct domain from request receipts.
export function termsHash(g,sign) {
  return fingerprint({ v: 1, grant_id: g.grant_id, connection_id: g.connection_id, generation: g.generation, grant_rev: g.grant_rev, stop_epoch: g.stop_epoch,
    base_policy_rev: g.base_policy_rev, start_at: g.start_at, end_at: g.end_at, patch: g.patch },sign,"terms");
}
export function permissionKey(p) {
  const rest = { ...p };
  for (const k of PRESENTATION_ONLY) delete rest[k];
  for (const k of SET_LIKE) if (Array.isArray(rest[k])) rest[k] = [...new Set(rest[k].map(matchKey))].sort(); // the Worker's equivalence
  return stable(rest);
}
const changedFields = (a, b) => CLASSIC_OWNED.filter((k) => (SET_LIKE.includes(k) ? permissionKey({ [k]: a[k] }) !== permissionKey({ [k]: b[k] }) : stable(a[k]) !== stable(b[k])));

// R4: three distinct owned-edit shapes (never inferred from which keys happen to be present):
//   fields: {k: v}                    explicit replacement of whole classic fields k (others kept as stored)
//   paths:  {"full_app.max_risk": 2}  partial nested edit: only that member changes (allow/deny/tokens kept)
//   form: true (with fields)          the whole classic form: an omitted classic field means its default
// Every supplied owned value is validated with classic's parsers BEFORE normalizing; refused = nothing changes.
const NESTED_OWNED = { full_app: FULL_APP_OWNED };
const ownedProblem = (k, v) => (own(OWNED_VALIDATORS, k) && !OWNED_VALIDATORS[k](v) ? k : null);
function mergeEdit(row, edit, defTier) {
  if (!isObj(edit)) return { error: "bad_edit" };
  if (edit.kind === "replace") {
    if (edit.provenance !== "server_merge" || !isObj(edit.raw)) return { error: "untrusted_replace" };
    for (const k of CLASSIC_OWNED) if (own(edit.raw, k)) { const bad = ownedProblem(k, edit.raw[k]); if (bad) return { error: "invalid_field", field: bad }; }
    if (tokenAccessProblem(edit.raw)) return { error: "invalid_field", field: "token_choice" }; // R4: same cross-field check as classic
    return { raw: clone(edit.raw), profile: normalizeProfile(edit.raw, defTier), stored: true, replace: true };
  }
  if (edit.kind !== "owned") return { error: "bad_edit" };
  const hasFields = edit.fields !== undefined, hasPaths = edit.paths !== undefined;
  if ((hasFields && !isObj(edit.fields)) || (hasPaths && !isObj(edit.paths)) || (!hasFields && !hasPaths)) return { error: "bad_edit" };
  if (edit.form === true && hasPaths) return { error: "bad_edit" }; // a whole form has no partial paths
  const fields = {};
  for (const k of Object.keys(edit.fields || {})) {
    if (!CLASSIC_OWNED.includes(k)) continue; // M4: client-supplied non-owned fields are ignored (never written)
    const bad = ownedProblem(k, edit.fields[k]);
    if (bad) return { error: "invalid_field", field: bad };
    fields[k] = edit.fields[k];
  }
  const current = row.profile;
  const oldRaw = row.stored && isObj(row.raw_base) ? row.raw_base : {};
  const raw = clone(oldRaw);
  const keys = edit.form === true ? [...CLASSIC_OWNED] : Object.keys(fields);
  const next = edit.form === true ? normalizeProfile(fields, defTier) : normalizeProfile({ ...current, ...fields }, defTier);
  for (const k of keys) raw[k] = clone(next[k]);
  // whole-field replacement of full_app keeps opaque (non-owned) members of the stored object
  if (keys.includes("full_app") && isObj(raw.full_app) && isObj(oldRaw.full_app)) {
    for (const [k, v] of Object.entries(oldRaw.full_app)) if (!FULL_APP_OWNED.includes(k)) raw.full_app[k] = clone(v);
  }
  // partial nested paths (R4 round E): group by parent; each parent starts ONCE from the current policy (owned
  // members) + the stored object (opaque members), ALL requested members are applied, and the completed candidate is
  // validated once - so key order never changes the result and one invalid member rejects the whole edit.
  // An unrecognised path is reported with the fixed indicator "paths" (never echoes client text).
  const groups = {};
  for (const path of Object.keys(edit.paths || {})) {
    const m = /^([a-z_]+)\.([a-z_]+)$/.exec(path);
    if (!m || !own(NESTED_OWNED, m[1]) || !NESTED_OWNED[m[1]].includes(m[2]) || own(fields, m[1])) return { error: "not_owned", field: "paths" };
    (groups[m[1]] ||= {})[m[2]] = edit.paths[path];
  }
  for (const top of Object.keys(groups).sort()) {
    const cur = next[top];
    const obj = isObj(raw[top]) ? clone(raw[top]) : {};
    if (isObj(cur)) for (const k of NESTED_OWNED[top]) { if (own(cur, k)) obj[k] = clone(cur[k]); else delete obj[k]; }
    else { obj.allow = []; obj.deny = []; delete obj.tokens; } // was off: start from an empty policy
    for (const k of NESTED_OWNED[top]) if (own(groups[top], k)) obj[k] = clone(groups[top][k]);
    if (ownedProblem(top, obj)) return { error: "invalid_field", field: top };
    raw[top] = obj;
    if (!keys.includes(top)) keys.push(top);
  }
  if (tokenAccessProblem(raw)) return { error: "invalid_field", field: "token_choice" };
  const profile = normalizeProfile(raw, defTier);
  if (!row.stored && stable(profile) === stable(current) && edit.create_override !== true) return { noop: true, raw: null, profile: current, stored: false };
  return { raw, profile, stored: true };
}

// ---------- reducer ----------
const ROW_ACTIONS = new Set(["start", "extend", "end", "permanent_edit", "reset", "delete", "revoke"]);
const SAFE_RECEIPT_KEYS = ["ok", "action", "code", "error", "field", "problem", "request_id", "at", "grant_id", "grant_rev", "start_at", "end_at", "effective_end_at", "old_end_at",
  "changed", "capped", "reason", "ended_at", "recorded_at", "permission", "policy_rev", "row_rev", "generation", "stop_epoch", "stop_active", "feature_enabled", "ended", "ended_grant", "kept_grant",
  "stored", "noop", "changed_fields", "settled", "remaining", "replay"];
const safeReceipt = (r) => { const o = {}; for (const k of SAFE_RECEIPT_KEYS) if (own(r, k) && r[k] !== undefined) o[k] = clone(r[k]); return o; };

export function applyTimed(stateIn, action, { now, limits, sign, indexedHistory=false } = {}) {
  const L = resolveLimits(limits);
  const events = [];
  const type = isObj(action) && ACTIONS.includes(action.type) ? action.type : "unknown";
  const refuse = (code, error, extra = {}) => ({ ok: false, action: type, code, error, ...extra });
  const unchanged = (receipt) => ({ state: clone(stateIn), receipt, events: [] });
  // M10: clock first (no throw for finite-but-unrepresentable values), then the whole state, before any change
  if (!validNow(now)) return unchanged(refuse("bad_clock", "now must be a representable ms timestamp"));
  if (stateIn === undefined || stateIn === null) return unchanged(refuse("no_state", "initialise with emptyState() first"));
  const loaded = loadState(stateIn);
  if (!loaded.ok) return unchanged(refuse("corrupt_state", "the stored timed-access state is damaged; nothing was changed", { problem: loaded.problem.replace(/[^a-z_ ]/g, "").slice(0, 60) }));
  const state = loaded.state;
  const at = iso(now);
  if (!isObj(action) || type === "unknown") return { state, receipt: refuse("unknown_action", "unknown action"), events };

  const horizon = now - L.receipt_days * 86400000;
  // Full-document model only. The SQLite adapter keeps spent IDs out of
  // the gate and performs bounded cleanup via its own indexed transaction.
  const cutoff=now-L.history_days*86400000;
  if(!indexedHistory){
    for(const [gid,g] of Object.entries(state.grants)){
      if(g.state==="ended" && Math.max(instant(g.ended_at),instant(g.recorded_at))<cutoff)delete state.grants[gid];
    }
  }
  for (const [k, r] of Object.entries(state.receipts)) {
    if(!indexedHistory && r.tombstone && instant(r.at)<horizon-L.history_days*86400000){
      (state.spent_ids??={})[k]=true;
      delete state.receipts[k];
      continue;
    }
    if (!r || r.tombstone || !(Date.parse(r.at) < horizon)) continue;
    const g = r.receipt && r.receipt.grant_id && state.grants[r.receipt.grant_id];
    if (g && g.state === "active") continue;
    putReceipt(state.receipts, k, { fp: r.fp, at: r.at, tombstone: true });
  }

  const rid = action.request_id;
  const unkeyed = type === "expire" || type === "reconcile";
  if (!unkeyed && !validRid(rid)) return { state, receipt: refuse("request_id_required", "request_id (1..128 of A-Z a-z 0-9 . _ : -, starting with a letter or digit) is required"), events };
  if (rid !== undefined && !validRid(rid)) return { state, receipt: refuse("request_id_required", "request_id must be 1..128 of A-Z a-z 0-9 . _ : -, starting with a letter or digit"), events };
  if(rid && state.spent_ids && own(state.spent_ids,rid))return {state,receipt:refuse("request_expired","this request was already retired"),events};
  const fp = fingerprint(action,sign);
  if (rid && own(state.receipts, rid)) {
    const r = state.receipts[rid];
    if (r.fp !== fp) return { state, receipt: refuse("request_id_reused", "this request_id was already used for a different request"), events };
    if (r.tombstone) return { state, receipt: refuse("request_expired", "this request is older than the retry window; it was not executed again"), events };
    // R5 round E: the recorded operation must be the retried command's; a receipt for another action is never replayed
    if (r.receipt.action !== type) return { state, receipt: refuse("receipt_mismatch", "the recorded result belongs to a different operation; nothing was executed"), events };
    return { state, receipt: clone(r.receipt), events };
  }
  const actor = action.actor_ref === undefined ? (unkeyed ? "system/cron" : "admin") : action.actor_ref;
  if (!ACTOR_CLASSES.includes(actor)) return { state, receipt: refuse("bad_actor", `actor_ref must be one of ${ACTOR_CLASSES.join(", ")}`), events };
  const op = rid || "system";
  // M6: every event carries a stable id, the operation, trusted actor/source and the recording time
  const emit = (ev) => events.push({ ...ev, operation: type, operation_id: op, actor, source: actor, recorded_at: at });
  const done = (receipt, { cache = true } = {}) => {
    const rc = safeReceipt({ ...receipt, action: type, ...(rid ? { request_id: rid } : {}), at });
    if (rid && cache) putReceipt(state.receipts, rid, { fp, at, receipt: rc });
    return { state, receipt: clone(rc), events };
  };

  const dropActive = (gid) => { state.active_ids = state.active_ids.filter((x) => x !== gid); };
  const endGrant = (g, reason, endedMs = now, extra = {}) => {
    const before_rev = g.grant_rev;
    g.state = "ended"; g.reason = reason; g.ended_at = iso(endedMs); g.recorded_at = at;
    dropActive(g.grant_id);
    emit({ type: "grant-ended", event_id: "grant-ended:" + g.grant_id, grant_id: g.grant_id, connection_id: g.connection_id, generation: g.generation, before_rev, after_rev: before_rev, reason, effective_end_at: g.ended_at, ended_at: g.ended_at, ...extra });
  };
  // live = active record of an existing current-generation row, before its effective end
  const rowOf = (g) => (own(state.rows, g.connection_id) ? state.rows[g.connection_id] : null);
  const isLive = (g) => { const r = rowOf(g); return g.state === "active" && !!r && !r.deleted && r.generation === g.generation && now < grantCutoffMs(g); };
  // settle one non-live active record: its own cutoff passed -> expired AT that cutoff (recorded_at = now);
  // orphan before its cutoff -> revoked (A6). Returns true when it settled. R6: never the replacement row's policy.
  const settle = (g) => {
    if (!g || g.state !== "active" || isLive(g)) return false;
    const endMs = grantCutoffMs(g);
    if (!(now < endMs)) endGrant(g, "expired", Number.isFinite(endMs) ? Math.min(endMs, now) : now);
    else endGrant(g, "revoked");
    return true;
  };
  const gateRefusal = () => {
    if (state.feature_enabled !== true) return refuse("feature_disabled", "timed access is switched off");
    if (state.stop_active !== false) return refuse("stopped", "an emergency stop is active; resume first");
    return null;
  };
  const rowEvent = (kind, id, row, before, extra = {}) => emit({
    type: kind, event_id: `${kind}:${id}:${before.generation}:${before.row_rev}`, history_id: `hist:${id}:${before.generation}:${before.row_rev}`,
    connection_id: id, generation: before.generation, before_rev: before.row_rev, after_rev: row.deleted ? null : row.row_rev,
    before_policy_rev: before.policy_rev, after_policy_rev: row.deleted ? null : row.policy_rev, ...extra,
  });

  let row = null, active = null;
  if (ROW_ACTIONS.has(type)) {
    if (!validConnectionId(action.id)) return done(refuse("bad_id", "id must be a 16-hex connection id"));
    row = own(state.rows, action.id) ? state.rows[action.id] : null;
    if (!row || row.deleted) return done(refuse("unknown_connection", "no such connection"));
    if (!isVer(action.generation, 1) || action.generation !== row.generation) return done(refuse("stale_generation", "generation is required and must match the current connection", { generation: row.generation }));
    if (type === "permanent_edit") {
      if ((action.expected_row_rev === undefined && action.base_rev === undefined) ||
          (action.expected_row_rev !== undefined && action.expected_row_rev !== row.row_rev))
        return done(refuse("stale_row", "Missing or stale row revision. Reload before saving.", { row_rev: row.row_rev }));
      if (action.base_rev !== undefined && action.base_rev !== row.policy_rev)
        return done(refuse("stale_policy", "The permanent policy changed. Reload before saving.", { policy_rev: row.policy_rev }));
    }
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
      const live = state.active_ids.filter((gid) => isLive(state.grants[gid])).length;
      if (live >= L.max_active) return done(refuse("too_many_grants", `at most ${L.max_active} timed grants at once`));
      // M7: overdue records awaiting reconcile also count toward the hard record bound (keeps Stop bounded)
      if (state.active_ids.length >= L.hard_max_active) return done(refuse("reconcile_pending", "overdue timed grants must be reconciled first"));
      // owner Q1: default 60; null = until ended (only while no maximum is configured); a configured max applies
      const d = action.duration_minutes === undefined ? L.default_minutes : action.duration_minutes;
      const durErr = () => done(refuse("bad_duration", L.max_total_minutes === null ? `duration: ${L.min_minutes} or more whole minutes, or null (until ended)` : `duration: ${L.min_minutes}..${L.max_total_minutes} whole minutes`));
      if (d === null ? L.max_total_minutes !== null : !isSafePos(d) || d < L.min_minutes || (L.max_total_minutes !== null && d > L.max_total_minutes)) return durErr();
      const endMs = d === null ? Infinity : endAfter(now, d);
      if (Number.isNaN(endMs)) return durErr();
      const v = validatePatch(action.patch, row.profile, { now, max_repos: L.add_repos_max, default_tier: defTier });
      if (!v.ok) return done(refuse(v.code, v.error, v.field ? { field: v.field } : {}));
      if (!isVer(state.seq + 1, 1)) return done(refuse("corrupt_state", "sequence exhausted"));
      const gid = `tg_${action.id}_${row.generation}_${state.seq + 1}`;
      if (own(state.grants, gid)) return done(refuse("corrupt_state", "grant id already in use; state not changed"));
      state.seq += 1;
      const g = {
        grant_id: gid, connection_id: action.id, generation: row.generation, grant_rev: 1,
        start_at: at, end_at: isoOrNull(endMs), stop_epoch: state.stop_epoch, base_policy_rev: row.policy_rev, patch: v.patch,
        // blocker 5: no raw row; the permanent revision is referenced, only validated permission fields are kept
        before: { stored: row.stored, policy_rev: row.policy_rev, row_rev: row.row_rev, normalized_base: permissionView(row.profile) },
        actor_ref: actor, request_id: rid, state: "active",
      };
      g.effective_end_at = isoOrNull(effectiveEndMs(g, g.before.normalized_base)); // R6 (+ a raised end date)
      g.terms_hash = termsHash(g,sign); // blocker 2: the approved terms of revision 1
      state.grants[gid] = g;
      state.active_ids.push(gid);
      const eff = g.effective_end_at;
      emit({ type: "grant-started", event_id: "grant-started:" + gid, grant_id: gid, connection_id: g.connection_id, generation: g.generation, before_rev: 0, after_rev: 1, start_at: g.start_at, end_at: g.end_at, effective_end_at: eff, patch: clone(g.patch),
        raised: Object.keys(g.patch).sort().map((f) => ({ field: f, from: clone(g.before.normalized_base[f]), to: clone(g.patch[f]) })) });
      return done({ ok: true, grant_id: gid, grant_rev: 1, start_at: g.start_at, end_at: g.end_at, effective_end_at: eff });
    }
    case "extend": {
      const gate = gateRefusal(); if (gate) return done(gate);
      const g = own(state.grants, action.grant_id) ? state.grants[action.grant_id] : null;
      if (!g || g.connection_id !== action.id) return done(refuse("unknown_grant", "no such grant for this connection"));
      if (g.state !== "active") return done(refuse("not_active", "this grant has ended; start a new grant", { reason: g.reason, ended_at: g.ended_at }));
      if (action.base_rev !== row.policy_rev || g.base_policy_rev !== row.policy_rev) return done(refuse("stale_policy", "the permanent policy changed since the request was made", { policy_rev: row.policy_rev }));
      if (action.stop_epoch !== state.stop_epoch || g.stop_epoch !== state.stop_epoch) return done(refuse("stale_stop", "an emergency stop or switch change happened since the request was made", { stop_epoch: state.stop_epoch }));
      if (g.generation !== row.generation) return done(refuse("stale_generation", "the grant belongs to an earlier connection", { generation: row.generation }));
      if (action.grant_rev !== g.grant_rev) return done(refuse("stale_grant", "the grant changed since the request was made", { grant_rev: g.grant_rev, end_at: g.end_at }));
      // blocker 2: the CURRENT revision must carry its approved canonical terms; a mismatch is refused (no new hash,
      // no elevation) - Extend never launders altered terms into a new approved revision
      if (g.terms_hash !== termsHash(g,sign)) return done(refuse("terms_mismatch", "the stored grant does not match its approved terms; nothing was extended"));
      { const cv = validatePatch(g.patch, row.profile, { now, admit: true, default_tier:defTier, max_repos: LIMIT_CEILINGS.ADD_REPOS_CEILING });
        if (!cv.ok || stable(cv.patch) !== stable(g.patch)) return done(refuse("terms_mismatch", "the stored grant does not match its approved terms; nothing was extended")); }
      if (g.end_at === null) return done(refuse("no_deadline", "this grant runs until it is ended; there is nothing to extend"));
      // add_minutes null = turn it into an "until ended" grant (only while no maximum is configured)
      const add = action.add_minutes;
      const unlimited = L.max_total_minutes === null;
      if (add === null ? !unlimited : !isSafePos(add) || add < L.min_minutes || (!unlimited && add > L.max_total_minutes))
        return done(refuse("bad_duration", unlimited ? `add_minutes: ${L.min_minutes} or more whole minutes, or null (until ended)` : `add_minutes: ${L.min_minutes}..${L.max_total_minutes} whole minutes`));
      const oldEnd = instant(g.end_at), startMs = instant(g.start_at);
      // capped by a configured maximum from the start AND by the connection end date that applies while it runs
      const cap = Math.min(unlimited ? Infinity : startMs + L.max_total_minutes * MIN, expiryMs(row.profile, g.patch));
      const want = add === null ? Infinity : endAfter(oldEnd, add);
      if (Number.isNaN(want)) return done(refuse("bad_duration", "the new end is not representable"));
      const newEnd = Math.min(want, cap);
      if (!(newEnd > oldEnd)) return done({ ok: true, changed: false, capped: true, grant_id: g.grant_id, grant_rev: g.grant_rev, end_at: g.end_at, effective_end_at: isoOrNull(grantCutoffMs(g)) });
      const old_end_at = g.end_at;
      // add_minutes null on a connection with a finite expires_at: the cap makes the new end that expiry (a dated
      // end_at), while start(null) keeps end_at null; the EFFECTIVE cutoff is the same expiry either way.
      g.end_at = isoOrNull(newEnd); g.grant_rev += 1;
      g.effective_end_at = isoOrNull(effectiveEndMs(g, g.before.normalized_base)); // R6
      g.terms_hash = termsHash(g,sign); // blocker 2: the approved terms of the new revision
      emit({ type: "grant-extended", event_id: `grant-extended:${g.grant_id}:${g.grant_rev}`, grant_id: g.grant_id, connection_id: g.connection_id, generation: g.generation, before_rev: g.grant_rev - 1, after_rev: g.grant_rev, grant_rev: g.grant_rev, old_end_at, new_end_at: g.end_at });
      return done({ ok: true, changed: true, capped: newEnd < want, grant_id: g.grant_id, grant_rev: g.grant_rev, old_end_at, end_at: g.end_at, effective_end_at: g.effective_end_at });
    }
    case "end": {
      const g = own(state.grants, action.grant_id) ? state.grants[action.grant_id] : null;
      if (!g || g.connection_id !== action.id) return done(refuse("unknown_grant", "no such grant for this connection"));
      if (g.state !== "active") return done(refuse("not_active", "this grant has already ended", { reason: g.reason, ended_at: g.ended_at }));
      if (g.generation !== row.generation) return done(refuse("stale_generation", "the grant belongs to an earlier connection", { generation: row.generation }));
      if (action.grant_rev !== g.grant_rev) return done(refuse("stale_grant", "the grant changed since the request was made", { grant_rev: g.grant_rev }));
      endGrant(g, "owner_ended");
      return done({ ok: true, grant_id: g.grant_id, reason: "owner_ended", ended_at: g.ended_at });
    }
    case "expire": {
      // M9: keyed on the grant. not_due is provisional (never cached); a completed expiry replays its recorded outcome.
      const g = own(state.grants, action.grant_id) ? state.grants[action.grant_id] : null;
      if (!g) return done(refuse("unknown_grant", "no such grant"), { cache: false });
      if (g.state !== "active") {
        if (g.reason === "expired") return done({ ok: true, replay: true, grant_id: g.grant_id, reason: "expired", ended_at: g.ended_at, recorded_at: g.recorded_at });
        return done(refuse("not_active", "ended by another action", { reason: g.reason, ended_at: g.ended_at }));
      }
      if (!settle(g)) return done(refuse("not_due", "the grant is not due yet", { end_at: g.end_at }), { cache: false });
      return done({ ok: true, grant_id: g.grant_id, reason: g.reason, ended_at: g.ended_at, recorded_at: g.recorded_at });
    }
    case "reconcile": {
      // M7: bounded pass over overdue / orphaned active records, soonest deadline first. Nothing due = no change.
      const due = state.active_ids.map((gid) => state.grants[gid]).filter((g) => !isLive(g))
        .sort((a, b) => { const x = grantCutoffMs(a), y = grantCutoffMs(b); return x < y ? -1 : x > y ? 1 : a.grant_id.localeCompare(b.grant_id); }); // R6: effective cutoff (Infinity-safe)
      const batch = due.slice(0, L.reconcile_batch);
      for (const g of batch) settle(g);
      return done({ ok: true, settled: batch.map((g) => g.grant_id), remaining: due.length - batch.length, changed: batch.length > 0 }, { cache: false });
    }
    case "permanent_edit": {
      const m = mergeEdit(row, action.edit, defTier);
      if (m.error) return done(refuse(m.error, m.error === "untrusted_replace" ? "a full replacement needs a trusted server merge"
        : m.error === "invalid_field" ? "a value classic would refuse; nothing was changed" : m.error === "not_owned" ? "not a classic-owned field or path"
        : "edit must be {kind:\"owned\", fields | paths, form?} or {kind:\"replace\", raw, provenance}", m.field ? { field: m.field } : {}));
      if (m.noop) return done({ ok: true, noop: true, permission: false, stored: false, policy_rev: row.policy_rev, row_rev: row.row_rev, ...(active ? { kept_grant: active.grant_id } : {}) });
      const changed = changedFields(row.profile, m.profile);
      const permission = permissionKey(m.profile) !== permissionKey(row.profile); // M8
      const rawChanged = stable(m.raw) !== stable(row.raw_base) || m.stored !== row.stored;
      const before = { generation: row.generation, row_rev: row.row_rev, policy_rev: row.policy_rev };
      let ended = null;
      if (permission && active) { endGrant(active, "permanent_edit", now, { changed_fields: changed }); ended = active.grant_id; }
      if (permission) row.policy_rev += 1;
      if (permission || rawChanged) row.row_rev += 1;
      row.stored = m.stored; row.raw_base = m.raw; row.profile = m.profile;
      if (permission || rawChanged) rowEvent("row-edited", action.id, row, before, { permission, changed_fields: changed, ...(m.replace ? { full_replace: true } : {}) });
      return done({ ok: true, permission, changed_fields: changed, stored: row.stored, policy_rev: row.policy_rev, row_rev: row.row_rev, ...(ended ? { ended_grant: ended } : {}), ...(active && !permission ? { kept_grant: active.grant_id } : {}) });
    }
    case "reset": {
      // R1: identity comes from a TRUSTED directory decision for this connection and generation (the adapter derives
      // it server-side from the OAuth index + live grant, like oauth.js resetRow), never from display text.
      //   no `directory`        = an ordinary key: back to the inherited default
      //   directory.live false  = an ended / revoked sign-in: back to the inherited default
      //   directory.live true   = a live sign-in: stays listed with its ACTUAL current label (renamed or not) at the
      //                           current default tier
      if (own(action, "profile") || own(action, "keep_label")) return done(refuse("bad_reset", "reset takes no profile or label; it returns the connection to the default"));
      const dir = action.directory;
      if (dir !== undefined && (!isObj(dir) || dir.source !== "oauth_directory" || dir.connection_id !== action.id || dir.generation !== row.generation || typeof dir.live !== "boolean"
        || (dir.name !== undefined && dir.name !== null && typeof dir.name !== "string")))
        return done(refuse("bad_reset", "directory must be the trusted OAuth directory decision for this connection and generation"));
      let ended = null;
      if (active) { endGrant(active, "reset"); ended = active.grant_id; }
      const before = { generation: row.generation, row_rev: row.row_rev, policy_rev: row.policy_rev };
      // R1 round E = classic oauth.js resetRow: a non-empty label is kept VERBATIM (no length cut); a blank one gets the
      // generated fallback from the trusted directory's client name ("OAuth: <name>" | "OAuth: sign-in"), cut to 120.
      const label = row.profile.label ? row.profile.label : `OAuth: ${(dir && dir.name) || "sign-in"}`.slice(0, 120);
      const raw = dir && dir.live ? { tier: defTier, label } : null;
      Object.assign(row, { generation: row.generation + 1, policy_rev: row.policy_rev + 1, row_rev: row.row_rev + 1, stored: !!raw, raw_base: raw, profile: normalizeProfile(raw || {}, defTier) });
      rowEvent("row-reset", action.id, row, before, { new_generation: row.generation });
      return done({ ok: true, generation: row.generation, ...(ended ? { ended_grant: ended } : {}) });
    }
    case "delete":
    case "revoke": {
      const reason = type === "revoke" ? "revoked" : "deleted";
      let ended = null;
      if (active) { endGrant(active, reason); ended = active.grant_id; }
      const before = { generation: row.generation, row_rev: row.row_rev, policy_rev: row.policy_rev };
      state.rows[action.id] = { generation: row.generation + 1, deleted: true };
      rowEvent("row-" + reason, action.id, state.rows[action.id], before, { new_generation: row.generation + 1 });
      return done({ ok: true, ...(ended ? { ended_grant: ended } : {}) });
    }
    case "stop":
    case "disable_feature": {
      const isStop = type === "stop";
      if (isStop && state.stop_active === true) return done(refuse("already_stopped", "an emergency stop is already active"));
      if (!isStop && state.feature_enabled === false) return done(refuse("already_disabled", "timed access is already switched off"));
      const reason = isStop ? "emergency_stop" : "feature_disabled";
      // M7: only LIVE grants (at most max_active of the <= hard_max_active indexed records); overdue/orphaned records
      // are left for `reconcile` (they already grant nothing: the deadline / generation check stops them at admission).
      const ended = [];
      for (const gid of state.active_ids.slice().sort()) {
        const g = state.grants[gid];
        if (isLive(g)) { endGrant(g, reason); ended.push(gid); }
      }
      if (isStop) state.stop_active = true; else state.feature_enabled = false;
      state.stop_epoch += 1;
      emit({ type: isStop ? "stop" : "feature-off", event_id: `${isStop ? "stop" : "feature-off"}:${state.stop_epoch}`, before_rev: state.stop_epoch - 1, after_rev: state.stop_epoch, ended: ended.slice() });
      return done({ ok: true, stop_epoch: state.stop_epoch, stop_active: state.stop_active, feature_enabled: state.feature_enabled, ended, remaining: state.active_ids.length });
    }
    case "resume":
    case "enable_feature": {
      const isResume = type === "resume";
      // R2: a reopening command is bound to the closed interval the owner reviewed: expected_epoch must equal the
      // epoch the Stop / switch-off produced (it stays the same while that interval is closed). A command prepared for
      // an earlier interval (another tab resumed and someone stopped again) is stale: no change, no events.
      // Conservative: any other fence change during the interval (e.g. feature-off while stopped) also makes it stale.
      // R2 round E: the first Enable of a fresh model (emptyState, epoch 0) reviews epoch 0; a Resume always follows a
      // Stop, so its interval epoch is >= 1. Missing / mismatched / stale stay refused.
      if (!isVer(action.expected_epoch, isResume ? 1 : 0) || action.expected_epoch !== state.stop_epoch) return done(refuse("stale_stop", "the stop / switch state changed since this was reviewed; reload and confirm again", { stop_epoch: state.stop_epoch, stop_active: state.stop_active, feature_enabled: state.feature_enabled }));
      if (isResume && state.stop_active !== true) return done(refuse("not_stopped", "no emergency stop is active"));
      if (!isResume && state.feature_enabled === true) return done(refuse("already_enabled", "timed access is already switched on"));
      if (isResume) state.stop_active = false; else state.feature_enabled = true;
      state.stop_epoch += 1;
      emit({ type: isResume ? "resume" : "feature-on", event_id: `${isResume ? "resume" : "feature-on"}:${state.stop_epoch}`, before_rev: state.stop_epoch - 1, after_rev: state.stop_epoch });
      return done({ ok: true, stop_epoch: state.stop_epoch, stop_active: state.stop_active, feature_enabled: state.feature_enabled });
    }
  }
  return done(refuse("unknown_action", "unknown action"));
}
