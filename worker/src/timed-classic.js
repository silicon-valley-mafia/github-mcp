// Timed access, step 3a: classic -> model TRANSLATION (pure; not imported by the Worker, no binding, no hook).
// Plan: agent-webchat-logs handoff/agents/gaOA01/2026-12-17-timed-step3-plan.md sections 2 and 6.
// Classic alone decides. These functions read a COPY of classic data and return the pure model's shapes:
//   translateExpiry(v)            raw expires_at -> { kind: "absent" | "none" | "at", value } or uncomparable
//   translateRow(classic, id, o)  one classic row (stored or inherited) -> the model's row record
//   translateEdit(body, o)        a classic connection save (whole form) or a partial edit -> the model's edit
// Rules (plan section 2):
//   - expires_at: "" -> null; explicit null stays null; a valid date keeps its INSTANT (canonical UTC ISO); an
//     omitted partial-edit field stays omitted. Raw types are checked BEFORE any normalization: false, 0, other
//     numbers, booleans, objects, arrays and unparseable strings are "uncomparable" - never "no expiry".
//   - stored vs inherited is preserved; a stored row without a valid tier keeps inheriting the default tier; the
//     seed tier (classic one-time seed: full) is kept because it is a stored tier.
//   - nothing else is copied: no labels, no opaque top-level or nested extensions, no history / paused / OAuth
//     material, no credential values (classic rows hold token NAMES only; values never enter a row).
//   - the input is never mutated; KV is never rewritten (this file has no I/O at all).
import { normalizeProfile, TIERS, DEFAULT_TIER, parseIdleDays, parseWorkflowWrites, parseExtraTokens, parseTokenChoice, parseTokenAccess, tokenAccessProblem } from "./profiles.js";
import { parseFullAppPolicy } from "./full-app.js";

// The classic editor's owned fields (admin.js connection form). The test pins this list against the model's own
// CLASSIC_OWNED export so the two can never drift silently.
export const CLASSIC_FIELDS = Object.freeze(["tier", "enabled", "label", "expires_at", "allow_tools", "deny_tools", "repos", "write_branches", "deny_paths", "api_rules",
  "listing", "calls_per_minute", "oauth_idle_days", "workflow_writes", "extra_tokens", "token_choice", "token_access", "full_app", "copy_needs_workflows"]);
// Presentation text that is never copied into the model (a rename keeps a grant; the model does not need it).
export const NOT_COPIED = Object.freeze(["label"]);
export const COPIED_FIELDS = Object.freeze(CLASSIC_FIELDS.filter((k) => !NOT_COPIED.includes(k)));

const ID_RE = /^[a-f0-9]{16}$/;
// step 3c: classic's tier list, for the shadow seed's default_tier check (the shadow object imports only this file)
export const CLASSIC_TIERS = Object.freeze([...TIERS]);

// Shared by the shadow store and admin, including for legacy notes without a success timestamp.
export function reconcileOutcome(s) {
  if (s.failed === true) return "failed";
  if (s.partial === true || s.seed_refused !== 0 || s.stale_grant > 0 || s.skipped > 0
    || ![s.deleted, s.seeded, s.skipped].every(Number.isSafeInteger)
    || (s.gate !== undefined && !["applied", "adopted", "noted", "in_sync", "duplicate", "replay"].includes(s.gate))) return "partial";
  return "success";
}
const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const MAX_MS = 8.64e15;
const uncomparable = (field, reason) => ({ ok: false, uncomparable: true, field, reason });

// Raw expires_at -> { ok:true, kind, value } | uncomparable. Checked on the RAW value, before normalizeProfile (which
// would turn false / 0 / "" into null = "never expires", and keep a junk string that classic then treats as expired).
export function translateExpiry(v, { present = true } = {}) {
  if (!present || v === undefined) return { ok: true, kind: "absent" };
  if (v === null || v === "") return { ok: true, kind: "none", value: null };
  if (typeof v !== "string") return uncomparable("expires_at", "bad_type");
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_MS) return uncomparable("expires_at", "bad_date");
  return { ok: true, kind: "at", value: new Date(ms).toISOString() };
}

const validTierOrDefault = (t) => (TIERS.includes(t) ? t : DEFAULT_TIER);

// One classic row -> the model's row record { generation, policy_rev, row_rev, stored, raw_base, profile }.
//   classic       the stored classic profile (data.connections[id]) or undefined/null when the row inherits
//   id            server-derived 16-hex connection id (never client text)
//   generation    server-derived generation (>= 1)
//   default_tier  the deployment's default tier (classic profileFor: the DEFAULT_TIER variable, else read-only)
export function translateRow(classic, id, { generation = 1, default_tier = DEFAULT_TIER, policy_rev = 1, row_rev = 1 } = {}) {
  if (typeof id !== "string" || !ID_RE.test(id)) return { ok: false, code: "bad_id" };
  if (!Number.isSafeInteger(generation) || generation < 1 || !Number.isSafeInteger(policy_rev) || policy_rev < 1 || !Number.isSafeInteger(row_rev) || row_rev < 1) return { ok: false, code: "bad_revision" };
  const def = validTierOrDefault(default_tier);
  if (classic === undefined || classic === null) {
    return { ok: true, id, row: { generation, policy_rev, row_rev, stored: false, raw_base: null, profile: normalizeProfile({}, def) } };
  }
  if (!isObj(classic)) return uncomparable("row", "bad_type");
  const ex = translateExpiry(classic.expires_at, { present: own(classic, "expires_at") });
  if (!ex.ok) return ex;
  // the classic view of every OTHER field is classic's own normalizer (that is what classic enforces)
  const n = normalizeProfile(classic, def);
  const raw = {};
  for (const k of COPIED_FIELDS) {
    if (k === "tier") { if (TIERS.includes(classic.tier)) raw.tier = classic.tier; continue; } // no valid tier = inherits the default
    if (k === "expires_at") { raw.expires_at = ex.kind === "at" ? ex.value : null; continue; }
    raw[k] = structuredClone(n[k]); // canonical value: opaque nested members (e.g. full_app.*) are not carried
  }
  return { ok: true, id, row: { generation, policy_rev, row_rev, stored: true, raw_base: raw, profile: normalizeProfile(raw, def) } };
}

// step 3c fix 1: a translated row's tier INHERITS the default when it is not stored or its stored copy pins no valid
// tier (classic profileFor: normalizeProfile(stored, DEFAULT_TIER)); retierProfile = that row's profile under a new default.
export function inheritsTier(row) { return !row || row.stored !== true || !isObj(row.raw_base) || !TIERS.includes(row.raw_base.tier); }
export function retierProfile(row, default_tier) { return normalizeProfile(row && row.stored === true && isObj(row.raw_base) ? row.raw_base : {}, validTierOrDefault(default_tier)); }

// Classic's own input checks for a connection save (admin.js POST /admin/api/connection), in classic's order. Returns
// the field classic refuses (400) or null. expires_at is checked by translateExpiry instead (stricter: see above).
function classicRefusal(p) {
  if (p.tier !== undefined && !TIERS.includes(p.tier)) return "tier";
  if (p.expires_at && !Number.isFinite(Date.parse(p.expires_at))) return "expires_at";
  if (parseIdleDays(p.oauth_idle_days) === undefined) return "oauth_idle_days";
  if (parseWorkflowWrites(p.workflow_writes) === undefined) return "workflow_writes";
  if (parseExtraTokens(p.extra_tokens) === undefined) return "extra_tokens";
  if (parseTokenChoice(p.token_choice) === undefined) return "token_choice";
  if (parseTokenAccess(p.token_access) === undefined) return "token_access";
  if (tokenAccessProblem(p)) return "token_choice";
  if (parseFullAppPolicy(p.full_app) === undefined) return "full_app";
  return null;
}

// A classic edit -> the model's permanent-edit object.
//   profile       the classic profile object the page sent (b.profile)
//   partial       false (default) = classic's whole-form save: an omitted field means its default, EXCEPT tier,
//                 which classic takes from the row's current effective tier (normalizeProfile(p, current.tier));
//                 true = only the supplied fields change; an omitted field stays omitted (never cleared)
//   current_tier  the row's current effective tier (needed for a whole-form save without a tier)
// Result: { ok:true, edit } | { ok:false, classic_refused:true, field } (classic answers 400) | uncomparable.
export function translateEdit(profile, { partial = false, current_tier } = {}) {
  if (!isObj(profile)) return { ok: false, classic_refused: true, field: "profile" };
  const refused = (field) => ({ ok: false, classic_refused: true, field });
  // classic's order: tier first, then expires_at. The expiry's RAW type is checked BEFORE any coercion (Date.parse /
  // String on an object can throw, or read an object as a date): a non-string, non-null value is uncomparable; a
  // string classic cannot parse is classic's own 400.
  if (profile.tier !== undefined && !TIERS.includes(profile.tier)) return refused("tier");
  const ex = translateExpiry(profile.expires_at, { present: own(profile, "expires_at") });
  if (!ex.ok) return ex.reason === "bad_date" ? refused("expires_at") : ex;
  const fields = {};
  try {
    const bad = classicRefusal(profile); // the remaining checks, with classic's own validators, in classic's order
    if (bad) return refused(bad);
    const supplied = (k) => own(profile, k) && profile[k] !== undefined;
    for (const k of COPIED_FIELDS) {
      if (!supplied(k)) continue;
      if (k === "expires_at") { fields.expires_at = ex.value; continue; }
      // the value classic will store for this field (classic's normalizer, one field at a time); never opaque members
      fields[k] = structuredClone(normalizeProfile({ [k]: profile[k] }, DEFAULT_TIER)[k]);
    }
    if (!partial && !supplied("tier")) {
      if (!TIERS.includes(current_tier)) return { ok: false, code: "current_tier_required" };
      fields.tier = current_tier;
    }
  } catch {
    return uncomparable("profile", "throws"); // a value classic's own parsers cannot even read: never a decision
  }
  // A committed classic whole-form save STORES the row (admin.js: data.connections[id] = normalizeProfile(p, tier)),
  // tier included, even when the values equal the inherited ones: create_override keeps that stored bit, so a later
  // default-tier change does not move this row (classic keeps the stored tier). A partial edit never creates one.
  return { ok: true, edit: partial ? { kind: "owned", fields } : { kind: "owned", fields, form: true, create_override: true } };
}
