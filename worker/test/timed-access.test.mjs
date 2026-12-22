// Timed access step 2 (pure model): worker/src/timed-access.js. Clock injected; no KV/env/fetch. Table-driven.
// Round A adds the gaOA01 PR #437 must-fixes M1-M5 and the review's missed faults (before-image, rename, cap no-op,
// recorded_at, event ids, live cap, refusal leaves state unchanged).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import nodePath from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { normalizeProfile, glob } from "../src/profiles.js";
import {
  DEFAULT_LIMITS, LIMIT_CEILINGS, checkLimits, bulkCheck, RAISABLE, PATCH_KEYS, tokenIdentities, termsHash, permissionView, PERMISSION_FIELDS, matchKey, TERMINAL_REASONS, CLASSIC_OWNED, resolveLimits, validatePatch, applyPatch, timedDecision, effectiveProfile, admit,
  emptyState, rowFrom, activeGrantOf, applyTimed, fingerprint, loadState, permissionKey, SET_LIKE,
} from "../src/timed-access.js";

const T0 = Date.parse("2026-12-16T09:00:00.000Z");
const MIN = 60000;
const ID = "aaaaaaaaaaaaaaaa", ID2 = "bbbbbbbbbbbbbbbb";
const BASE = normalizeProfile({ tier: "read-only", label: "Ana", repos: ["team/docs"], full_app: { max_risk: 2, allow: ["perm:issues"], deny: ["delete-*"] } });
const deepFreeze = (o) => { if (o && typeof o === "object") { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };
function world(rows = { [ID]: BASE, [ID2]: normalizeProfile({ tier: "read-only", label: "Bo" }) }, opts = {}) {
  const s = emptyState({ feature_enabled: true, ...opts });
  for (const [id, p] of Object.entries(rows)) s.rows[id] = rowFrom(p);
  return s;
}
function run(state, steps, limits) {
  const receipts = [], events = [];
  for (const [action, now] of steps) {
    const before = JSON.stringify(state);
    const r = applyTimed(deepFreeze(state), action, { now, limits });
    assert.equal(JSON.stringify(state), before, "input state never mutated");
    receipts.push(r.receipt); events.push(...r.events); state = r.state;
  }
  return { state, receipts, events };
}
const start = (extra = {}) => ({ type: "start", request_id: "r-start", id: ID, generation: 1, base_rev: 1, stop_epoch: 0, duration_minutes: 240, patch: { tier: "read-write" }, ...extra });
const started = (now = T0, extra = {}, s = world()) => run(s, [[start(extra), now]]);
const ctxOf = (state, id = ID, now) => ({ now, stop_epoch: state.stop_epoch, generation: state.rows[id].generation, policy_rev: state.rows[id].policy_rev, connection_id: id, stop_active: state.stop_active, feature_enabled: state.feature_enabled });
const eff = (state, now, id = ID) => admit(state, id, now);
const form = (p, rid = "r-edit", extra = {}) => ({ type: "permanent_edit", request_id: rid, id: ID, generation: 1, base_rev:1, edit: { kind: "owned", fields: p, form: true }, ...extra });
const partial = (fields, rid = "r-edit", extra = {}) => ({ type: "permanent_edit", request_id: rid, id: ID, generation: 1, base_rev:1, edit: { kind: "owned", fields }, ...extra });
// everything except the receipts map (a refusal may add its own receipt, nothing else)
const core = (s) => JSON.stringify({ ...s, receipts: undefined });

// ---------- limits ----------
test("limits (owner Q1/Q6): defaults, configurable, no duration ceiling, high named code ceilings", () => {
  assert.deepEqual(DEFAULT_LIMITS, { default_minutes: 60, min_minutes: 1, max_total_minutes: null, max_active: 20, hard_max_active: 50, add_repos_max: 50, bulk_rows: 50, receipt_days: 7, history_days:30, reconcile_batch: 20 });
  assert.deepEqual(LIMIT_CEILINGS, { ADD_REPOS_CEILING: 1000, MAX_ACTIVE_CEILING: 1000, HARD_MAX_ACTIVE_CEILING: 1000, BULK_ROWS_CEILING: 1000, RECEIPT_DAYS_CEILING: 30, HISTORY_DAYS_CEILING:365, RECONCILE_BATCH_CEILING: 1000 });
  assert.ok(Object.isFrozen(LIMIT_CEILINGS));
  assert.deepEqual(resolveLimits(), DEFAULT_LIMITS);
  assert.deepEqual(resolveLimits({ max_total_minutes: 480, max_active: 5, default_minutes: 30 }), { ...DEFAULT_LIMITS, max_total_minutes: 480, max_active: 5, default_minutes: 30 });
  assert.equal(resolveLimits({ max_total_minutes: 1440 }).max_total_minutes, 1440, "a configured maximum still works");
  assert.equal(resolveLimits({ max_total_minutes: null }).max_total_minutes, null, "explicit no maximum");
  for (const [input, key, want] of [
    [{ max_total_minutes: 99999999 }, "max_total_minutes", 99999999], [{ default_minutes: 5000 }, "default_minutes", 5000], [{ default_minutes: 5000, max_total_minutes: 1440 }, "default_minutes", 1440],
    [{ max_active: 500 }, "max_active", 50], [{ max_active: 500, hard_max_active: 800 }, "max_active", 500], [{ hard_max_active: 5000, max_active: 5000 }, "max_active", 1000],
    [{ hard_max_active: 5000 }, "hard_max_active", 1000], [{ max_active: 51, hard_max_active: 51 }, "max_active", 51],
    [{ bulk_rows: 51 }, "bulk_rows", 51], [{ bulk_rows: 1000 }, "bulk_rows", 1000], [{ bulk_rows: 1001 }, "bulk_rows", 1000],
    [{ reconcile_batch: 99 }, "reconcile_batch", 99], [{ reconcile_batch: 5000 }, "reconcile_batch", 1000],
    [{ max_active: -1 }, "max_active", 20], [{ max_active: 2.5 }, "max_active", 20], [{ min_minutes: "5" }, "min_minutes", 1], [{ receipt_days: 99 }, "receipt_days", 30],
    [{ max_total_minutes: 0 }, "max_total_minutes", null], [{ max_total_minutes: "60" }, "max_total_minutes", null], [{ bulk_rows: 2 ** 60 }, "bulk_rows", 50],
  ]) assert.equal(resolveLimits(input)[key], want, JSON.stringify(input));
  assert.deepEqual(TERMINAL_REASONS, ["expired", "owner_ended", "permanent_edit", "reset", "deleted", "revoked", "emergency_stop", "feature_disabled"]);
});

for(const field of ['repos','deny_tools'])test(`S5e-04 ${field} bounds raw entries before deduplication`,()=>{
  const deny=field==='deny_tools';
  const base=deny?normalizeProfile({deny_tools:['a','b']}):BASE;
  const room=1000+(deny?2:1);
  const list=Array(room*2).fill(deny?'a':'team/docs');
  if(!deny)list[0]='team/new';
  const check=()=>validatePatch({[field]:list},base,{now:T0});
  assert.equal(check().ok,true);
  list.push(list[0]);
  assert.equal(check().code,'bad_value');
});

// ---------- validatePatch ----------
test("validatePatch: step-2 shorthands (tier, add_repos, App risk) still behave; the old V1-only refusals are now per-field raise rules", () => {
  const open = normalizeProfile({ tier: "read-only" });
  const off = normalizeProfile({ tier: "read-only", enabled: false, repos: ["a/b"] });
  const fifty = Array.from({ length: 50 }, (_, i) => "team/r" + i);
  const rows = [
    [{ tier: "read-write" }, BASE, true], [{ tier: "full" }, BASE, true], [{ tier: "read-only" }, BASE, "not_a_raise"], [{ tier: "admin" }, BASE, "bad_tier"],
    [{ add_repos: ["team/api"] }, BASE, true], [{ add_repos: ["team/api", "Team/Web"] }, BASE, true],
    [{ add_repos: fifty }, BASE, true], [{ add_repos: [...fifty, "team/r50"] }, BASE, "bad_repos"], // default add_repos_max 50
    [{ add_repos: ["team/*"] }, BASE, "bad_repo"], [{ add_repos: ["team/a?"] }, BASE, "bad_repo"], [{ add_repos: ["justname"] }, BASE, "bad_repo"],
    [{ add_repos: ["team/a..b"] }, BASE, "bad_repo"], [{ add_repos: ["team/.."] }, BASE, "bad_repo"], [{ add_repos: ["team/" + "x".repeat(101)] }, BASE, "bad_repo"],
    [{ add_repos: ["team/docs"] }, BASE, "already_allowed"], [{ add_repos: ["TEAM/DOCS"] }, BASE, "already_allowed"],
    [{ add_repos: ["x/y", "X/Y"] }, BASE, "duplicate_repo"], [{ add_repos: [] }, BASE, "bad_repos"], [{ add_repos: "team/api" }, BASE, "bad_repos"],
    [{ add_repos: ["team/api"] }, open, "not_restricted"],
    [{ full_app_max_risk: 4 }, BASE, true], [{ full_app_max_risk: 2 }, BASE, "not_a_raise"], [{ full_app_max_risk: 6 }, BASE, "bad_risk"], [{ full_app_max_risk: 3 }, open, "app_off"],
    [{ tier: "full", add_repos: ["team/api"], full_app_max_risk: 5 }, BASE, true],
    // formerly V1 refusals, now owner Q2 raise rules
    [{ expires_at: "2099-01-01T00:00:00.000Z" }, BASE, "not_a_raise"], [{ oauth_idle_days: 0 }, BASE, true], [{ enabled: true }, off, "enable_row"],
    [{ token_access: ["main"] }, BASE, "not_a_raise"], [{ token_choice: "user" }, BASE, "not_a_raise"], [{ extra_tokens: "all" }, BASE, true],
    [{ deny_tools: [] }, BASE, "not_restricted"], [{ workflow_writes: "on" }, BASE, true], [{ tier: "full", label: "x" }, BASE, "not_permission"],
    [{ add_repos: ["team/api"], repos: ["team/docs", "team/x"] }, BASE, "duplicate_field"], [{ full_app_max_risk: 4, full_app: "4" }, BASE, "duplicate_field"],
    [{}, BASE, "empty_patch"], [null, BASE, "bad_patch"], [["tier"], BASE, "bad_patch"], [{ tier: "full" }, off, "row_disabled"], [{ tier: "full" }, null, "bad_base"],
    [{ toString: "x" }, BASE, "not_allowed"], [Object.create({ tier: "full" }), BASE, "empty_patch"], // own keys only
  ];
  for (const [patch, base, want] of rows) {
    const r = validatePatch(patch, base, { now: T0 });
    if (want === true) assert.equal(r.ok, true, JSON.stringify(patch) + " " + JSON.stringify(r));
    else { assert.equal(r.ok, false, JSON.stringify(patch)); assert.equal(r.code, want, JSON.stringify(patch) + " -> " + r.code); }
  }
  assert.equal(validatePatch({ tier: "full" }, BASE).code, "bad_clock", "eligibility needs a clock");
  assert.equal(validatePatch({ tier: "full" }, normalizeProfile({ ...BASE, expires_at: "2026-12-16T08:00:00Z" }), { now: T0 }).code, "row_expired");
  assert.equal(validatePatch({ tier: "full" }, normalizeProfile({ expires_at: "2026-12-16T09:00:00.000Z" }), { now: T0 }).code, "row_expired", "expires_at == now is expired");
  assert.equal(validatePatch({ tier: "full" }, normalizeProfile({ expires_at: "garbage" }), { now: T0 }).code, "row_expired");
});

test("applyPatch: elevated view keeps every other field (non-default credential/allow/deny settings too)", () => {
  const rich = normalizeProfile({ ...BASE, token_access: ["main"], token_choice: "user", extra_tokens: "none", allow_tools: ["get_*"], deny_tools: ["delete_*"], calls_per_minute: 9 });
  const e = applyPatch(rich, { tier: "full", add_repos: ["team/api"], full_app_max_risk: 4 });
  assert.deepEqual(e, { ...rich, tier: "full", repos: ["team/docs", "team/api"], full_app: { max_risk: 4, allow: ["perm:issues"], deny: ["delete-*"] } });
});

// ---------- admission ----------
test("admission: elevated ONLY when every condition holds; boundaries; any invalid metadata -> the exact base", () => {
  const { state } = started();
  const g = activeGrantOf(state, ID);
  const base = state.rows[ID].profile;
  const ctx = (o = {}) => ({ ...ctxOf(state, ID, T0 + MIN), ...o });
  const elevated = { ...base, tier: "read-write" };
  assert.deepEqual(effectiveProfile(base, g, ctx()), elevated);
  const end = Date.parse(g.end_at);
  const cases = [
    ["start_at == now", { now: T0 }, {}, elevated], ["1 ms before start", { now: T0 - 1 }, {}, base], ["1 ms before end", { now: end - 1 }, {}, elevated],
    ["now == end_at", { now: end }, {}, base], ["after end", { now: end + 1 }, {}, base],
    ["other generation", { generation: 2 }, {}, base], ["other stop epoch", { stop_epoch: 1 }, {}, base], ["other policy rev", { policy_rev: 2 }, {}, base],
    // M1: identity is mandatory - missing is distinct from explicitly different
    ["connection_id missing", { connection_id: undefined }, {}, base], ["connection_id different", { connection_id: ID2 }, {}, base],
    ["connection_id not 16-hex", { connection_id: "AAAAAAAAAAAAAAAA" }, {}, base],
    // M2: Stop / feature-off gates are mandatory inputs; unknown = no elevation
    ["stop active", { stop_active: true }, {}, base], ["stop unknown", { stop_active: undefined }, {}, base],
    ["feature off", { feature_enabled: false }, {}, base], ["feature unknown", { feature_enabled: undefined }, {}, base],
    // M1: negative / unsafe / non-integer versions never match
    ["negative versions everywhere", { generation: -1, policy_rev: -1, stop_epoch: -1 }, { generation: -1, base_policy_rev: -1, stop_epoch: -1 }, base],
    ["unsafe integer versions", { generation: 2 ** 53, policy_rev: 2 ** 53 }, { generation: 2 ** 53, base_policy_rev: 2 ** 53 }, base],
    ["clock NaN", { now: NaN }, {}, base], ["clock missing", { now: undefined }, {}, base], ["clock unrepresentable", { now: 9e15 }, {}, base],
    ["grant ended", {}, { state: "ended" }, base], ["grant state junk", {}, { state: "ACTIVE" }, base],
    ["grant_id missing", {}, { grant_id: undefined }, base], ["grant_id of another connection", {}, { grant_id: `tg_${ID2}_1_1` }, base],
    ["grant_id generation mismatch", {}, { grant_id: `tg_${ID}_2_1` }, base], ["grant connection_id missing", {}, { connection_id: undefined }, base],
    ["start_at garbage", {}, { start_at: "garbage" }, base], ["end_at garbage", {}, { end_at: "garbage" }, base], ["end_at missing", {}, { end_at: undefined }, base],
    // owner Q1: no duration ceiling; null end = until ended
    ["8 days (no hard ceiling)", { now: T0 + MIN }, { end_at: new Date(T0 + 11520 * MIN).toISOString(), effective_end_at: undefined }, elevated],
    ["until ended (end_at null)", { now: T0 + 5e5 * MIN }, { end_at: null, effective_end_at: null }, elevated],
    ["end_at empty string", {}, { end_at: "" }, base],
    ["end before start", { now: T0 + MIN }, { start_at: new Date(T0 + 2 * MIN).toISOString(), end_at: new Date(T0 + MIN).toISOString() }, base],
    ["generation as string", {}, { generation: "1" }, base], ["epoch missing", {}, { stop_epoch: undefined }, base], ["rev as float", {}, { base_policy_rev: 1.5 }, base],
    ["grant_rev 0", {}, { grant_rev: 0 }, base], ["patch tampered: credentials", {}, { patch: { token_access: ["main"] } }, base],
    ["patch tampered: lower tier", {}, { patch: { tier: "read-only" } }, base], ["patch tampered: wildcard repo", {}, { patch: { add_repos: ["*/*"] } }, base],
    ["patch tampered: null", {}, { patch: null }, base], ["grant is an array", {}, null, base],
  ];
  for (const [name, c, gpatch, want] of cases) {
    const gg = gpatch === null ? [g] : { ...g, ...gpatch };
    if (want === elevated && gpatch) gg.terms_hash = termsHash(gg); // these cases are about the interval; terms re-bound
    const d = timedDecision(base, gg, ctx(c));
    assert.deepEqual(d.profile, want, name);
    assert.equal(d.elevated, want === elevated, name);
    if (want === base) assert.equal(d.profile, base, name + ": the exact same base object");
  }
  // M1: a missing identity is its own refusal, distinct from a different one
  assert.equal(timedDecision(base, g, ctx({ connection_id: undefined })).reason, "no_identity");
  assert.equal(timedDecision(base, g, ctx({ connection_id: ID2 })).reason, "bad_grant_id");
  assert.equal(timedDecision(base, g, ctx({ stop_active: undefined })).reason, "stopped");
  assert.equal(timedDecision(base, g, ctx({ feature_enabled: undefined })).reason, "feature_off");
  for (const [name, b] of [["disabled", { ...base, enabled: false }], ["expires_at == now", { ...base, expires_at: new Date(T0 + MIN).toISOString() }], ["expires garbage", { ...base, expires_at: "x" }]]) {
    assert.deepEqual(effectiveProfile(b, g, ctx()), b, name);
  }
  assert.equal(effectiveProfile(base, null, ctx()), base);
});

test("admit (M1): one snapshot; two rows with identical counters never share a grant; missing row = unavailable, not ordinary access", () => {
  const { state } = started();
  // both rows have generation 1, policy_rev 1, the same epoch: only identity separates them
  assert.deepEqual([state.rows[ID].generation, state.rows[ID].policy_rev], [state.rows[ID2].generation, state.rows[ID2].policy_rev]);
  assert.equal(admit(state, ID, T0 + MIN).elevated, true);
  assert.equal(admit(state, ID2, T0 + MIN).elevated, false);
  const g = activeGrantOf(state, ID);
  assert.equal(timedDecision(state.rows[ID2].profile, g, ctxOf(state, ID2, T0 + MIN)).elevated, false, "ID's grant presented for ID2");
  assert.deepEqual(admit(state, "cccccccccccccccc", T0), { available: false, profile: null, elevated: false, reason: "no_row" });
  assert.equal(admit(state, "not-an-id", T0).available, false);
  assert.equal(admit(state, "__proto__", T0).available, false);
  const del = run(state, [[{ type: "delete", request_id: "d", id: ID, generation: 1 }, T0 + MIN]]).state;
  assert.deepEqual(admit(del, ID, T0 + 2 * MIN), { available: false, profile: null, elevated: false, reason: "no_row" });
});

test("effective end = the EARLIER of grant end and the connection's expires_at", () => {
  const exp = new Date(T0 + 30 * MIN).toISOString();
  const { state, receipts } = run(world({ [ID]: normalizeProfile({ ...BASE, expires_at: exp }) }), [[start(), T0]]);
  assert.equal(receipts[0].end_at, new Date(T0 + 240 * MIN).toISOString());
  assert.equal(receipts[0].effective_end_at, exp);
  assert.equal(eff(state, T0 + 30 * MIN - 1).elevated, true);
  assert.equal(eff(state, T0 + 30 * MIN).elevated, false, "connection end wins");
});

// ---------- start ----------
test("start: server-derived times; before-image = stored bit + revision reference + permission fields only (no raw row); no edit to the row", () => {
  const raw = { tier: "read-only", label: "Ana", repos: ["team/docs"], future_ext: { k: 1 } };
  const s0 = emptyState({ feature_enabled: true });
  s0.rows[ID] = rowFrom(raw); // explicitly stored, sparse, opaque field
  s0.rows[ID2] = rowFrom(null); // inherited default
  s0.rows[ID2].profile = normalizeProfile({ repos: [] }); // same as default
  const { state, receipts, events } = run(s0, [[start(), T0], [start({ id: ID2, request_id: "r2", patch: { tier: "full" } }), T0]]);
  const g1 = state.grants[receipts[0].grant_id], g2 = state.grants[receipts[1].grant_id];
  assert.deepEqual(Object.keys(g1).sort(), ["actor_ref", "base_policy_rev", "before", "connection_id", "effective_end_at", "end_at", "generation", "grant_id", "grant_rev", "patch", "request_id", "start_at", "state", "stop_epoch", "terms_hash"].sort());
  assert.equal(g1.start_at, "2026-12-16T09:00:00.000Z");
  assert.equal(g1.end_at, "2026-12-16T13:00:00.000Z");
  const permOnly = (x) => { const { label, listing, ...r } = normalizeProfile(x); return r; }; // independent of the module's list
  assert.deepEqual(g1.before, { stored: true, policy_rev: 1, row_rev: 1, normalized_base: permOnly(raw) });
  assert.deepEqual(g2.before, { stored: false, policy_rev: 1, row_rev: 1, normalized_base: permOnly({}) });
  assert.equal(JSON.stringify(g1).includes("future_ext"), false, "opaque row data is not copied into the grant");
  assert.equal(g1.terms_hash, termsHash(g1));
  assert.deepEqual(state.rows, s0.rows, "permanent rows untouched by Start");
  assert.deepEqual(events.map((e) => e.event_id), [`grant-started:${g1.grant_id}`, `grant-started:${g2.grant_id}`]);
  // Ana's example: at 13:00 UTC the write tier is gone, the permanent read-only stays
  assert.equal(eff(state, Date.parse("2026-12-16T12:59:59.999Z")).profile.tier, "read-write");
  assert.equal(eff(state, Date.parse("2026-12-16T13:00:00.000Z")).profile.tier, "read-only");
  assert.equal(run(world(), [[start({ duration_minutes: undefined }), T0]]).receipts[0].end_at, new Date(T0 + 60 * MIN).toISOString());
});

test("start refusals table; a refusal changes NOTHING but its own receipt (rows, grants, epoch, seq, events)", () => {
  const expiredRow = world({ [ID]: normalizeProfile({ ...BASE, expires_at: new Date(T0).toISOString() }) });
  const offRow = world({ [ID]: normalizeProfile({ ...BASE, enabled: false }) });
  const featureOff = world(undefined, { feature_enabled: false });
  const stopped = run(world(), [[{ type: "stop", request_id: "s" }, T0 - MIN]]).state;
  for (const [name, s, action, code, limits] of [
    ["stale generation", world(), start({ generation: 2 }), "stale_generation"], ["missing generation", world(), start({ generation: undefined }), "stale_generation"],
    ["stale base rev", world(), start({ base_rev: 0 }), "stale_policy"], ["missing base rev", world(), start({ base_rev: undefined }), "stale_policy"],
    ["stale stop epoch", world(), start({ stop_epoch: 1 }), "stale_stop"], ["missing stop epoch", world(), start({ stop_epoch: undefined }), "stale_stop"],
    ["duration 0", world(), start({ duration_minutes: 0 }), "bad_duration"], ["duration float", world(), start({ duration_minutes: 1.5 }), "bad_duration"],
    ["duration over a configured max (rejected, not clamped)", world(), start({ duration_minutes: 1441 }), "bad_duration", { max_total_minutes: 1440 }],
    ["duration over owner max", world(), start({ duration_minutes: 61 }), "bad_duration", { max_total_minutes: 60 }],
    ["until-ended while a max is configured", world(), start({ duration_minutes: null }), "bad_duration", { max_total_minutes: 60 }],
    ["unrepresentable duration", world(), start({ duration_minutes: 2 ** 52 }), "bad_duration"], ["duration as string", world(), start({ duration_minutes: "60" }), "bad_duration"],
    ["expired row (== now)", expiredRow, start(), "row_expired"], ["disabled row", offRow, start(), "row_disabled"],
    ["credential VALUE in patch", world(), start({ patch: { token: "ghp_x" } }), "credentials"], ["credential narrowing is not a raise", world(), start({ patch: { token_access: ["main"] } }), "not_a_raise"], ["unknown connection", world(), start({ id: "cccccccccccccccc" }), "unknown_connection"],
    ["bad id", world(), start({ id: "nope" }), "bad_id"], ["no request_id", world(), start({ request_id: undefined }), "request_id_required"],
    ["feature off (M2)", featureOff, start(), "feature_disabled"], ["stop active (M2)", stopped, start({ stop_epoch: 1 }), "stopped"],
    ["free-text actor (M5)", world(), start({ actor_ref: "Ana <ana@example.com>" }), "bad_actor"],
  ]) {
    const r = applyTimed(s, action, { now: T0, limits });
    assert.equal(r.receipt.ok, false, name);
    assert.equal(r.receipt.code, code, name + " -> " + r.receipt.code);
    assert.equal(core(r.state), core(s), name + ": state unchanged");
    assert.deepEqual(r.events, [], name);
  }
  assert.equal(run(world(), [[start({ duration_minutes: 1 }), T0]]).receipts[0].ok, true, "min 1 minute");
  assert.equal(run(world(), [[start({ duration_minutes: 1440 }), T0]], { max_total_minutes: 1440 }).receipts[0].ok, true, "a configured max is inclusive");
  assert.equal(run(world(), [[start({ duration_minutes: 525600 }), T0]]).receipts[0].ok, true, "a year: no maximum by default");
});

test("start: one active grant per generation; identical retry = same receipt; reused request_id refused", () => {
  const { state, receipts, events } = run(world(), [[start(), T0], [start(), T0 + 5 * MIN], [start({ request_id: "r-other" }), T0 + 6 * MIN], [start({ duration_minutes: 60 }), T0 + 7 * MIN]]);
  assert.deepEqual(receipts[1], receipts[0], "same receipt, same end_at, same `at`");
  assert.equal(receipts[2].code, "active_grant");
  assert.equal(receipts[3].code, "request_id_reused");
  assert.equal(Object.keys(state.grants).length, 1);
  assert.equal(events.length, 1, "a retry emits no event");
});

test("start: live cap enforced by the reducer - 20/21 by default, 50/51 at the configured ceiling, freed capacity, orphans excluded", () => {
  const ids = Array.from({ length: 52 }, (_, i) => i.toString(16).padStart(16, "0"));
  const s = world(Object.fromEntries(ids.map((id) => [id, BASE])));
  const steps = (n, extra = {}) => ids.slice(0, n).map((id, i) => [start({ id, request_id: "r" + i, ...extra }), T0]);
  let { receipts } = run(s, steps(21));
  assert.deepEqual(receipts.map((r) => r.ok).lastIndexOf(true), 19);
  assert.equal(receipts[20].code, "too_many_grants");
  ({ receipts } = run(s, steps(51), { max_active: 60 })); // clamped to the hard 50
  assert.equal(receipts.filter((r) => r.ok).length, 50);
  assert.equal(receipts[50].code, "too_many_grants");
  // capacity frees when a grant ends
  const full = run(s, steps(20));
  const freed = run(full.state, [[{ type: "end", request_id: "e", id: ids[0], generation: 1, grant_id: full.receipts[0].grant_id, grant_rev: 1 }, T0 + MIN], [start({ id: ids[20], request_id: "late" }), T0 + MIN]]);
  assert.equal(freed.receipts[1].ok, true);
  // expired-but-unsettled and orphaned (row deleted) grants hold no slot
  const short = run(s, steps(3, { duration_minutes: 1 }), { max_active: 3 });
  assert.equal(run(short.state, [[start({ id: ids[3], request_id: "x" }), T0 + MIN]], { max_active: 3 }).receipts[0].ok, true);
  const orphan = structuredClone(run(s, steps(3), { max_active: 3 }).state);
  orphan.rows[ids[0]] = { generation: 2, deleted: true }; // simulate a delete whose grant cleanup is pending
  assert.equal(run(orphan, [[start({ id: ids[3], request_id: "y" }), T0 + MIN]], { max_active: 3 }).receipts[0].ok, true);
});

// ---------- extend ----------
const extOf = (r0, o = {}) => ({ type: "extend", request_id: "r-ext", id: ID, generation: 1, grant_id: r0.grant_id, grant_rev: 1, stop_epoch: 0, base_rev: 1, add_minutes: 60, ...o });
test("extend: adds to the CURRENT deadline; caps; before is never rebuilt (rename between start and extend survives)", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  // rename between Start and Extend: the live row changes, the grant's before-image must not
  const renamed = run(s1, [[partial({ label: "Ana (new)" }), T0 + 10 * MIN]]).state;
  let { state, receipts, events } = run(renamed, [[extOf(r0), T0 + 30 * MIN]]);
  assert.equal(receipts[0].old_end_at, "2026-12-16T10:00:00.000Z");
  assert.equal(receipts[0].end_at, "2026-12-16T11:00:00.000Z");
  assert.deepEqual(state.grants[r0.grant_id].before, s1.grants[r0.grant_id].before, "before = the original image");
  assert.equal(state.rows[ID].profile.label, "Ana (new)", "the live rename survives");
  assert.deepEqual(events.map((e) => [e.event_id, e.old_end_at, e.new_end_at, e.grant_rev]), [[`grant-extended:${r0.grant_id}:2`, "2026-12-16T10:00:00.000Z", "2026-12-16T11:00:00.000Z", 2]]);
  // a second extension has its own id
  ({ events } = run(state, [[extOf(r0, { request_id: "r-ext-2", grant_rev: 2 }), T0 + 31 * MIN]]));
  assert.deepEqual(events.map((e) => e.event_id), [`grant-extended:${r0.grant_id}:3`]);
  ({ receipts } = run(state, [[extOf(r0, { request_id: "r-big", grant_rev: 2, add_minutes: 1440 }), T0 + 31 * MIN]], { max_total_minutes: 1440 }));
  assert.equal(receipts[0].end_at, new Date(T0 + 1440 * MIN).toISOString());
  assert.equal(receipts[0].capped, true);
  ({ receipts } = run(state, [[extOf(r0, { request_id: "r-big2", grant_rev: 2, add_minutes: 1440 }), T0 + 31 * MIN]]));
  assert.equal(receipts[0].end_at, new Date(T0 + (120 + 1440) * MIN).toISOString(), "no maximum by default: the full addition");
  assert.equal(receipts[0].capped, false);
  ({ receipts } = run(s1, [[extOf(r0, { add_minutes: 100 }), T0]], { max_total_minutes: 120 }));
  assert.equal(receipts[0].end_at, new Date(T0 + 120 * MIN).toISOString());
  const exp = new Date(T0 + 90 * MIN).toISOString();
  const w = run(world({ [ID]: normalizeProfile({ ...BASE, expires_at: exp }) }), [[start({ duration_minutes: 60 }), T0], [extOf(r0), T0 + MIN]]);
  assert.equal(w.receipts[1].end_at, exp);
});

test("extend at the cap (A2): ok, changed:false, capped:true, both deadlines, same revision, replay = same receipt, no events", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  const L = { max_total_minutes: 1440 }; // a configured maximum
  const toCap = run(s1, [[extOf(r0, { add_minutes: 1440 }), T0]], L);
  const capEnd = new Date(T0 + 1440 * MIN).toISOString();
  const { state, receipts, events } = run(toCap.state, [[extOf(r0, { request_id: "r-2", grant_rev: 2 }), T0 + 1], [extOf(r0, { request_id: "r-2", grant_rev: 2 }), T0 + 2]], L);
  assert.equal(receipts[0].ok, true);
  assert.equal(receipts[0].changed, false);
  assert.equal(receipts[0].capped, true);
  assert.equal(receipts[0].end_at, capEnd);
  assert.equal(receipts[0].effective_end_at, capEnd);
  assert.equal(receipts[0].grant_rev, 2);
  assert.deepEqual(receipts[1], receipts[0]);
  assert.equal(state.grants[r0.grant_id].grant_rev, 2);
  assert.deepEqual(events, []);
});

test("extend refusals (M3): preconditions REQUIRED and checked against the grant; at/after expiry = settled, no resurrection", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  for (const [name, a, code] of [
    ["stale grant_rev", extOf(r0, { grant_rev: 2 }), "stale_grant"], ["stale epoch", extOf(r0, { stop_epoch: 1 }), "stale_stop"], ["stale policy", extOf(r0, { base_rev: 2 }), "stale_policy"],
    ["missing base_rev", extOf(r0, { base_rev: undefined }), "stale_policy"], ["missing stop_epoch", extOf(r0, { stop_epoch: undefined }), "stale_stop"],
    ["missing generation", extOf(r0, { generation: undefined }), "stale_generation"], ["wrong generation", extOf(r0, { generation: 2 }), "stale_generation"],
    ["bad add", extOf(r0, { add_minutes: 0 }), "bad_duration"], ["other grant", extOf(r0, { grant_id: "tg_x" }), "unknown_grant"],
  ]) {
    const r = applyTimed(s1, a, { now: T0 + MIN });
    assert.equal(r.receipt.code, code, name);
    assert.equal(core(r.state), core(s1), name + ": nothing changed");
  }
  // a grant whose captured epoch/policy no longer matches cannot be extended even with current request values
  const skew = structuredClone(s1); skew.rows[ID].policy_rev = 2; // row moved on, grant captured rev 1
  assert.equal(applyTimed(skew, extOf(r0, { base_rev: 2 }), { now: T0 + MIN }).receipt.code, "stale_policy");
  const skew2 = structuredClone(s1); skew2.stop_epoch = 1; // fence moved on, grant captured epoch 0
  assert.equal(applyTimed(skew2, extOf(r0, { stop_epoch: 1 }), { now: T0 + MIN }).receipt.code, "stale_stop");
  for (const now of [T0 + 60 * MIN, T0 + 61 * MIN]) {
    const { state, receipts, events } = run(s1, [[extOf(r0), now]]);
    assert.equal(receipts[0].code, "not_active", String(now));
    assert.equal(receipts[0].reason, "expired");
    assert.equal(state.grants[r0.grant_id].ended_at, new Date(T0 + 60 * MIN).toISOString(), "effective end, not the request time");
    assert.deepEqual(events.map((e) => e.reason), ["expired"]);
  }
});

// ---------- end / expire ----------
test("end now: unique event; duplicate = recorded result; old request cannot end a newer grant; NO copy-back of before", () => {
  const { state: s1, receipts: [r0] } = started();
  const end = (o = {}) => ({ type: "end", request_id: "r-end", id: ID, generation: 1, grant_id: r0.grant_id, grant_rev: 1, ...o });
  const { state, receipts, events } = run(s1, [
    [end(), T0 + MIN], [end(), T0 + 2 * MIN], [start({ request_id: "r-start-2", duration_minutes: 30 }), T0 + 3 * MIN],
    [end(), T0 + 4 * MIN], [end({ request_id: "r-end-again" }), T0 + 5 * MIN],
  ]);
  assert.equal(receipts[0].reason, "owner_ended");
  assert.deepEqual(receipts[1], receipts[0]);
  assert.deepEqual(receipts[3], receipts[0]);
  assert.equal(receipts[4].code, "not_active");
  assert.equal(state.grants[receipts[2].grant_id].state, "active", "the newer grant is untouched");
  assert.deepEqual(events.filter((e) => e.type === "grant-ended").map((e) => e.event_id), [`grant-ended:${r0.grant_id}`]);
  // rename during the lease, then End: the CURRENT row (label, raw, stored bit) stays - no restore of the old label
  const renamed = run(s1, [[partial({ label: "Ana (renamed)" }), T0 + MIN]]).state;
  const ended = run(renamed, [[end(), T0 + 2 * MIN]]).state;
  assert.deepEqual(ended.rows[ID], renamed.rows[ID]);
  assert.equal(ended.rows[ID].raw_base.label, "Ana (renamed)");
  assert.equal(admit(ended, ID, T0 + 2 * MIN).profile.label, "Ana (renamed)");
  assert.equal(applyTimed(s1, end({ grant_rev: 2 }), { now: T0 }).receipt.code, "stale_grant");
  assert.equal(applyTimed(s1, end({ generation: undefined }), { now: T0 }).receipt.code, "stale_generation", "M3: end is generation-scoped");
});

test("expire: only when due; == deadline is due; late cron records ended_at (deadline) and recorded_at (processing) separately", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  const ex = { type: "expire", grant_id: r0.grant_id };
  assert.equal(applyTimed(s1, ex, { now: T0 + 60 * MIN - 1 }).receipt.code, "not_due");
  const late = T0 + 75 * MIN;
  const { state, receipts, events } = run(s1, [[ex, late], [ex, late + MIN]]);
  assert.equal(receipts[0].reason, "expired");
  assert.equal(receipts[1].ok, true, "M9: a replay of a completed expiry returns the recorded outcome");
  assert.equal(receipts[1].replay, true);
  assert.deepEqual([receipts[1].ended_at, receipts[1].recorded_at], [receipts[0].ended_at, receipts[0].recorded_at]);
  const g = state.grants[r0.grant_id];
  assert.equal(g.ended_at, new Date(T0 + 60 * MIN).toISOString());
  assert.equal(g.recorded_at, new Date(late).toISOString());
  assert.deepEqual(events.map((e) => [e.event_id, e.ended_at, e.recorded_at, e.actor]), [[`grant-ended:${r0.grant_id}`, g.ended_at, g.recorded_at, "system/cron"]]);
});

// ---------- permanent edits (M4) ----------
test("S6d: inherited tier, pattern counts and fault classification preserve the permanent fallback",()=>{
  assert.equal(validatePatch({tier:"read-write"},{enabled:true},{now:T0,default_tier:"full"}).ok,false);
  const tooMany=validatePatch({repos:["team/docs","org/a","org/b"]},BASE,{now:T0,max_repos:1});
  assert.match(tooMany.error,/entries.*patterns/);
  const faults=[];
  const broken={get state(){throw new TypeError("private diagnostic")}};
  const r=timedDecision(BASE,broken,{...ctxOf(world(),ID,T0),onFault:kind=>faults.push(kind)});
  assert.equal(r.profile,BASE);
  assert.equal(r.reason,"invalid");
  assert.deepEqual(faults,["TypeError"]);
});
test("S6d: a missing or stale revision cannot edit a row or settle its active grant",()=>{
  const {state}=started();
  for(const guard of [{},{expected_row_rev:2},{base_rev:2},{expected_row_rev:1,base_rev:2}]){
    const edit=partial({tier:"full"});delete edit.base_rev;
    const r=applyTimed(state,{...edit,...guard},{now:T0+MIN});
    assert.equal(r.receipt.ok,false);
    assert.match(r.receipt.error,/reload/i);
    assert.equal(core(r.state),core(state));
    assert.deepEqual(r.events,[]);
  }
  const edit=partial({tier:"full"});delete edit.base_rev;
  assert.ok(applyTimed(state,{...edit,expected_row_rev:1},{now:T0+MIN}).receipt.ok);
});
test("permanent_edit (M4): rename of a sparse raw row keeps opaque top-level + nested members; form save keeps them; client extras never installed", () => {
  const raw = { tier: "read-only", label: "Ana", repos: ["team/docs"], grant_ext: { until: "x" }, full_app: { max_risk: 2, allow: [], deny: [], future_member: "keep" } };
  const s = emptyState({ feature_enabled: true }); s.rows[ID] = rowFrom(raw);
  const { state: s1, receipts: [r0] } = started(T0, {}, s);
  // partial rename
  let { state, receipts, events } = run(s1, [[partial({ label: "Ana (renamed)", grant_ext: "client", stolen: 1 }), T0 + MIN]]);
  assert.deepEqual(state.rows[ID].raw_base, { ...raw, label: "Ana (renamed)" }, "only the owned label changed; opaque kept; client extras ignored");
  assert.equal(receipts[0].permission, false);
  assert.equal(receipts[0].kept_grant, r0.grant_id);
  assert.equal(state.rows[ID].policy_rev, 1);
  assert.equal(state.rows[ID].row_rev, 2);
  assert.equal(admit(state, ID, T0 + 2 * MIN).elevated, true, "a rename keeps the timer");
  assert.equal(admit(state, ID, T0 + 2 * MIN).profile.label, "Ana (renamed)");
  assert.deepEqual(events.map((e) => e.type), ["row-edited"]);
  // whole classic form: all owned fields replaced, opaque top-level and nested full_app members kept
  ({ state } = run(s1, [[form({ ...normalizeProfile(raw), label: "Form", full_app: { max_risk: 3, allow: [], deny: [], future_member: "client" } }), T0 + MIN]]));
  const r = state.rows[ID].raw_base;
  assert.equal(r.grant_ext.until, "x");
  assert.equal(r.full_app.future_member, "keep", "server-owned nested member kept, client value ignored");
  assert.equal(r.full_app.max_risk, 3);
  assert.deepEqual(Object.keys(r).sort(), [...CLASSIC_OWNED, "grant_ext"].sort());
  assert.equal(activeGrantOf(state, ID), null, "a real permission edit (App risk) ended the grant");
});

test("permanent_edit (M4): inherited vs stored rows with equal policy; a no-op keeps inheritance; explicit override; trusted replace only", () => {
  const s = emptyState({ feature_enabled: true });
  s.rows[ID] = rowFrom(null); // inherited
  s.rows[ID2] = rowFrom({ ...normalizeProfile({}) }); // explicitly stored, same effective policy
  assert.deepEqual(s.rows[ID].profile, s.rows[ID2].profile);
  const noop = { kind: "owned", fields: normalizeProfile({}), form: true };
  let { state, receipts, events } = run(s, [[{ type: "permanent_edit", request_id: "n1", id: ID, generation: 1, base_rev:1, edit: noop }, T0], [{ type: "permanent_edit", request_id: "n2", id: ID2, generation: 1, base_rev:1, edit: noop }, T0]]);
  assert.equal(receipts[0].noop, true);
  assert.deepEqual(state.rows[ID], s.rows[ID], "inherited row stays inherited: stored:false, raw null, same revisions");
  assert.deepEqual(state.rows[ID2], s.rows[ID2], "stored row unchanged too");
  assert.deepEqual(events, []);
  // a deliberate legacy explicit save may create an override - modelled separately
  ({ state, receipts } = run(s, [[{ type: "permanent_edit", request_id: "n3", id: ID, generation: 1, base_rev:1, edit: { ...noop, create_override: true } }, T0]]));
  assert.equal(state.rows[ID].stored, true);
  assert.equal(receipts[0].permission, false);
  // inherited policy resolves against the CURRENT default tier, not the row's previous tier
  const s2 = emptyState({ feature_enabled: true, default_tier: "read-write" }); s2.rows[ID] = rowFrom({ tier: "full", label: "x" });
  ({ state } = run(s2, [[{ type: "permanent_edit", request_id: "n4", id: ID, generation: 1, base_rev:1, edit: { kind: "owned", fields: { label: "y" }, form: true } }, T0]]));
  assert.equal(state.rows[ID].profile.tier, "read-write");
  // full replacement needs trusted provenance
  assert.equal(applyTimed(s, { type: "permanent_edit", request_id: "n5", id: ID, generation: 1, base_rev:1, edit: { kind: "replace", raw: { tier: "full" } } }, { now: T0 }).receipt.code, "untrusted_replace");
  const rep = applyTimed(s, { type: "permanent_edit", request_id: "n6", id: ID, generation: 1, base_rev:1, edit: { kind: "replace", raw: { tier: "full", opaque: 1 }, provenance: "server_merge" } }, { now: T0 });
  assert.deepEqual(rep.state.rows[ID].raw_base, { tier: "full", opaque: 1 });
  assert.equal(rep.events[0].full_replace, true);
  // a raw profile instead of a typed edit is refused
  assert.equal(applyTimed(s, { type: "permanent_edit", request_id: "n7", id: ID, generation: 1, base_rev:1, profile: { tier: "full" } }, { now: T0 }).receipt.code, "bad_edit");
  // version-aware guard honoured
  assert.equal(applyTimed(s, { type: "permanent_edit", request_id: "n8", id: ID, generation: 1, edit: noop, expected_row_rev: 9 }, { now: T0 }).receipt.code, "stale_row");
});

test("permanent_edit: a permission edit ends the grant BEFORE applying, with typed changed fields (A7); disable included", () => {
  const { state: s1, receipts: [r0] } = started();
  for (const [name, p, field] of [["repos", { ...BASE, repos: ["team/docs", "team/api"] }, "repos"], ["tier", { ...BASE, tier: "full" }, "tier"], ["deny", { ...BASE, deny_tools: ["x"] }, "deny_tools"], ["disable", { ...BASE, enabled: false }, "enabled"]]) {
    const { state, receipts, events } = run(s1, [[form(p), Date.parse("2026-12-16T12:00:00Z")]]);
    assert.equal(receipts[0].permission, true, name);
    assert.equal(receipts[0].ended_grant, r0.grant_id, name);
    assert.deepEqual(events.map((e) => e.type), ["grant-ended", "row-edited"], name + ": ended before the edit");
    assert.equal(events[0].reason, "permanent_edit");
    assert.deepEqual(events[0].changed_fields, [field], name);
    assert.equal(state.rows[ID].policy_rev, 2, name);
    assert.deepEqual(admit(state, ID, Date.parse("2026-12-16T14:00:00Z")).profile, normalizeProfile(p, "read-only"), name + ": the deliberate edit wins");
  }
  assert.equal(applyTimed(s1, { ...form({ ...BASE, tier: "full" }), generation: undefined }, { now: T0 }).receipt.code, "stale_generation", "M3");
  assert.equal(applyTimed(s1, { ...form({ ...BASE, tier: "full" }), generation: 2 }, { now: T0 }).receipt.code, "stale_generation");
});

test("equal timestamps: a due deadline settles BEFORE a later admin action, and that action still happens", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  const due = T0 + 60 * MIN;
  for (const [name, action, offset, wantReason, check] of [
    ["permission edit at the deadline", form({ ...BASE, tier: "full" }, "e"), 0, "expired", (s) => s.rows[ID].profile.tier === "full"],
    ["end now at the deadline", { type: "end", request_id: "e", id: ID, generation: 1, grant_id: r0.grant_id, grant_rev: 1 }, 0, "expired", (s, r) => r.code === "not_active"],
    ["stop 1 ms before", { type: "stop", request_id: "e" }, -1, "emergency_stop", (s) => s.stop_active === true],
    ["reset at the deadline", { type: "reset", request_id: "e", id: ID, generation: 1 }, 0, "expired", (s) => s.rows[ID].generation === 2],
    ["delete at the deadline", { type: "delete", request_id: "e", id: ID, generation: 1 }, 0, "expired", (s) => s.rows[ID].deleted === true],
    ["permission edit 1 ms before", form({ ...BASE, tier: "full" }, "e"), -1, "permanent_edit", (s) => s.rows[ID].profile.tier === "full"],
  ]) {
    const { state, events, receipts } = run(s1, [[action, due + offset]]);
    assert.equal(state.grants[r0.grant_id].reason, wantReason, name);
    assert.equal(events.filter((e) => e.type === "grant-ended").length, 1, name);
    assert.equal(events[0].type, "grant-ended", name + ": settlement first");
    assert.ok(check(state, receipts[0]), name + ": the admin action took effect");
  }
  // M7 + A10: Stop at the deadline touches only LIVE grants; the due one already grants nothing and is settled as
  // `expired` (deadline wins) by the bounded reconcile step, with its effective deadline and the real recording time
  const st = run(s1, [[{ type: "stop", request_id: "e" }, due]]);
  assert.deepEqual(st.receipts[0].ended, []);
  assert.equal(st.state.stop_active, true);
  assert.equal(admit(st.state, ID, due).elevated, false);
  const rc = run(st.state, [[{ type: "reconcile" }, due + 5 * MIN]]);
  assert.equal(rc.state.grants[r0.grant_id].reason, "expired");
  assert.equal(rc.state.grants[r0.grant_id].ended_at, new Date(due).toISOString());
  assert.equal(rc.state.grants[r0.grant_id].recorded_at, new Date(due + 5 * MIN).toISOString());
});

// ---------- stop / resume / feature (M2) ----------
test("stop (M2): ends ALL active grants with unique ids; blocks Start AND admission until an explicit Resume; Resume never reissues", () => {
  const { state: s1, receipts } = run(world(), [[start(), T0], [start({ id: ID2, request_id: "r2", patch: { tier: "full" } }), T0]]);
  const { state, receipts: [rs], events } = run(s1, [[{ type: "stop", request_id: "r-stop" }, T0 + MIN]]);
  assert.equal(rs.stop_epoch, 1);
  assert.equal(rs.stop_active, true);
  assert.deepEqual(events.map((e) => e.event_id), [...[receipts[0].grant_id, receipts[1].grant_id].map((g) => "grant-ended:" + g).sort(), "stop:1"]);
  assert.deepEqual(events.map((e) => e.reason), ["emergency_stop", "emergency_stop", undefined]);
  // a Start with the NEW epoch is refused while stopped (the old test expected success here)
  assert.equal(applyTimed(state, start({ request_id: "r-new", stop_epoch: 1 }), { now: T0 + 3 * MIN }).receipt.code, "stopped");
  // a forged active grant at the current epoch still cannot elevate while stopped
  const forged = structuredClone(state); Object.assign(forged.grants[receipts[0].grant_id], { state: "active", stop_epoch: 1 }); forged.active_ids.push(receipts[0].grant_id);
  assert.equal(loadState(forged).ok, true, "the forged state is structurally valid: the Stop gate must do the refusing");
  assert.equal(admit(forged, ID, T0 + 2 * MIN).elevated, false);
  assert.equal(applyTimed(state, { type: "stop", request_id: "r-stop-2" }, { now: T0 + 4 * MIN }).receipt.code, "already_stopped");
  // explicit Resume: epoch moves on again; nothing is reissued; a Start prepared during the stop is stale
  const res = run(state, [[{ type: "resume", request_id: "r-res", expected_epoch: 1 }, T0 + 5 * MIN]]);
  assert.equal(res.receipts[0].stop_epoch, 2);
  assert.equal(res.state.stop_active, false);
  assert.deepEqual(res.events.map((e) => e.event_id), ["resume:2"], "only the resume itself - no grant event");
  for (const id of [ID, ID2]) assert.equal(admit(res.state, id, T0 + 6 * MIN).elevated, false, "no grant comes back");
  assert.equal(applyTimed(res.state, start({ request_id: "r-frozen", stop_epoch: 1 }), { now: T0 + 6 * MIN }).receipt.code, "stale_stop");
  assert.equal(applyTimed(res.state, start({ request_id: "r-fresh", stop_epoch: 2 }), { now: T0 + 6 * MIN }).receipt.ok, true);
  assert.equal(applyTimed(res.state, { type: "resume", request_id: "r-res-2", expected_epoch: 2 }, { now: T0 + 7 * MIN }).receipt.code, "not_stopped");
  // a state that does not say whether a stop is active is treated as stopped
  const unknown = structuredClone(s1); delete unknown.stop_active;
  assert.equal(admit(unknown, ID, T0 + MIN).elevated, false);
  assert.equal(applyTimed(unknown, start({ request_id: "u", id: ID2 }), { now: T0 + MIN }).receipt.code, "corrupt_state", "M10: refused as damaged, never treated as not-stopped");
});

test("feature off (M2): ends all, blocks Start and admission, delayed Starts stay refused after re-enable; default state is OFF", () => {
  assert.equal(emptyState().feature_enabled, false, "unknown/new = off");
  const { state: s1, receipts: [r0] } = started();
  const off = run(s1, [[{ type: "disable_feature", request_id: "off" }, T0 + MIN]]);
  assert.deepEqual(off.events.map((e) => [e.event_id, e.reason]), [[`grant-ended:${r0.grant_id}`, "feature_disabled"], ["feature-off:1", undefined]]);
  assert.equal(off.state.feature_enabled, false);
  assert.equal(off.state.stop_epoch, 1);
  assert.equal(applyTimed(off.state, start({ request_id: "d", stop_epoch: 1 }), { now: T0 + 2 * MIN }).receipt.code, "feature_disabled");
  const forged = structuredClone(off.state); Object.assign(forged.grants[r0.grant_id], { state: "active", stop_epoch: 1 }); forged.active_ids.push(r0.grant_id);
  assert.equal(loadState(forged).ok, true);
  assert.equal(admit(forged, ID, T0 + 2 * MIN).elevated, false);
  const on = run(off.state, [[{ type: "enable_feature", request_id: "on", expected_epoch: 1 }, T0 + 3 * MIN]]);
  assert.equal(on.state.stop_epoch, 2);
  assert.deepEqual(on.events.map((e) => e.event_id), ["feature-on:2"], "no grant event");
  assert.equal(admit(on.state, ID, T0 + 4 * MIN).elevated, false, "nothing reissued");
  assert.equal(applyTimed(on.state, start({ request_id: "delayed", stop_epoch: 1 }), { now: T0 + 4 * MIN }).receipt.code, "stale_stop", "a Start prepared while off stays refused");
  assert.equal(applyTimed(emptyState(), { type: "stop", request_id: "s" }, { now: T0 }).receipt.ok, true);
});

test("reset / delete / revoke: generation-scoped (M3), end with their reason, an old timer or request cannot attach; reset takes no caller profile", () => {
  const { state: s1, receipts: [r0] } = started();
  for (const [type, reason] of [["reset", "reset"], ["delete", "deleted"], ["revoke", "revoked"]]) {
    assert.equal(applyTimed(s1, { type, request_id: "x", id: ID }, { now: T0 + MIN }).receipt.code, "stale_generation", type + ": missing generation refused");
    const { state, receipts, events } = run(s1, [[{ type, request_id: "x", id: ID, generation: 1 }, T0 + MIN]]);
    assert.equal(receipts[0].ended_grant, r0.grant_id, type);
    assert.equal(state.grants[r0.grant_id].reason, reason);
    assert.deepEqual(events.map((e) => e.type), ["grant-ended", "row-" + (type === "reset" ? "reset" : reason)]);
    // a delayed intent for the OLD generation cannot act on the replacement
    assert.equal(applyTimed(state, { type: "permanent_edit", request_id: "late", id: ID, generation: 1, edit: { kind: "owned", fields: { tier: "full" } } }, { now: T0 + 2 * MIN }).receipt.code, type === "reset" ? "stale_generation" : "unknown_connection");
    if (type === "reset") {
      assert.deepEqual(state.rows[ID], { generation: 2, policy_rev: 2, row_rev: 2, stored: false, raw_base: null, profile: normalizeProfile({}) });
      assert.equal(timedDecision(state.rows[ID].profile, { ...state.grants[r0.grant_id], state: "active" }, ctxOf(state, ID, T0 + 2 * MIN)).elevated, false);
      assert.equal(applyTimed(state, start({ request_id: "y" }), { now: T0 + 2 * MIN }).receipt.code, "stale_generation");
    } else assert.deepEqual(state.rows[ID], { generation: 2, deleted: true });
  }
  assert.equal(applyTimed(s1, { type: "reset", request_id: "x", id: ID, generation: 1, profile: { tier: "full" } }, { now: T0 }).receipt.code, "bad_reset");
  assert.equal(applyTimed(s1, { type: "reset", request_id: "x", id: ID, generation: 1, keep_label: "OAuth: Claude" }, { now: T0 }).receipt.code, "bad_reset", "R1: labels are not identity");
});

// ---------- round C: R1 reset of a live OAuth row ----------
test("R1: reset uses a TRUSTED directory decision - renamed live sign-in keeps its actual label at the current default tier; revoked and ordinary keys become inherited", () => {
  const dir = (live, o = {}) => ({ source: "oauth_directory", connection_id: ID, generation: 1, live, ...o });
  const reset = (o = {}) => ({ type: "reset", request_id: "x", id: ID, generation: 1, ...o });
  const renamed = normalizeProfile({ tier: "full", label: "Ana's laptop", repos: ["team/docs"] }); // owner renamed it: no "OAuth: " prefix
  for (const [name, defTier, label] of [["renamed live", "read-only", "Ana's laptop"], ["renamed live, other default", "read-write", "Ana's laptop"]]) {
    const s = world({ [ID]: renamed }, { default_tier: defTier });
    const { state, events } = run(s, [[reset({ directory: dir(true) }), T0]]);
    assert.deepEqual(state.rows[ID], { generation: 2, policy_rev: 2, row_rev: 2, stored: true, raw_base: { tier: defTier, label }, profile: normalizeProfile({ tier: defTier, label }) }, name);
    assert.deepEqual(events.map((e) => e.type), ["row-reset"], name);
  }
  const prefixed = world({ [ID]: normalizeProfile({ tier: "full", label: "OAuth: Claude" }) });
  assert.equal(run(prefixed, [[reset({ directory: dir(true) }), T0]]).state.rows[ID].raw_base.label, "OAuth: Claude");
  // revoked sign-in and ordinary key: inherited default, whatever the label says
  const revoked = run(world({ [ID]: renamed }), [[reset({ directory: dir(false) }), T0]]).state.rows[ID];
  const ordinary = run(world({ [ID]: normalizeProfile({ tier: "full", label: "OAuth: looks like one" }) }), [[reset(), T0]]).state.rows[ID];
  for (const [name, r] of [["revoked", revoked], ["ordinary key with an OAuth-looking label", ordinary]]) {
    assert.deepEqual(r, { generation: 2, policy_rev: 2, row_rev: 2, stored: false, raw_base: null, profile: normalizeProfile({}) }, name);
  }
  // the decision must be the trusted one for THIS connection and generation
  const s = world({ [ID]: renamed });
  for (const [name, d] of [["other connection", dir(true, { connection_id: ID2 })], ["old generation", dir(true, { generation: 0 })], ["future generation", dir(true, { generation: 2 })],
    ["untrusted source", dir(true, { source: "client" })], ["live as string", dir("yes")], ["not an object", "live"]]) {
    const r = applyTimed(s, reset({ directory: d }), { now: T0 });
    assert.equal(r.receipt.code, "bad_reset", name);
    assert.equal(core(r.state), core(s), name + ": nothing changed");
  }
});

// ---------- receipts (M5) ----------
test("receipts (M5): only safe result metadata + a 32-hex fingerprint; refused secrets and free text are never retained anywhere", () => {
  const SECRET = "ghp_SECRETSECRETSECRET1234567890";
  const s0 = world();
  const steps = [
    [start({ request_id: "a1", patch: { token: SECRET } }), T0], // refused field carrying a value
    [start({ request_id: "a2", patch: { add_repos: [SECRET + "/*"] } }), T0], // bad_repo must not echo
    [start({ request_id: "a3", patch: { [SECRET]: 1 } }), T0], // not_allowed must not echo the key
    [start({ request_id: "a4", actor_ref: "note " + SECRET }), T0],
    [{ type: SECRET, request_id: "a5" }, T0],
    [start({ request_id: "a6", note: SECRET }), T0], // accepted start with an extra body field
    [form({ ...BASE, label: "x", secret_field: SECRET }, "a7"), T0],
  ];
  const { state, receipts, events } = run(s0, steps);
  assert.deepEqual(receipts.slice(0, 5).map((r) => r.code), ["credentials", "bad_repo", "not_allowed", "bad_actor", "unknown_action"]);
  assert.equal(receipts[5].ok, true);
  const all = JSON.stringify({ state, receipts, events });
  assert.equal(all.includes(SECRET), false, "no secret anywhere in state, receipts or events");
  for (const [k, r] of Object.entries(state.receipts)) {
    assert.match(r.fp, /^[0-9a-f]{32}$/, k);
    assert.deepEqual(Object.keys(r).sort(), ["at", "fp", "receipt"], k);
  }
  // idempotency / conflict still work with only a fingerprint
  assert.deepEqual(applyTimed(state, steps[5][0], { now: T0 + 5 * MIN }).receipt, receipts[5]);
  assert.equal(applyTimed(state, start({ request_id: "a6", note: "different" }), { now: T0 }).receipt.code, "request_id_reused");
  assert.equal(fingerprint({ a: 1, b: 2 }), fingerprint({ b: 2, a: 1 }));
  assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 2 }));
  assert.equal(applyTimed(s0, start({ request_id: "bad id with spaces" }), { now: T0 }).receipt.code, "request_id_required");
});

test("receipts (A3, provisional 7 days): an old receipt becomes a tombstone; a late retry is refused, never re-executed", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  const end = { type: "end", request_id: "e1", id: ID, generation: 1, grant_id: r0.grant_id, grant_rev: 1 };
  const s2 = run(s1, [[end, T0 + MIN]]).state;
  const later = T0 + 8 * 86400000;
  const { state, receipts } = run(s2, [[{ type: "stop", request_id: "s1" }, later], [end, later + 1]]);
  assert.deepEqual(state.receipts.e1, { fp: s2.receipts.e1.fp, at: s2.receipts.e1.at, tombstone: true });
  assert.equal(state.receipts["r-start"].tombstone, true);
  assert.equal(receipts[1].code, "request_expired");
  // a receipt of a still-active grant's start is kept
  const keep = run(started(T0, { duration_minutes: 1440 }).state, [[{ type: "resume", request_id: "noop", expected_epoch: 0 }, T0 + 86400000 + 1]], { receipt_days: 1 });
  assert.equal(keep.state.receipts["r-start"].tombstone, undefined, "active grant keeps its start receipt");
});

// ---------- round B: M6 history / event ids ----------
test("M6: two edits at the SAME instant get distinct stable ids, before/after versions, operation, actor/source, recorded time; replay adds none", () => {
  const { state: s1, receipts: [r0] } = started();
  const t = T0 + MIN;
  const { state, events } = run(s1, [[partial({ label: "one" }, "e1"), t], [partial({ repos: ["team/docs", "team/x"] }, "e2", { actor_ref: "import" }), t], [partial({ repos: ["team/docs", "team/x"] }, "e2", { actor_ref: "import" }), t]]);
  const rows = events.filter((e) => e.type === "row-edited");
  assert.equal(rows.length, 2, "the replay emitted nothing");
  assert.deepEqual(rows.map((e) => [e.event_id, e.history_id, e.before_rev, e.after_rev, e.before_policy_rev, e.after_policy_rev, e.operation_id, e.actor, e.source, e.recorded_at]), [
    [`row-edited:${ID}:1:1`, `hist:${ID}:1:1`, 1, 2, 1, 1, "e1", "admin", "admin", new Date(t).toISOString()],
    [`row-edited:${ID}:1:2`, `hist:${ID}:1:2`, 2, 3, 1, 2, "e2", "import", "import", new Date(t).toISOString()],
  ]);
  assert.deepEqual(rows.map((e) => e.changed_fields), [["label"], ["repos"]]);
  const term = events.find((e) => e.type === "grant-ended");
  assert.deepEqual([term.event_id, term.reason, term.operation_id, term.effective_end_at, term.recorded_at, term.before_rev], [`grant-ended:${r0.grant_id}`, "permanent_edit", "e2", new Date(t).toISOString(), new Date(t).toISOString(), 1]);
  // reset / delete / stop / resume ids are distinct and stable too
  const more = run(state, [[{ type: "reset", request_id: "e3", id: ID, generation: 1 }, t], [{ type: "delete", request_id: "e4", id: ID, generation: 2 }, t], [{ type: "stop", request_id: "e5" }, t], [{ type: "resume", request_id: "e6", expected_epoch: 1 }, t]]);
  assert.deepEqual(more.events.map((e) => e.event_id), [`row-reset:${ID}:1:3`, `row-deleted:${ID}:2:4`, "stop:1", "resume:2"]);
  assert.deepEqual(more.events.map((e) => e.history_id), [`hist:${ID}:1:3`, `hist:${ID}:2:4`, undefined, undefined]);
  const all = [...events, ...more.events].map((e) => e.event_id);
  assert.equal(new Set(all).size, all.length, "all ids unique");
  for (const e of [...events, ...more.events]) for (const k of ["event_id", "operation", "operation_id", "actor", "source", "recorded_at"]) assert.ok(e[k] !== undefined, `${e.type}: ${k}`);
});

// ---------- round B: M7 live set vs overdue audit work ----------
test("M7: a missed sweep cannot make Stop unbounded - records capped at 50, Stop ends only the live grant, reconcile settles 20 (or 50) per pass", () => {
  const ids = Array.from({ length: 51 }, (_, i) => (i + 1).toString(16).padStart(16, "0"));
  let s = world(Object.fromEntries(ids.map((id) => [id, BASE])));
  const steps = ids.slice(0, 50).map((id, i) => [start({ id, request_id: "s" + i, duration_minutes: 1 }), T0 + i * MIN]);
  const r = run(s, steps, { max_active: 1 });
  assert.ok(r.receipts.every((x) => x.ok), "each start found 0 live grants");
  assert.equal(r.state.active_ids.length, 50, "49 overdue + 1 live record, none reconciled");
  assert.equal(applyTimed(r.state, start({ id: ids[50], request_id: "s50", duration_minutes: 1 }), { now: T0 + 49 * MIN + 1, limits: { max_active: 1 } }).receipt.code, "too_many_grants");
  assert.equal(applyTimed(r.state, start({ id: ids[50], request_id: "s50", duration_minutes: 1 }), { now: T0 + 50 * MIN, limits: { max_active: 1 } }).receipt.code, "reconcile_pending", "hard record bound");
  const st = run(r.state, [[{ type: "stop", request_id: "stop" }, T0 + 49 * MIN + 30000]]);
  assert.deepEqual(st.receipts[0].ended, [r.receipts[49].grant_id], "only the live grant");
  assert.deepEqual(st.events.map((e) => e.type), ["grant-ended", "stop"]);
  assert.equal(st.state.active_ids.length, 49);
  for (const id of ids.slice(0, 50)) assert.equal(admit(st.state, id, T0 + 49 * MIN + 30000).elevated, false, "overdue records grant nothing");
  // bounded reconcile, soonest first, deadline kept
  const p1 = run(st.state, [[{ type: "reconcile" }, T0 + 60 * MIN]]);
  assert.equal(p1.receipts[0].settled.length, 20);
  assert.equal(p1.receipts[0].remaining, 29);
  assert.deepEqual(p1.receipts[0].settled, r.receipts.slice(0, 20).map((x) => x.grant_id));
  assert.ok(p1.events.every((e) => e.reason === "expired"));
  assert.equal(p1.state.grants[r.receipts[0].grant_id].ended_at, new Date(T0 + MIN).toISOString());
  const p2 = run(p1.state, [[{ type: "reconcile" }, T0 + 61 * MIN]], { reconcile_batch: 50 });
  assert.equal(p2.receipts[0].settled.length, 29);
  assert.equal(p2.state.active_ids.length, 0);
  const p3 = run(p2.state, [[{ type: "reconcile" }, T0 + 62 * MIN]]);
  assert.deepEqual([p3.receipts[0].settled, p3.receipts[0].changed, p3.events], [[], false, []]);
  assert.equal(core(p3.state), core(p2.state), "nothing due: no change");
  // orphans: an earlier known deadline is kept as `expired`, otherwise `revoked`; they never hold a live slot
  const o = structuredClone(started(T0, { duration_minutes: 60 }).state); o.rows[ID] = { generation: 2, deleted: true };
  assert.equal(run(o, [[{ type: "reconcile" }, T0 + MIN]]).state.grants[`tg_${ID}_1_1`].reason, "revoked");
  assert.equal(run(o, [[{ type: "reconcile" }, T0 + 61 * MIN]]).state.grants[`tg_${ID}_1_1`].reason, "expired");
});

// ---------- round B: M8 equivalent permissions ----------
test("M8: reorder / case / duplicate of set-like lists is NOT a permission edit (grant kept, policy_rev same, raw order kept); order-sensitive lists still are", () => {
  const base = normalizeProfile({ ...BASE, repos: ["team/docs", "team/web"], allow_tools: ["get_*", "list_*"], write_branches: ["agent/*", "fix/*"], api_rules: ["GET /repos/**", "POST /graphql"], deny_paths: ["a/**", "b/**"] });
  const s0 = world({ [ID]: base });
  const { state: s1, receipts: [r0] } = started(T0, {}, s0);
  for (const [name, fields] of [
    ["repos reversed", { repos: ["team/web", "team/docs"] }], ["repos case", { repos: ["Team/Docs", "TEAM/web"] }], ["repos duplicate", { repos: ["team/docs", "team/web", "team/docs"] }],
    ["allow_tools reversed", { allow_tools: ["list_*", "get_*"] }], ["write_branches reversed", { write_branches: ["fix/*", "agent/*"] }], ["api_rules reversed", { api_rules: ["POST /graphql", "GET /repos/**"] }],
  ]) {
    const { state, receipts, events } = run(s1, [[partial(fields), T0 + MIN]]);
    assert.equal(receipts[0].permission, false, name);
    assert.deepEqual(receipts[0].changed_fields, [], name);
    assert.equal(receipts[0].kept_grant, r0.grant_id, name);
    assert.equal(state.rows[ID].policy_rev, 1, name);
    assert.equal(state.rows[ID].row_rev, 2, name + ": presentation change still moves row_rev");
    const k = Object.keys(fields)[0];
    assert.deepEqual(state.rows[ID].raw_base[k], normalizeProfile({ ...base, ...fields })[k], name + ": raw keeps the new presentation");
    assert.equal(admit(state, ID, T0 + 2 * MIN).elevated, true, name);
    assert.deepEqual(events.map((e) => e.type), ["row-edited"], name);
  }
  for (const [name, fields, field] of [["repo added", { repos: ["team/docs", "team/web", "team/api"] }, "repos"], ["repo removed", { repos: ["team/docs"] }, "repos"], ["deny_paths reversed (order kept as meaningful)", { deny_paths: ["b/**", "a/**"] }, "deny_paths"]]) {
    const { receipts } = run(s1, [[partial(fields), T0 + MIN]]);
    assert.equal(receipts[0].permission, true, name);
    assert.deepEqual(receipts[0].changed_fields, [field], name);
    assert.equal(receipts[0].ended_grant, r0.grant_id, name);
  }
  assert.deepEqual(SET_LIKE, ["repos", "allow_tools", "deny_tools", "write_branches", "api_rules"]);
  assert.equal(permissionKey({ ...base, label: "x", repos: ["TEAM/WEB", "team/docs"] }), permissionKey(base));
  assert.notEqual(permissionKey({ ...base, repos: [] }), permissionKey(base), "empty list = no restriction is a real change");
});

// ---------- round B: M9 reconciliation receipts ----------
test("M9: early keyed delivery -> extension -> old deadline -> real deadline -> retries: not_due never cached, one terminal event, access ends on time", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  const ex = { type: "expire", grant_id: r0.grant_id, request_id: "cron-1" };
  const { state, receipts, events } = run(s1, [
    [ex, T0 + 30 * MIN], // early
    [extOf(r0, { add_minutes: 30 }), T0 + 40 * MIN], // deadline 10:00 -> 10:30
    [ex, T0 + 60 * MIN], // old deadline
    [ex, T0 + 90 * MIN], // real deadline
    [ex, T0 + 95 * MIN], // same keyed retry
    [{ type: "expire", grant_id: r0.grant_id }, T0 + 96 * MIN], // fresh unkeyed delivery
  ]);
  assert.deepEqual(receipts.map((r) => r.code || (r.replay ? "replay" : r.reason)), ["not_due", undefined, "not_due", "expired", "expired", "replay"].map((x, i) => (i === 1 ? receipts[1].code || undefined : x)));
  assert.equal(receipts[1].ok, true);
  assert.deepEqual(receipts[4], receipts[3], "keyed retry = the recorded result");
  assert.equal(receipts[5].ended_at, new Date(T0 + 90 * MIN).toISOString());
  assert.equal(events.filter((e) => e.type === "grant-ended").length, 1);
  assert.equal(state.grants[r0.grant_id].ended_at, new Date(T0 + 90 * MIN).toISOString());
  // access ends at the real deadline even if no reconciliation ran at all
  const ext = run(s1, [[extOf(r0, { add_minutes: 30 }), T0 + 40 * MIN]]).state;
  assert.equal(admit(ext, ID, T0 + 90 * MIN - 1).elevated, true);
  assert.equal(admit(ext, ID, T0 + 90 * MIN).elevated, false);
  // a grant ended by the owner is not reported as an expiry
  const ended = run(s1, [[{ type: "end", request_id: "o", id: ID, generation: 1, grant_id: r0.grant_id, grant_rev: 1 }, T0 + MIN]]).state;
  const r = applyTimed(ended, { type: "expire", grant_id: r0.grant_id }, { now: T0 + 61 * MIN }).receipt;
  assert.deepEqual([r.code, r.reason], ["not_active", "owner_ended"]);
});

// ---------- round B: M10 damaged state ----------
test("M10: damaged state is refused UNCHANGED (no event, no id reuse); legacy state without active_ids is derived; init is separate from load", () => {
  const good = started().state;
  const gid = Object.keys(good.grants)[0];
  const mut = (f) => { const s = structuredClone(good); f(s); return s; };
  const cases = [
    ["stop_epoch negative", (s) => { s.stop_epoch = -1; }], ["stop_epoch string", (s) => { s.stop_epoch = "0"; }], ["seq missing", (s) => { delete s.seq; }],
    ["seq rewound below a grant id (would reuse it)", (s) => { s.seq = 0; }], ["stop_active missing", (s) => { delete s.stop_active; }],
    ["feature_enabled string", (s) => { s.feature_enabled = "yes"; }], ["default_tier bogus", (s) => { s.default_tier = "god"; }], ["rows array", (s) => { s.rows = []; }],
    ["row id not 16-hex", (s) => { s.rows.XYZ = s.rows[ID]; }], ["row generation 0", (s) => { s.rows[ID].generation = 0; }], ["row stored without raw", (s) => { s.rows[ID].raw_base = null; }],
    ["row policy_rev unsafe", (s) => { s.rows[ID].policy_rev = 2 ** 53; }], ["grant key/id mismatch", (s) => { s.grants[gid].grant_id = "tg_x"; }],
    ["grant end_at not canonical", (s) => { s.grants[gid].end_at = "2026-12-16T13:00:00Z"; }], ["grant interval beyond ceiling", (s) => { s.grants[gid].end_at = new Date(T0 + 10081 * MIN).toISOString(); }],
    ["grant epoch from the future", (s) => { s.grants[gid].stop_epoch = 5; }], ["grant generation above row", (s) => { s.grants[gid].generation = 2; s.grants[`tg_${ID}_2_1`] = s.grants[gid]; delete s.grants[gid]; s.grants[`tg_${ID}_2_1`].grant_id = `tg_${ID}_2_1`; s.active_ids = [`tg_${ID}_2_1`]; }],
    ["ended without reason", (s) => { s.grants[gid].state = "ended"; s.grants[gid].ended_at = s.grants[gid].start_at; s.grants[gid].recorded_at = s.grants[gid].start_at; s.active_ids = []; }],
    ["grant state junk", (s) => { s.grants[gid].state = "paused"; }], ["active_ids missing an active grant", (s) => { s.active_ids = []; }], ["active_ids duplicate", (s) => { s.active_ids = [gid, gid]; }],
    ["receipt fp not hex", (s) => { s.receipts["r-start"].fp = "zz"; }], ["receipt at not ISO", (s) => { s.receipts["r-start"].at = "yesterday"; }],
    ["__proto__ row key (JSON)", (s) => { Object.defineProperty(s.rows, "__proto__", { value: s.rows[ID], enumerable: true, configurable: true, writable: true }); }],
  ];
  for (const [name, f] of cases) {
    const bad = mut(f);
    const snap = JSON.stringify(bad);
    const r = applyTimed(bad, start({ request_id: "x", id: ID2 }), { now: T0 + MIN });
    assert.equal(r.receipt.code, "corrupt_state", name + " -> " + r.receipt.code);
    assert.deepEqual(r.events, [], name);
    assert.equal(JSON.stringify(r.state), snap, name + ": returned unchanged");
    assert.equal(loadState(bad).ok, false, name);
    assert.deepEqual(admit(bad, ID, T0 + MIN), { available: false, profile: null, elevated: false, reason: "corrupt_state" }, name);
  }
  // legacy (round A) state without the index loads, with the index derived
  const legacy = structuredClone(good); delete legacy.active_ids;
  assert.deepEqual(loadState(legacy).state.active_ids, [gid]);
  assert.equal(admit(legacy, ID, T0 + MIN).elevated, true);
  // init vs load
  assert.equal(applyTimed(undefined, start(), { now: T0 }).receipt.code, "no_state");
  assert.equal(applyTimed(null, start(), { now: T0 }).receipt.code, "no_state");
  assert.equal(loadState(emptyState()).ok, true);
  // clock: finite but unrepresentable, wrong type -> bad_clock, never a throw
  for (const now of [8.64e15, 9e15, -9e15, Infinity, -Infinity, NaN, "123", null]) assert.equal(applyTimed(good, start({ request_id: "c" }), { now }).receipt.code, "bad_clock", String(now));
});

// ---------- round C: R2 reopen bound to the reviewed interval ----------
test("R2: two tabs - a delayed Resume / Enable for an earlier closed interval leaves the LATER gate closed; exact replay kept", () => {
  for (const [close, open, flag] of [["stop", "resume", "stop_active"], ["disable_feature", "enable_feature", "feature_enabled"]]) {
    const closedVal = flag === "stop_active" ? true : false;
    // epoch 0 -> close (1). Tab A and tab B both review epoch 1.
    const s1 = run(started().state, [[{ type: close, request_id: "c1" }, T0 + MIN]]).state;
    assert.equal(s1.stop_epoch, 1);
    const tabA = { type: open, request_id: "tab-a", expected_epoch: 1 };
    const tabB = { type: open, request_id: "tab-b", expected_epoch: 1 };
    // tab B reopens (2), then someone closes again (3)
    const { state: s3, receipts: rb } = run(s1, [[tabB, T0 + 2 * MIN], [{ type: close, request_id: "c2" }, T0 + 3 * MIN]]);
    assert.equal(rb[0].ok, true, close);
    assert.equal(s3.stop_epoch, 3);
    assert.equal(s3[flag], closedVal);
    // tab A's undelivered command arrives now: stale, no change to the gate or epoch, no events
    const late = applyTimed(s3, tabA, { now: T0 + 4 * MIN });
    assert.equal(late.receipt.code, "stale_stop", close);
    assert.deepEqual(late.events, [], close);
    assert.equal(late.state[flag], closedVal, close + ": the later gate stays closed");
    assert.equal(late.state.stop_epoch, 3);
    assert.equal(core(late.state), core(s3), close + ": nothing but its receipt");
    // tab B's exact replay returns its original receipt (no second reopen, no events)
    const replay = applyTimed(s3, tabB, { now: T0 + 5 * MIN });
    assert.deepEqual(replay.receipt, rb[0], close);
    assert.deepEqual(replay.events, []);
    assert.equal(replay.state[flag], closedVal);
    // a reopen for the CURRENT interval works; a missing expected_epoch is refused
    assert.equal(applyTimed(s3, { type: open, request_id: "fresh", expected_epoch: 3 }, { now: T0 + 6 * MIN }).receipt.ok, true);
    assert.equal(applyTimed(s3, { type: open, request_id: "bare" }, { now: T0 + 6 * MIN }).receipt.code, "stale_stop");
  }
  // conservative: a feature-off during a Stop makes a Resume prepared before it stale
  const st = run(world(), [[{ type: "stop", request_id: "s" }, T0], [{ type: "disable_feature", request_id: "d" }, T0 + 1]]).state;
  assert.equal(applyTimed(st, { type: "resume", request_id: "r", expected_epoch: 1 }, { now: T0 + 2 }).receipt.code, "stale_stop");
  assert.equal(applyTimed(st, { type: "resume", request_id: "r", expected_epoch: 2 }, { now: T0 + 2 }).receipt.ok, true);
});

// ---------- round C: R3 derived admission baseline ----------
test("R3: the baseline is derived from stored/raw_base/default; a default change without an edit applies to inherited rows only", () => {
  const s = world({ [ID]: normalizeProfile({ tier: "full", label: "stored full" }) });
  s.rows[ID2] = rowFrom(null); // inherited, cached tier read-only
  // the applicable default changes (e.g. DEFAULT_TIER) with no edit to either row
  s.default_tier = "read-write";
  assert.equal(loadState(s).ok, true, "a cached inherited tier that differs only by the default is not a contradiction");
  assert.equal(admit(s, ID2, T0).profile.tier, "read-write", "inherited row follows the new default");
  assert.equal(admit(s, ID, T0).profile.tier, "full", "stored row keeps its own tier");
  // Start uses the derived baseline too: raising the inherited row to read-write is no longer a raise
  assert.equal(applyTimed(s, start({ id: ID2, request_id: "a" }), { now: T0 }).receipt.code, "not_a_raise");
  assert.equal(applyTimed(s, start({ id: ID2, request_id: "b", patch: { tier: "full" } }), { now: T0 }).receipt.ok, true);
  // an existing grant whose raise is no longer a raise after a default change never elevates
  const g = run(world({ [ID2]: normalizeProfile({}) }), [[start({ id: ID2 }), T0]]).state;
  g.rows[ID2] = rowFrom(null); g.default_tier = "read-write";
  assert.equal(admit(g, ID2, T0 + MIN).elevated, false);
  // a raw row without a tier follows the default as well
  const sparse = world(); sparse.rows[ID] = rowFrom({ label: "no tier", repos: ["team/docs"] }); sparse.default_tier = "read-write";
  assert.equal(admit(sparse, ID, T0).profile.tier, "read-write");
});

test("R3: contradictory row copies and two active records for one (connection, generation) are refused (fail closed)", () => {
  const good = started().state;
  const gid = Object.keys(good.grants)[0];
  const mut = (f) => { const s = structuredClone(good); f(s); return s; };
  for (const [name, f] of [
    ["stored row: cached restrictions differ from raw", (s) => { s.rows[ID].profile.repos = []; }],
    ["stored row: cached tier differs from raw tier", (s) => { s.rows[ID].profile.tier = "full"; }],
    ["stored row: cached enabled differs", (s) => { s.rows[ID].profile.enabled = false; }],
    ["inherited row: cached copy has restrictions the default lacks", (s) => { s.rows[ID2].stored = false; s.rows[ID2].raw_base = null; s.rows[ID2].profile = normalizeProfile({ repos: ["x/y"] }); }],
    ["two active grants for one connection generation", (s) => {
      const g2 = { ...structuredClone(s.grants[gid]), grant_id: `tg_${ID}_1_2`, request_id: "other" };
      s.grants[g2.grant_id] = g2; s.active_ids.push(g2.grant_id); s.seq = 2;
    }],
  ]) {
    const bad = mut(f);
    const snap = JSON.stringify(bad);
    assert.equal(loadState(bad).ok, false, name);
    const r = applyTimed(bad, start({ id: ID2, request_id: "z" }), { now: T0 + MIN });
    assert.equal(r.receipt.code, "corrupt_state", name);
    assert.equal(JSON.stringify(r.state), snap, name);
    assert.deepEqual(admit(bad, ID, T0 + MIN), { available: false, profile: null, elevated: false, reason: "corrupt_state" }, name);
  }
  // supported old-generation cleanup: one active record of an OLD generation next to the current one is allowed
  const reset = run(good, [[{ type: "reset", request_id: "r", id: ID, generation: 1 }, T0 + MIN]]).state;
  const cleanup = structuredClone(reset);
  Object.assign(cleanup.grants[gid], { state: "active" }); delete cleanup.grants[gid].reason; delete cleanup.grants[gid].ended_at; delete cleanup.grants[gid].recorded_at;
  cleanup.active_ids = [gid];
  const s2 = run(cleanup, [[{ type: "start", request_id: "n", id: ID, generation: 2, base_rev: 2, stop_epoch: 0, patch: { tier: "read-write" } }, T0 + 2 * MIN]]);
  assert.equal(s2.receipts[0].ok, true, "a new grant for generation 2 next to an orphan of generation 1");
  assert.equal(loadState(s2.state).ok, true);
  assert.equal(run(s2.state, [[{ type: "reconcile" }, T0 + 3 * MIN]]).state.grants[gid].reason, "revoked", "the orphan is cleaned up");
});

// ---------- round D (gaOA01 re-review R4-R6) ----------
const paths = (p, rid = "r-path", extra = {}) => ({ type: "permanent_edit", request_id: rid, id: ID, generation: 1, base_rev:1, edit: { kind: "owned", paths: p }, ...extra });
const RISKY = { tier: "read-only", label: "Ana", repos: ["team/docs"], full_app: { max_risk: 3, allow: ["perm:issues"], deny: ["delete-*"], note: "opaque" } };
const riskyWorld = () => { const s = world(); s.rows[ID] = rowFrom(RISKY); return s; };

test("R4: classic-owned fields are an explicit editor-schema list (independent oracle, not normalizeProfile's keys)", () => {
  // the classic connection form's fields (admin.js /admin/api/connection), written out here on purpose
  assert.deepEqual([...CLASSIC_OWNED], ["tier", "enabled", "label", "expires_at", "allow_tools", "deny_tools", "repos", "write_branches", "deny_paths", "api_rules",
    "listing", "calls_per_minute", "oauth_idle_days", "workflow_writes", "extra_tokens", "token_choice", "token_access", "full_app", "copy_needs_workflows"]);
  assert.ok(Object.isFrozen(CLASSIC_OWNED));
  const src = fs.readFileSync(new URL("../src/timed-access.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /Object\.keys\(normalizeProfile/, "never derived from the normalizer");
  // a field the client sends that is not in the schema is never written
  const { state, receipts } = run(world(), [[partial({ label: "Ana 2", future_field: "x" }), T0]]);
  assert.equal(receipts[0].ok, true);
  assert.equal(state.rows[ID].raw_base.label, "Ana 2");
  assert.equal(own(state.rows[ID].raw_base, "future_field"), false);
});
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

test("R4: partial nested path vs explicit replacement vs whole-form omission (lowering App risk keeps allow/deny)", () => {
  const s0 = riskyWorld();
  const g = run(s0, [[start({ patch: { tier: "read-write" } }), T0]]);
  // 1. partial path: only max_risk changes; allow/deny + opaque member kept; permission edit ends the grant
  const a = run(g.state, [[paths({ "full_app.max_risk": 2 }), T0 + MIN]]);
  assert.equal(a.receipts[0].ok, true, JSON.stringify(a.receipts[0]));
  assert.equal(a.receipts[0].permission, true);
  assert.deepEqual(a.state.rows[ID].raw_base.full_app, { max_risk: 2, allow: ["perm:issues"], deny: ["delete-*"], note: "opaque" });
  assert.deepEqual(a.state.rows[ID].profile.full_app, { max_risk: 2, allow: ["perm:issues"], deny: ["delete-*"] });
  assert.equal(a.state.rows[ID].raw_base.label, "Ana");
  assert.deepEqual(a.state.rows[ID].raw_base.repos, ["team/docs"]);
  assert.equal(a.receipts[0].ended_grant, g.receipts[0].grant_id);
  // 2. explicit replacement of the whole field: allow/deny become what was sent (empty); opaque member kept
  const b = run(s0, [[partial({ full_app: { max_risk: 2 } }), T0]]);
  assert.equal(b.receipts[0].ok, true);
  assert.deepEqual(b.state.rows[ID].profile.full_app, { max_risk: 2, allow: [], deny: [] });
  assert.equal(b.state.rows[ID].raw_base.full_app.note, "opaque");
  // 3. whole-form omission: an omitted classic field means its default (classic save semantics)
  const c = run(s0, [[form({ tier: "read-only", label: "Ana", repos: ["team/docs"] }), T0]]);
  assert.equal(c.receipts[0].ok, true);
  assert.equal(c.state.rows[ID].profile.full_app, "off");
  // a partial path on an "off" policy starts from an empty policy; equal path value = no permission change
  const off = world(); off.rows[ID] = rowFrom({ tier: "read-only" });
  const d = run(off, [[paths({ "full_app.max_risk": 1 }), T0]]);
  assert.deepEqual(d.state.rows[ID].profile.full_app, { max_risk: 1, allow: [], deny: [] });
  const e = run(s0, [[paths({ "full_app.max_risk": 3 }), T0]]);
  assert.equal(e.receipts[0].permission, false);
  // a path edit and a whole-form save cannot be mixed; a path and a whole-field edit of the same field cannot either
  for (const edit of [{ kind: "owned", paths: { "full_app.max_risk": 2 }, form: true, fields: {} }, { kind: "owned", fields: { full_app: "off" }, paths: { "full_app.max_risk": 2 } }]) {
    const r = run(s0, [[{ type: "permanent_edit", request_id: "r-mix", id: ID, generation: 1, base_rev:1, edit }, T0]]);
    assert.equal(r.receipts[0].ok, false);
    assert.equal(core(r.state), core(s0));
  }
});

test("R4: owned inputs validated BEFORE normalization like classic; a refused value changes nothing (row, grant, events)", () => {
  const g = run(riskyWorld(), [[start(), T0]]);
  const s0 = g.state;
  const rows = [
    [partial({ expires_at: "not-a-date" }), "invalid_field", "expires_at"], [partial({ expires_at: "2026-13-45" }), "invalid_field", "expires_at"],
    [partial({ tier: "admin" }), "invalid_field", "tier"], [partial({ oauth_idle_days: "soon" }), "invalid_field", "oauth_idle_days"],
    [partial({ oauth_idle_days: 99999 }), "invalid_field", "oauth_idle_days"], [partial({ workflow_writes: "on, me/x" }), "invalid_field", "workflow_writes"],
    [partial({ extra_tokens: ["BAD NAME!"] }), "invalid_field", "extra_tokens"], [partial({ token_choice: "nope" }), "invalid_field", "token_choice"],
    [partial({ token_access: ["main", "none"] }), "invalid_field", "token_access"], [partial({ full_app: { max_risk: 9 } }), "invalid_field", "full_app"],
    [partial({ token_access: ["reserve"], token_choice: "user" }), "invalid_field", "token_choice"],
    [paths({ "full_app.max_risk": 9 }), "invalid_field", "full_app"], [paths({ "full_app.allow": ["BAD PATTERN"] }), "invalid_field", "full_app"],
    [paths({ "full_app.note": "x" }), "not_owned", "paths"], [paths({ "tier.x": 1 }), "not_owned", "paths"], [paths({ __proto__x: 1 }), "not_owned", "paths"],
    [form({ ...RISKY, expires_at: "garbage" }), "invalid_field", "expires_at"],
    [{ type: "permanent_edit", request_id: "r-rep", id: ID, generation: 1, base_rev:1, edit: { kind: "replace", provenance: "server_merge", raw: { ...RISKY, expires_at: "garbage" } } }, "invalid_field", "expires_at"],
  ];
  for (const [action, code, field] of rows) {
    const r = run(s0, [[action, T0 + MIN]]);
    assert.equal(r.receipts[0].ok, false, JSON.stringify(action.edit));
    assert.equal(r.receipts[0].code, code, JSON.stringify(action.edit));
    if (field) assert.equal(r.receipts[0].field, field);
    assert.equal(core(r.state), core(s0), "unchanged: " + JSON.stringify(action.edit));
    assert.equal(r.events.length, 0);
  }
  // valid inputs still save (no expiry = null, default idle, "off"); 2b-7: "" for expires_at is refused (null only)
  const ok = run(s0, [[partial({ expires_at: null, oauth_idle_days: "", workflow_writes: "off" }), T0 + MIN]]);
  assert.equal(ok.receipts[0].ok, true, JSON.stringify(ok.receipts[0]));
  const dated = run(s0, [[partial({ expires_at: "2027-01-01T00:00:00.000Z" }, "r-dated"), T0 + MIN]]);
  assert.equal(dated.receipts[0].ok, true);
  assert.equal(dated.receipts[0].permission, true);
});

test("R5: canonical request ids; __proto__/prototype-member names refused; a receipt can never change a prototype", () => {
  for (const rid of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "_x", ".x", "-x", ":x", "", "a".repeat(129), "a b", 7]) {
    const s0 = world();
    const r = applyTimed(s0, start({ request_id: rid }), { now: T0 });
    assert.equal(r.receipt.code, "request_id_required", String(rid));
    assert.equal(Object.getPrototypeOf(r.state.receipts), Object.prototype);
    assert.equal(Object.keys(r.state.grants).length, 0);
  }
  for (const rid of ["a", "A1", "9.x:y-z_w", "r" + "x".repeat(127)]) assert.equal(applyTimed(world(), start({ request_id: rid }), { now: T0 }).receipt.ok, true, rid);
  // a persisted receipts map with a prototype-name key is damaged state
  const s = started().state;
  const bad = JSON.parse(JSON.stringify(s).replace('"receipts":{', '"receipts":{"__proto__":{"fp":"' + "0".repeat(32) + '","at":"2026-12-16T09:00:00.000Z","tombstone":true},'));
  assert.equal(own(bad.receipts, "__proto__"), true);
  assert.equal(loadState(bad).ok, false);
  assert.equal(applyTimed(bad, start({ request_id: "r9" }), { now: T0 }).receipt.code, "corrupt_state");
});

test("R5: persisted receipts are validated + re-projected on load; serialize/reload round trip returns the same receipt", () => {
  const first = started();
  const rc = first.receipts[0];
  // round trip through JSON (what KV does): identical retry -> identical receipt, no new grant/events
  const reloaded = JSON.parse(JSON.stringify(first.state));
  assert.equal(loadState(reloaded).ok, true);
  const again = run(reloaded, [[start(), T0 + MIN]]);
  assert.deepEqual(again.receipts[0], rc);
  assert.equal(again.events.length, 0);
  assert.equal(Object.keys(again.state.grants).length, 1);
  // a second round trip after the replay is still the same
  assert.deepEqual(run(JSON.parse(JSON.stringify(again.state)), [[start(), T0 + 2 * MIN]]).receipts[0], rc);
  const entry = () => JSON.parse(JSON.stringify(first.state));
  const damage = [
    ["extra receipt field", (s) => { s.receipts["r-start"].receipt.secret = "ghp_x"; }],
    ["extra entry field", (s) => { s.receipts["r-start"].body = { token: "x" }; }],
    ["wrong request_id", (s) => { s.receipts["r-start"].receipt.request_id = "other"; }],
    ["unknown action", (s) => { s.receipts["r-start"].receipt.action = "bogus"; }],
    ["ok not boolean", (s) => { s.receipts["r-start"].receipt.ok = "yes"; }],
    ["at mismatch", (s) => { s.receipts["r-start"].receipt.at = "2026-12-16T09:00:01.000Z"; }],
    ["deep value", (s) => { s.receipts["r-start"].receipt.grant_id = { a: { b: { c: 1 } } }; }],
    ["huge string", (s) => { s.receipts["r-start"].receipt.error = "x".repeat(5000); }],
    ["tombstone extra", (s) => { s.receipts["r-start"] = { fp: s.receipts["r-start"].fp, at: s.receipts["r-start"].at, tombstone: true, receipt: {} }; }],
    ["tombstone not true", (s) => { s.receipts["r-start"] = { fp: s.receipts["r-start"].fp, at: s.receipts["r-start"].at, tombstone: 1 }; }],
    ["bad fp", (s) => { s.receipts["r-start"].fp = "zz"; }],
    ["bad key", (s) => { s.receipts["_bad"] = s.receipts["r-start"]; }],
  ];
  for (const [name, f] of damage) {
    const s = entry(); f(s);
    assert.equal(loadState(s).ok, false, name);
    const r = applyTimed(s, start(), { now: T0 + MIN });
    assert.equal(r.receipt.code, "corrupt_state", name);
    assert.deepEqual(r.state, s, name + ": unchanged");
    assert.equal(r.receipt.secret, undefined);
  }
  // re-projection: the loaded receipt is a fresh object with exactly the safe keys
  const l = loadState(entry());
  assert.deepEqual(Object.keys(l.state.receipts["r-start"]).sort(), ["at", "fp", "receipt"]);
  assert.deepEqual(l.state.receipts["r-start"].receipt, rc);
});

test("R6: the grant keeps its own effective cutoff; due ordering + terminal class use it, not the replacement row or the requested end", () => {
  // A: requested 240 min but the connection expires after 30 min -> effective 30. B: requested 60, effective 60.
  const expA = new Date(T0 + 30 * MIN).toISOString();
  const s0 = world({ [ID]: normalizeProfile({ ...BASE, expires_at: expA }), [ID2]: normalizeProfile({ tier: "read-only", label: "Bo" }) });
  const r = run(s0, [[start({ duration_minutes: 240 }), T0], [start({ id: ID2, request_id: "r-b", duration_minutes: 60 }), T0]]);
  const gA = r.receipts[0].grant_id, gB = r.receipts[1].grant_id;
  assert.equal(r.state.grants[gA].effective_end_at, expA);
  assert.equal(r.state.grants[gA].end_at, new Date(T0 + 240 * MIN).toISOString());
  assert.equal(r.state.grants[gB].effective_end_at, new Date(T0 + 60 * MIN).toISOString());
  // both overdue; a ONE-record batch settles the earlier EFFECTIVE cutoff first (A), although A's requested end is later
  const late = T0 + 300 * MIN;
  const one = run(r.state, [[{ type: "reconcile" }, late]], { reconcile_batch: 1 });
  assert.deepEqual(one.receipts[0].settled, [gA]);
  assert.equal(one.state.grants[gA].reason, "expired");
  assert.equal(one.state.grants[gA].ended_at, expA, "ended at the known cutoff");
  assert.equal(one.state.grants[gA].recorded_at, new Date(late).toISOString(), "recorded_at = processing time");
  assert.equal(one.state.grants[gB].state, "active");
  // orphan: row deleted+recreated (replacement row has no expiry) after the grant's earlier cutoff -> expired at the cutoff
  const o = run(r.state, [[{ type: "delete", request_id: "r-del", id: ID, generation: 1 }, T0 + MIN]]);
  assert.equal(o.state.grants[gA].state, "ended"); // delete ends its own grant
  const orphanState = JSON.parse(JSON.stringify(r.state));
  orphanState.rows[ID] = { ...rowFrom(normalizeProfile({ tier: "read-only" })), generation: 2 }; // replacement generation, no expiry
  const ex = run(orphanState, [[{ type: "expire", grant_id: gA }, T0 + 45 * MIN]]);
  assert.equal(ex.receipts[0].reason, "expired", JSON.stringify(ex.receipts[0]));
  assert.equal(ex.receipts[0].ended_at, expA);
  assert.equal(ex.receipts[0].recorded_at, new Date(T0 + 45 * MIN).toISOString());
  // same orphan before its cutoff -> revoked now
  const rv = run(orphanState, [[{ type: "expire", grant_id: gA }, T0 + 10 * MIN]]);
  assert.equal(rv.receipts[0].reason, "revoked");
  // admission: access ends at the effective cutoff, not the requested end
  assert.equal(eff(r.state, T0 + 30 * MIN - 1).elevated, true);
  assert.equal(eff(r.state, T0 + 30 * MIN).elevated, false);
});

test("R6: load derives the cutoff for older records and refuses a stored cutoff that contradicts the before-image", () => {
  const expA = new Date(T0 + 30 * MIN).toISOString();
  const s0 = world({ [ID]: normalizeProfile({ ...BASE, expires_at: expA }) });
  const st = run(s0, [[start({ duration_minutes: 240 }), T0]]).state;
  const gid = Object.keys(st.grants)[0];
  const legacy = JSON.parse(JSON.stringify(st)); delete legacy.grants[gid].effective_end_at;
  const l = loadState(legacy);
  assert.equal(l.ok, true);
  assert.equal(l.state.grants[gid].effective_end_at, expA);
  for (const v of [new Date(T0 + 240 * MIN).toISOString(), "garbage", 5]) {
    const bad = JSON.parse(JSON.stringify(st)); bad.grants[gid].effective_end_at = v;
    assert.equal(loadState(bad).ok, false, String(v));
  }
  const nob = JSON.parse(JSON.stringify(st)); delete nob.grants[gid].before.normalized_base;
  assert.equal(loadState(nob).ok, false);
  // extend updates the cutoff (still capped by the before-image expiry)
  const s1 = world();
  const a = run(s1, [[start({ duration_minutes: 60 }), T0]]);
  const ex = run(a.state, [[extOf(a.receipts[0], { add_minutes: 30 }), T0 + MIN]]);
  assert.equal(ex.state.grants[a.receipts[0].grant_id].effective_end_at, new Date(T0 + 90 * MIN).toISOString());
  assert.equal(ex.receipts[0].effective_end_at, new Date(T0 + 90 * MIN).toISOString());
});

// ---------- round E (gaOA01 re-review 6b81f22d: R1, R2, R4, R5) ----------
test("R2e: the first Enable of a fresh emptyState (epoch 0) is accepted with expected_epoch 0; missing / mismatched refused; replay exact", () => {
  const fresh = emptyState();
  assert.equal(fresh.stop_epoch, 0);
  assert.equal(fresh.feature_enabled, false);
  for (const ee of [undefined, 1, -1, "0", 0.5, null]) {
    const r = run(fresh, [[{ type: "enable_feature", request_id: "en-bad", expected_epoch: ee }, T0]]);
    assert.equal(r.receipts[0].code, "stale_stop", String(ee));
    assert.equal(r.state.feature_enabled, false);
    assert.equal(r.events.length, 0);
  }
  const en = { type: "enable_feature", request_id: "en-1", expected_epoch: 0 };
  const a = run(fresh, [[en, T0]]);
  assert.equal(a.receipts[0].ok, true, JSON.stringify(a.receipts[0]));
  assert.equal(a.state.feature_enabled, true);
  assert.equal(a.state.stop_epoch, 1);
  assert.equal(a.events.length, 1);
  const again = run(JSON.parse(JSON.stringify(a.state)), [[en, T0 + MIN]]);
  assert.deepEqual(again.receipts[0], a.receipts[0]);
  assert.equal(again.events.length, 0);
  assert.equal(again.state.stop_epoch, 1);
  // a delayed first-Enable after a later Disable (epoch 2) is stale; Resume at epoch 0 is never accepted
  const off = run(a.state, [[{ type: "disable_feature", request_id: "off-1" }, T0 + MIN], [{ ...en, request_id: "en-2" }, T0 + 2 * MIN]]);
  assert.equal(off.receipts[1].code, "stale_stop");
  assert.equal(off.state.feature_enabled, false);
  assert.equal(run(world(), [[{ type: "resume", request_id: "rs", expected_epoch: 0 }, T0]]).receipts[0].code, "stale_stop");
});

test("R4e: all paths of one edit compose against ONE candidate (both key orders identical, both applied); one bad member rejects all", () => {
  const s0 = riskyWorld();
  const p1 = { "full_app.max_risk": 2, "full_app.allow": ["perm:pulls"] };
  const p2 = { "full_app.allow": ["perm:pulls"], "full_app.max_risk": 2 };
  const a = run(s0, [[paths(p1), T0]]), b = run(s0, [[paths(p2), T0]]);
  for (const r of [a, b]) {
    assert.equal(r.receipts[0].ok, true, JSON.stringify(r.receipts[0]));
    assert.deepEqual(r.state.rows[ID].raw_base.full_app, { max_risk: 2, allow: ["perm:pulls"], deny: ["delete-*"], note: "opaque" });
  }
  assert.deepEqual(a.state.rows, b.state.rows, "key order never changes the stored policy");
  assert.equal(fingerprint(paths(p1)), fingerprint(paths(p2)), "same canonical request");
  const all = run(s0, [[paths({ "full_app.max_risk": 1, "full_app.allow": [], "full_app.deny": ["perm:admin"], "full_app.tokens": true }), T0]]);
  assert.equal(all.receipts[0].ok, true, JSON.stringify(all.receipts[0]));
  assert.deepEqual(all.state.rows[ID].profile.full_app, { max_risk: 1, allow: [], deny: ["perm:admin"], tokens: true });
  for (const bad of [{ "full_app.max_risk": 2, "full_app.allow": ["BAD PATTERN"] }, { "full_app.allow": ["perm:pulls"], "full_app.max_risk": 0 }]) {
    const r = run(s0, [[paths(bad), T0]]);
    assert.equal(r.receipts[0].code, "invalid_field");
    assert.equal(core(r.state), core(s0), "nothing applied");
  }
});

test("R4e: trusted whole-row replacement runs the same token-pin consistency check as classic; no echo of unknown path text", () => {
  const s0 = world();
  const rep = (raw, rid = "r-rep") => ({ type: "permanent_edit", request_id: rid, id: ID, generation: 1, base_rev:1, edit: { kind: "replace", provenance: "server_merge", raw } });
  for (const [ta, tc] of [[["reserve"], "user"], [["main"], "reserve"]]) {
    const r = run(s0, [[rep({ ...RISKY, token_access: ta, token_choice: tc }), T0]]);
    assert.equal(r.receipts[0].code, "invalid_field");
    assert.equal(r.receipts[0].field, "token_choice");
    assert.equal(core(r.state), core(s0));
    assert.equal(r.events.length, 0);
  }
  assert.equal(run(s0, [[rep({ ...RISKY, token_access: ["main"], token_choice: "user" }), T0]]).receipts[0].ok, true);
  const odd = run(s0, [[paths({ "full_app.secret_x": 1 }), T0]]);
  assert.equal(odd.receipts[0].field, "paths");
  assert.doesNotMatch(JSON.stringify(odd), /secret_x/);
});

test("R5e: receipts typed per action/outcome on load (wrong shallow types, missing required, foreign keys); replay must match the command", () => {
  // every cached receipt kind the reducer produces survives a JSON round trip
  const s = world();
  const seq = run(s, [
    [start(), T0], [extOf({ grant_id: `tg_${ID}_1_1` }, { request_id: "x-ext", add_minutes: 5 }), T0 + 1],
    [partial({ label: "Ana 3" }, "x-lab"), T0 + 2], [partial({ tier: "full" }, "x-perm"), T0 + 3],
    [{ type: "stop", request_id: "x-stop" }, T0 + 4], [{ type: "resume", request_id: "x-res", expected_epoch: 1 }, T0 + 5],
    [{ type: "reset", request_id: "x-reset", id: ID, generation: 1 }, T0 + 6], [{ type: "delete", request_id: "x-del", id: ID2, generation: 1 }, T0 + 7],
    [start({ request_id: "x-bad", id: ID, generation: 2, base_rev: 99 }), T0 + 8],
    [{ type: "disable_feature", request_id: "x-off" }, T0 + 9], [{ type: "enable_feature", request_id: "x-on", expected_epoch: 3 }, T0 + 10],
  ]);
  for (const r of seq.receipts) assert.ok(r.request_id, JSON.stringify(r));
  assert.equal(seq.receipts[8].ok, false);
  const persisted = JSON.parse(JSON.stringify(seq.state));
  const l = loadState(persisted);
  assert.equal(l.ok, true, l.problem);
  const ed = seq.state.receipts["x-perm"].receipt;
  assert.equal(typeof ed.row_rev, "number");
  const damage = [
    ["row_rev as string", (r) => { r["x-perm"].receipt.row_rev = String(ed.row_rev); }],
    ["changed_fields as object", (r) => { r["x-perm"].receipt.changed_fields = { tier: true }; }],
    ["changed_fields unknown name", (r) => { r["x-perm"].receipt.changed_fields = ["bogus"]; }],
    ["edit receipt relabelled reset", (r) => { r["x-perm"].receipt.action = "reset"; }],
    ["start missing grant_id", (r) => { delete r["r-start"].receipt.grant_id; }],
    ["grant_id not an id", (r) => { r["r-start"].receipt.grant_id = "hello"; }],
    ["grant_rev zero", (r) => { r["r-start"].receipt.grant_rev = 0; }],
    ["start with foreign key", (r) => { r["r-start"].receipt.policy_rev = 1; }],
    ["ok receipt with code", (r) => { r["r-start"].receipt.code = "x"; }],
    ["refusal without error", (r) => { delete r["x-bad"].receipt.error; }],
    ["reason outside the list", (r) => { r["x-stop"].receipt.ended = ["nope"]; }],
    ["stop_active as string", (r) => { r["x-res"].receipt.stop_active = "false"; }],
    ["code free text", (r) => { r["x-bad"].receipt.code = "Hello World"; }],
  ];
  for (const [name, f] of damage) {
    const st = JSON.parse(JSON.stringify(seq.state)); f(st.receipts);
    assert.equal(loadState(st).ok, false, name);
    const r = applyTimed(st, { type: "stop", request_id: "zz" }, { now: T0 + 20 });
    assert.equal(r.receipt.code, "corrupt_state", name);
    assert.deepEqual(r.state, st, name + ": unchanged");
  }
  // replay cross-check (defence in depth past load): a receipt recorded for another action is never returned
  // a well-formed RESET receipt stored under the edit's request id + fingerprint passes the per-action schema...
  const forged = JSON.parse(JSON.stringify(seq.state));
  const e = forged.receipts["x-lab"];
  e.receipt = { ok: true, action: "reset", request_id: "x-lab", at: e.at, generation: 2 };
  assert.equal(loadState(forged).ok, true);
  // ...but the retried edit is refused instead of reporting a reset, and nothing is executed
  const r2 = applyTimed(forged, partial({ label: "Ana 3" }, "x-lab"), { now: T0 + 30 });
  assert.equal(r2.receipt.code, "receipt_mismatch");
  assert.equal(r2.events.length, 0);
  assert.equal(core(r2.state), core(loadState(forged).state));
});

test("R1e: reset of a live OAuth row keeps a non-empty label VERBATIM (no cut); blank label -> trusted directory fallback like classic", () => {
  const long = "OAuth: " + "L".repeat(118); // 125 characters
  const dir = (extra = {}) => ({ source: "oauth_directory", connection_id: ID, generation: 1, live: true, ...extra });
  const rs = (d) => ({ type: "reset", request_id: "rs-1", id: ID, generation: 1, directory: d });
  const a = world({ [ID]: normalizeProfile({ tier: "full", label: long }) });
  const ra = run(a, [[rs(dir({ name: "Build client" })), T0]]);
  assert.equal(ra.state.rows[ID].profile.label, long);
  assert.equal(ra.state.rows[ID].profile.label.length, 125);
  const b = world({ [ID]: normalizeProfile({ tier: "full", label: "" }) });
  assert.equal(run(b, [[rs(dir({ name: "Build client" })), T0]]).state.rows[ID].profile.label, "OAuth: Build client");
  assert.equal(run(b, [[rs(dir()), T0]]).state.rows[ID].profile.label, "OAuth: sign-in");
  assert.equal(run(b, [[rs(dir({ name: "N".repeat(200) })), T0]]).state.rows[ID].profile.label.length, 120, "only the generated fallback is cut");
  const bad = run(b, [[rs(dir({ name: 5 })), T0]]);
  assert.equal(bad.receipts[0].code, "bad_reset");
  // the directory name never replaces an existing label
  assert.equal(run(world({ [ID]: normalizeProfile({ label: "Mine" }) }), [[rs(dir({ name: "Other" })), T0]]).state.rows[ID].profile.label, "Mine");
});

// ---------- step 2b (owner answers 2026-12-17) ----------
const DAY = 1440 * MIN;
test("S6d: model drops historical bodies without making old request IDs reusable",()=>{
  const limits={history_days:10,receipt_days:1};
  const end={type:"end",id:ID,generation:1,grant_id:`tg_${ID}_1_1`,grant_rev:1,request_id:"done"};
  const first=run(world(),[[start(),T0],[end,T0],[{type:"reconcile"},T0+10*DAY]],limits);
  assert.ok(first.state.grants[end.grant_id]);
  assert.ok(first.state.receipts.done.tombstone);
  const pruned=run(first.state,[[{type:"reconcile"},T0+11*DAY+1]],limits).state;
  assert.deepEqual(pruned.grants,{});
  assert.deepEqual(pruned.receipts,{});
  assert.equal(applyTimed(pruned,start(),{now:T0+12*DAY}).receipt.code,"request_expired");
  assert.equal(checkLimits({history_days:366}).ok,false);
});
const isoAt = (ms) => new Date(ms).toISOString();
const RESTRICTED_RAW = {
  tier: "read-only", label: "R", repos: ["team/docs"], allow_tools: ["get_*"], deny_tools: ["delete_*", "merge_*"], write_branches: ["dev"],
  deny_paths: ["a/**", "b/**", "c/**"], api_rules: ["GET /repos/*"], calls_per_minute: 10, oauth_idle_days: 7, workflow_writes: ["team/docs"],
  extra_tokens: "none", token_choice: "user", token_access: ["main"], full_app: { max_risk: 2, allow: ["perm:issues"], deny: ["delete-*"] },
  copy_needs_workflows: true, expires_at: isoAt(T0 + 30 * DAY),
};
const RESTRICTED = normalizeProfile(RESTRICTED_RAW);

test("2b scope: every classic permission field is raisable; enabled / label / listing are not; the schema split is explicit", () => {
  assert.deepEqual([...RAISABLE].sort(), CLASSIC_OWNED.filter((k) => !["enabled", "label", "listing"].includes(k)).sort());
  assert.deepEqual(CLASSIC_OWNED.filter((k) => !RAISABLE.includes(k)), ["enabled", "label", "listing"]);
  assert.deepEqual(PATCH_KEYS.filter((k) => !RAISABLE.includes(k)), ["add_repos", "full_app_max_risk"]);
});

test("2b per-field raise rules (table): a strict raise is accepted; equal / lower / malformed values are refused", () => {
  const open = normalizeProfile({ tier: "read-only" });
  const NOX = normalizeProfile({ tier: "read-only", extra_tokens: "none" });
  const off = normalizeProfile({ ...RESTRICTED_RAW, enabled: false });
  const rows = [
    // tier
    [{ tier: "read-write" }, RESTRICTED, true], [{ tier: "read-only" }, RESTRICTED, "not_a_raise"],
    // expires_at: later or removed while the grant runs; canonical instants only
    [{ expires_at: isoAt(T0 + 60 * DAY) }, RESTRICTED, true], [{ expires_at: null }, RESTRICTED, true], [{ expires_at: isoAt(T0 + 10 * DAY) }, RESTRICTED, "not_a_raise"],
    [{ expires_at: RESTRICTED.expires_at }, RESTRICTED, "not_a_raise"], [{ expires_at: "2027-06-01" }, RESTRICTED, "bad_value"], [{ expires_at: 5 }, RESTRICTED, "bad_value"],
    [{ expires_at: isoAt(T0 + DAY) }, open, "not_a_raise"],
    // open lists ([] = no restriction): superset or lift
    [{ repos: ["team/docs", "team/api"] }, RESTRICTED, true], [{ repos: [] }, RESTRICTED, true], [{ repos: ["team/api"] }, RESTRICTED, "not_a_raise"],
    [{ repos: ["TEAM/DOCS"] }, RESTRICTED, "not_a_raise"], [{ repos: "team/x" }, RESTRICTED, "bad_value"], [{ repos: ["a/../b"] }, RESTRICTED, "bad_value"],
    [{ repos: ["team/docs", ""] }, RESTRICTED, "bad_value"], [{ repos: ["team/docs", "x\ny"] }, RESTRICTED, "bad_value"], [{ repos: ["x/y"] }, open, "not_restricted"],
    [{ allow_tools: ["get_*", "list_*"] }, RESTRICTED, true], [{ allow_tools: [] }, RESTRICTED, true], [{ allow_tools: ["list_*"] }, RESTRICTED, "not_a_raise"],
    [{ write_branches: [] }, RESTRICTED, true], [{ write_branches: ["dev", "main"] }, RESTRICTED, true], [{ write_branches: ["main"] }, RESTRICTED, "not_a_raise"],
    [{ api_rules: [] }, RESTRICTED, true], [{ api_rules: ["POST /x"] }, RESTRICTED, "not_a_raise"],
    // deny lists: only drop entries (deny_paths keeps its order)
    [{ deny_tools: ["delete_*"] }, RESTRICTED, true], [{ deny_tools: [] }, RESTRICTED, true], [{ deny_tools: ["delete_*", "x"] }, RESTRICTED, "not_a_raise"],
    [{ deny_tools: ["MERGE_*", "delete_*"] }, RESTRICTED, "not_a_raise"], [{ deny_tools: [] }, open, "not_restricted"],
    [{ deny_paths: ["a/**", "c/**"] }, RESTRICTED, true], [{ deny_paths: [] }, RESTRICTED, true], [{ deny_paths: ["c/**", "a/**"] }, RESTRICTED, "not_a_raise"],
    [{ deny_paths: ["a/**", "b/**", "c/**"] }, RESTRICTED, "not_a_raise"], [{ deny_paths: ["A/**"] }, RESTRICTED, "not_a_raise"],
    // rate limit: higher or none
    [{ calls_per_minute: 20 }, RESTRICTED, true], [{ calls_per_minute: null }, RESTRICTED, true], [{ calls_per_minute: 5 }, RESTRICTED, "not_a_raise"],
    [{ calls_per_minute: 10 }, RESTRICTED, "not_a_raise"], [{ calls_per_minute: -1 }, RESTRICTED, "bad_value"], [{ calls_per_minute: "20" }, RESTRICTED, "bad_value"],
    [{ calls_per_minute: 20 }, open, "not_restricted"],
    // OAuth idle: longer (default = 30, off = never)
    [{ oauth_idle_days: 30 }, RESTRICTED, true], [{ oauth_idle_days: "" }, RESTRICTED, true], [{ oauth_idle_days: "off" }, RESTRICTED, true],
    [{ oauth_idle_days: 3 }, RESTRICTED, "not_a_raise"], [{ oauth_idle_days: 7 }, RESTRICTED, "not_a_raise"], [{ oauth_idle_days: "soon" }, RESTRICTED, "bad_value"],
    [{ oauth_idle_days: 29 }, open, "not_a_raise"], [{ oauth_idle_days: 31 }, open, true],
    // workflow writes: provably reaching more
    [{ workflow_writes: "on" }, RESTRICTED, true], [{ workflow_writes: ["team/docs", "team/api"] }, RESTRICTED, true], [{ workflow_writes: "off" }, RESTRICTED, "not_a_raise"],
    [{ workflow_writes: ["team/api"] }, RESTRICTED, "not_a_raise"], [{ workflow_writes: ["!team/x"] }, RESTRICTED, "not_a_raise"], [{ workflow_writes: "on, me/x" }, RESTRICTED, "bad_value"],
    [{ workflow_writes: ["team/*"] }, normalizeProfile({ workflow_writes: ["!team/a", "!team/b"] }), "not_a_raise"],
    [{ workflow_writes: ["!team/a"] }, normalizeProfile({ workflow_writes: ["!team/a", "!team/b"] }), true],
    [{ workflow_writes: ["!team/c"] }, normalizeProfile({ workflow_writes: ["!team/a", "!team/b"] }), "not_a_raise"],
    // credential VISIBILITY (names / policy only)
    [{ extra_tokens: "all" }, NOX, true], [{ extra_tokens: ["tok1"] }, NOX, true], [{ extra_tokens: "none" }, NOX, "not_a_raise"],
    [{ extra_tokens: "default" }, NOX, "not_a_raise"], [{ extra_tokens: "default", tier: "read-write" }, NOX, true], [{ extra_tokens: ["BAD NAME!"] }, NOX, "bad_value"],
    [{ extra_tokens: "all" }, RESTRICTED, "not_a_raise"], // token_access is an allow-list there: extra_tokens permits nothing more
    [{ token_access: "default" }, RESTRICTED, true], [{ token_access: ["main", "reserve"] }, RESTRICTED, true], [{ token_access: ["reserve"] }, RESTRICTED, "not_a_raise"],
    [{ token_access: ["main"] }, RESTRICTED, "not_a_raise"], [{ token_access: ["main", "none"] }, RESTRICTED, "bad_value"],
    [{ token_choice: "auto" }, RESTRICTED, true], [{ token_choice: "reserve" }, RESTRICTED, "not_a_raise"], [{ token_choice: "nope" }, RESTRICTED, "bad_value"], [{ token_choice: "auto" }, open, "not_a_raise"],
    // this connection's App policy (the server-wide App switch stays global)
    [{ full_app: "3 +perm:issues -delete-*" }, RESTRICTED, true], [{ full_app: { max_risk: 2, allow: ["perm:issues", "perm:pulls"], deny: ["delete-*"] } }, RESTRICTED, true],
    [{ full_app: { max_risk: 2, allow: ["perm:issues"], deny: [] } }, RESTRICTED, true], [{ full_app: { max_risk: 2, allow: ["perm:issues"], deny: ["delete-*"], tokens: true } }, RESTRICTED, true],
    [{ full_app: { max_risk: 2, allow: [], deny: ["delete-*"] } }, RESTRICTED, true], // restricted -> empty allow-list = every command: a raise [{ full_app: { max_risk: 3, allow: ["perm:issues"], deny: ["delete-*", "perm:admin"] } }, RESTRICTED, "not_a_raise"],
    [{ full_app: { max_risk: 1, allow: ["perm:issues"], deny: ["delete-*"] } }, RESTRICTED, "not_a_raise"], [{ full_app: { max_risk: 2, allow: ["perm:issues"], deny: ["delete-*"] } }, RESTRICTED, "not_a_raise"],
    [{ full_app: "off" }, RESTRICTED, "not_a_raise"], [{ full_app: "off" }, open, "not_a_raise"], [{ full_app: { max_risk: 9 } }, RESTRICTED, "bad_value"], [{ full_app: "2" }, open, true],
    [{ copy_needs_workflows: false }, RESTRICTED, true], [{ copy_needs_workflows: true }, RESTRICTED, "bad_value"], [{ copy_needs_workflows: "false" }, RESTRICTED, "bad_value"], [{ copy_needs_workflows: false }, open, "not_restricted"],
    // never raisable (owner invariants)
    [{ enabled: true }, off, "enable_row"], [{ enabled: true }, RESTRICTED, "enable_row"], [{ label: "x" }, RESTRICTED, "not_permission"], [{ listing: "full" }, RESTRICTED, "not_permission"],
    [{ stop_active: false }, RESTRICTED, "global_switch"], [{ feature_enabled: true }, RESTRICTED, "global_switch"], [{ code_lock: false }, RESTRICTED, "global_switch"], [{ kill_switch: false }, RESTRICTED, "global_switch"],
    [{ token: "ghp_abc" }, RESTRICTED, "credentials"], [{ secret: "s" }, RESTRICTED, "credentials"], [{ password: "p" }, RESTRICTED, "credentials"], [{ foo: 1 }, RESTRICTED, "not_allowed"],
    [{ tier: "full" }, off, "row_disabled"],
    // contradictory credential settings are never produced (classic's pin check on the elevated view)
    [{ tier: "full" }, normalizeProfile({ token_choice: "reserve", token_access: ["main"] }), "token_conflict"],
  ];
  for (const [patch, base, want] of rows) {
    const r = validatePatch(patch, base, { now: T0 });
    if (want === true) assert.equal(r.ok, true, JSON.stringify(patch) + " " + JSON.stringify(r));
    else { assert.equal(r.ok, false, JSON.stringify(patch)); assert.equal(r.code, want, JSON.stringify(patch) + " -> " + r.code); }
  }
  // refused values never echo text: the field reported is the schema key
  assert.equal(validatePatch({ repos: ["team/api"] }, RESTRICTED, { now: T0 }).field, "repos");
});

test("2b raise everything at once: the elevated view carries each raise; ending reveals the CURRENT permanent base (no copy-back)", () => {
  const s0 = world({ [ID]: RESTRICTED });
  s0.rows[ID] = rowFrom(RESTRICTED_RAW);
  const patch = {
    tier: "full", expires_at: isoAt(T0 + 60 * DAY), repos: [], allow_tools: [], deny_tools: [], write_branches: [], deny_paths: [], api_rules: [],
    calls_per_minute: null, oauth_idle_days: 0, workflow_writes: "on", extra_tokens: "all", token_choice: "auto", token_access: "default",
    full_app: { max_risk: 5, allow: ["perm:issues"], deny: [], tokens: true }, copy_needs_workflows: false,
  };
  const g = run(s0, [[start({ patch, duration_minutes: null }), T0]]);
  assert.equal(g.receipts[0].ok, true, JSON.stringify(g.receipts[0]));
  const up = admit(g.state, ID, T0 + MIN);
  assert.equal(up.elevated, true);
  for (const [k, v] of Object.entries(patch)) assert.deepEqual(up.profile[k], v, k);
  assert.equal(up.profile.label, "R");
  assert.equal(up.profile.enabled, true);
  assert.equal(JSON.stringify(up).includes("ghp_"), false);
  // the permanent row was never touched by the grant
  assert.deepEqual(g.state.rows[ID], s0.rows[ID]);
  const end = run(g.state, [[{ type: "end", request_id: "e", id: ID, generation: 1, grant_id: g.receipts[0].grant_id, grant_rev: 1 }, T0 + 2 * MIN]]);
  assert.equal(end.receipts[0].ok, true);
  const down = admit(end.state, ID, T0 + 3 * MIN);
  assert.equal(down.elevated, false);
  assert.deepEqual(down.profile, RESTRICTED, "exactly the permanent base again");
  assert.deepEqual(end.state.rows[ID], s0.rows[ID], "no copy-back into the row");
});

test("2b expires_at raise: works past the permanent end date, ends at the EARLIER of grant end and the raised date, reverts on end", () => {
  const exp = isoAt(T0 + 30 * MIN);
  const s0 = world({ [ID]: normalizeProfile({ ...BASE, expires_at: exp }) });
  // grant 120 min raising the date to +240: access past +30, but it ends at its OWN end (+120), never at +240
  const a = run(s0, [[start({ duration_minutes: 120, patch: { expires_at: isoAt(T0 + 240 * MIN) } }), T0]]);
  const gid = a.receipts[0].grant_id;
  assert.equal(a.receipts[0].effective_end_at, isoAt(T0 + 120 * MIN));
  assert.equal(a.state.grants[gid].effective_end_at, isoAt(T0 + 120 * MIN));
  assert.equal(admit(a.state, ID, T0 + 60 * MIN).elevated, true, "past the permanent date");
  assert.equal(admit(a.state, ID, T0 + 60 * MIN).profile.expires_at, isoAt(T0 + 240 * MIN));
  assert.equal(admit(a.state, ID, T0 + 120 * MIN - 1).elevated, true);
  const after = admit(a.state, ID, T0 + 120 * MIN);
  assert.equal(after.elevated, false, "ends at its own end, not at the raised date");
  assert.equal(after.profile.expires_at, exp, "reverts to the permanent date");
  // overdue settle records `expired` at the grant's own end
  const rec = run(a.state, [[{ type: "reconcile" }, T0 + 200 * MIN]]);
  assert.equal(rec.state.grants[gid].reason, "expired");
  assert.equal(rec.state.grants[gid].ended_at, isoAt(T0 + 120 * MIN));
  // raised date earlier than the grant end -> the raised date is the cutoff
  const b = run(s0, [[start({ duration_minutes: 120, patch: { expires_at: isoAt(T0 + 90 * MIN) } }), T0]]);
  assert.equal(b.receipts[0].effective_end_at, isoAt(T0 + 90 * MIN));
  assert.equal(admit(b.state, ID, T0 + 90 * MIN).elevated, false);
  // extend: capped by the RAISED date (not the permanent one), never beyond it
  const ext = run(b.state, [[extOf(b.receipts[0], { add_minutes: 60 }), T0 + MIN]]);
  assert.equal(ext.receipts[0].changed, false);
  assert.equal(ext.receipts[0].capped, true);
  assert.equal(ext.receipts[0].effective_end_at, isoAt(T0 + 90 * MIN));
  const d = run(s0, [[start({ duration_minutes: 60, patch: { expires_at: isoAt(T0 + 90 * MIN) } }), T0]]);
  const ext2 = run(d.state, [[extOf(d.receipts[0], { add_minutes: 120 }), T0 + MIN]]);
  assert.equal(ext2.receipts[0].end_at, isoAt(T0 + 90 * MIN), "capped at the RAISED date, beyond the permanent +30");
  assert.equal(ext2.receipts[0].capped, true);
  // without a raise the permanent date still caps it (step-2 behaviour kept)
  const c = run(s0, [[start({ duration_minutes: 120 }), T0]]);
  assert.equal(c.receipts[0].effective_end_at, exp);
  assert.equal(admit(c.state, ID, T0 + 30 * MIN).elevated, false);
  // no resurrection: an already-expired connection cannot be revived by raising its date
  const dead = world({ [ID]: normalizeProfile({ ...BASE, expires_at: isoAt(T0) }) });
  const r = run(dead, [[start({ patch: { expires_at: isoAt(T0 + DAY) } }), T0]]);
  assert.equal(r.receipts[0].code, "row_expired");
  assert.equal(core(r.state), core(dead));
  // a permanent edit of the date while the grant runs ends it (permission edit), and the edit is what remains
  const pe = run(a.state, [[partial({ expires_at: isoAt(T0 + DAY) }), T0 + 10 * MIN]]);
  assert.equal(pe.state.grants[gid].reason, "permanent_edit");
  assert.equal(admit(pe.state, ID, T0 + 11 * MIN).profile.expires_at, isoAt(T0 + DAY));
  // load: a stored cutoff that ignores the raise (or claims the raised date beyond the grant end) is damaged
  for (const v of [exp, isoAt(T0 + 240 * MIN), null]) {
    const bad = JSON.parse(JSON.stringify(a.state)); bad.grants[gid].effective_end_at = v;
    assert.equal(loadState(bad).ok, false, String(v));
  }
});

test("2b until-ended grants: no deadline; Stop / End / permanent edit / reset / delete end it; label edit keeps it; never 'due'", () => {
  const ue = (extra = {}) => start({ duration_minutes: null, ...extra });
  const a = run(world(), [[ue(), T0]]);
  const gid = a.receipts[0].grant_id;
  assert.equal(a.receipts[0].ok, true, JSON.stringify(a.receipts[0]));
  assert.equal(a.receipts[0].end_at, null);
  assert.equal(a.receipts[0].effective_end_at, null);
  assert.equal(a.state.grants[gid].end_at, null);
  assert.equal(a.events[0].end_at, null);
  const far = T0 + 3650 * DAY;
  assert.equal(admit(a.state, ID, far).elevated, true, "still elevated ten years later");
  assert.equal(run(a.state, [[{ type: "expire", grant_id: gid }, far]]).receipts[0].code, "not_due");
  assert.deepEqual(run(a.state, [[{ type: "reconcile" }, far]]).receipts[0].settled, []);
  assert.equal(run(a.state, [[extOf(a.receipts[0]), T0 + MIN]]).receipts[0].code, "no_deadline");
  // the four ways it ends, each final
  const ends = [
    ["stop", { type: "stop", request_id: "s" }, "emergency_stop"], ["feature off", { type: "disable_feature", request_id: "f" }, "feature_disabled"],
    ["end", { type: "end", request_id: "e", id: ID, generation: 1, grant_id: gid, grant_rev: 1 }, "owner_ended"],
    ["permanent edit", partial({ tier: "read-write" }, "p"), "permanent_edit"], ["reset", { type: "reset", request_id: "r", id: ID, generation: 1 }, "reset"],
    ["delete", { type: "delete", request_id: "d", id: ID, generation: 1 }, "deleted"], ["revoke", { type: "revoke", request_id: "v", id: ID, generation: 1 }, "revoked"],
  ];
  for (const [name, action, reason] of ends) {
    const r = run(a.state, [[action, far]]);
    assert.equal(r.state.grants[gid].state, "ended", name);
    assert.equal(r.state.grants[gid].reason, reason, name);
    assert.equal(r.state.grants[gid].ended_at, isoAt(far), name);
    assert.equal(admit(r.state, ID, far + 1).elevated, false, name);
    assert.equal(r.state.active_ids.includes(gid), false, name);
  }
  // Stop wins and Resume never reissues
  const sr = run(a.state, [[{ type: "stop", request_id: "s" }, T0 + MIN], [{ type: "resume", request_id: "rs", expected_epoch: 1 }, T0 + 2 * MIN]]);
  assert.equal(admit(sr.state, ID, T0 + 3 * MIN).elevated, false);
  // a rename keeps it
  const ren = run(a.state, [[partial({ label: "Ana 2" }, "l"), T0 + MIN]]);
  assert.equal(ren.state.grants[gid].state, "active");
  assert.equal(admit(ren.state, ID, far).elevated, true);
  // with a connection end date: until-ended stops at that date (cutoff = expiry)
  const exp = isoAt(T0 + 45 * MIN);
  const b = run(world({ [ID]: normalizeProfile({ ...BASE, expires_at: exp }) }), [[ue(), T0]]);
  assert.equal(b.receipts[0].effective_end_at, exp);
  assert.equal(admit(b.state, ID, T0 + 45 * MIN).elevated, false);
  assert.equal(run(b.state, [[{ type: "reconcile" }, T0 + 50 * MIN]]).state.grants[b.receipts[0].grant_id].ended_at, exp);
  // extend a dated grant into until-ended; refused while a maximum is configured
  const c = started(T0, { duration_minutes: 60 });
  const toUe = run(c.state, [[extOf(c.receipts[0], { add_minutes: null }), T0 + MIN]]);
  assert.equal(toUe.receipts[0].ok, true, JSON.stringify(toUe.receipts[0]));
  assert.equal(toUe.receipts[0].end_at, null);
  assert.equal(admit(toUe.state, ID, far).elevated, true);
  assert.equal(run(c.state, [[extOf(c.receipts[0], { add_minutes: null }), T0 + MIN]], { max_total_minutes: 600 }).receipts[0].code, "bad_duration");
  // persisted: round trip keeps it; damaged forms refused
  const rt = JSON.parse(JSON.stringify(a.state));
  assert.equal(loadState(rt).ok, true);
  assert.deepEqual(run(rt, [[ue(), T0 + MIN]]).receipts[0], a.receipts[0], "replay after reload");
  const legacy = JSON.parse(JSON.stringify(a.state)); delete legacy.grants[gid].effective_end_at;
  assert.equal(loadState(legacy).state.grants[gid].effective_end_at, null);
  for (const [name, f] of [["finite cutoff on until-ended", (s) => { s.grants[gid].effective_end_at = isoAt(T0 + DAY); }], ["end_at empty", (s) => { s.grants[gid].end_at = ""; }],
    ["null cutoff with a connection date", (s) => { s.rows[ID] = rowFrom(normalizeProfile({ ...BASE, expires_at: exp })); s.grants[gid].before.normalized_base.expires_at = exp; }]]) {
    const st = JSON.parse(JSON.stringify(a.state)); f(st);
    assert.equal(loadState(st).ok, false, name);
  }
});

test("2b bulk (owner Q6): default 50 rows; a setting of 1000 (the code ceiling) is accepted, 1001 refused", () => {
  assert.equal(DEFAULT_LIMITS.bulk_rows, 50);
  assert.deepEqual(bulkCheck(50), { ok: true, max: 50 });
  assert.equal(bulkCheck(51).code, "too_many_rows");
  for (const n of [0, -1, 1.5, "10", null]) assert.equal(bulkCheck(n).code, "bad_count", String(n));
  const ok = checkLimits({ bulk_rows: 1000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.limits.bulk_rows, 1000);
  assert.deepEqual(bulkCheck(1000, ok.limits), { ok: true, max: 1000 });
  assert.equal(bulkCheck(1001, ok.limits).code, "too_many_rows");
  assert.deepEqual(checkLimits({ bulk_rows: 1001 }), { ok: false, code: "over_ceiling", field: "bulk_rows", max: 1000 });
  assert.equal(bulkCheck(1001, { bulk_rows: 1001 }).code, "too_many_rows", "an unchecked setting is still clamped to the ceiling");
  assert.equal(checkLimits({ bulk_rows: 51 }).ok, true, "no 50 ceiling");
  for (const [input, field] of [[{ max_active: 1001 }, "max_active"], [{ hard_max_active: 1001 }, "hard_max_active"], [{ bulk_rows: 0 }, "bulk_rows"], [{ bulk_rows: "60" }, "bulk_rows"],
    [{ max_total_minutes: 0 }, "max_total_minutes"], [{ nope: 1 }, "limits"], [{ max_active: 30, hard_max_active: 20 }, "max_active"]]) assert.equal(checkLimits(input).field, field, JSON.stringify(input));
  assert.equal(checkLimits({ max_total_minutes: null }).limits.max_total_minutes, null);
  assert.equal(checkLimits({ max_total_minutes: 10 ** 9 }).ok, true, "no duration ceiling");
});

test("2b ceilings: more than 50 live grants when the owner sets it; settings clamp at the named code ceilings, not at 50", () => {
  const ids = Array.from({ length: 62 }, (_, i) => (i + 1).toString(16).padStart(16, "0"));
  const s = world(Object.fromEntries(ids.map((id) => [id, BASE])));
  const steps = ids.slice(0, 61).map((id, i) => [start({ id, request_id: "c" + i }), T0]);
  const { receipts, state } = run(s, steps, { max_active: 60, hard_max_active: 60 });
  assert.equal(receipts.filter((r) => r.ok).length, 60, "60 > the old hard 50");
  assert.equal(receipts[60].code, "too_many_grants");
  assert.equal(loadState(state).ok, true, "60 active records load");
  const stop = run(state, [[{ type: "stop", request_id: "s" }, T0 + MIN]]);
  assert.equal(stop.receipts[0].ended.length, 60, "Stop ends every live grant");
  // default 20 still applies when nothing is configured
  assert.equal(run(s, steps.slice(0, 21)).receipts[20].code, "too_many_grants");
  // a persisted index over the HARD ceiling is damaged
  const big = emptyState({ feature_enabled: true });
  big.active_ids = Array.from({ length: 1001 }, (_, i) => "x" + i);
  assert.equal(loadState(big).ok, false);
});

test("2b-2 per-field revert: each raisable field returns to its permanent value at End, Stop, expiry and reset; `raised` records from/to", () => {
  const RAISE_ONE = {
    tier: "full", expires_at: isoAt(T0 + 60 * DAY), repos: [], allow_tools: [], deny_tools: [], write_branches: [], deny_paths: [], api_rules: [],
    calls_per_minute: null, oauth_idle_days: 0, workflow_writes: "on", extra_tokens: "all", token_choice: "auto", token_access: "default",
    full_app: { max_risk: 5, allow: ["perm:issues"], deny: [] }, copy_needs_workflows: false,
  };
  assert.deepEqual(Object.keys(RAISE_ONE).sort(), [...RAISABLE].sort(), "the table covers every raisable field");
  // extra_tokens only widens while token_access is "default" (an allow-list names the tokens itself)
  const BASE_FOR = { extra_tokens: { ...RESTRICTED_RAW, token_access: "default" } };
  for (const [field, value] of Object.entries(RAISE_ONE)) {
    const s0 = world(); s0.rows[ID] = rowFrom(BASE_FOR[field] || RESTRICTED_RAW);
    const perm = s0.rows[ID].profile;
    const g = run(s0, [[start({ patch: { [field]: value }, duration_minutes: 60 }), T0]]);
    assert.equal(g.receipts[0].ok, true, field + " " + JSON.stringify(g.receipts[0]));
    const gid = g.receipts[0].grant_id;
    assert.deepEqual(g.events[0].raised, [{ field, from: perm[field], to: value }], field + ": raised records the permanent value");
    assert.deepEqual(g.state.grants[gid].before.normalized_base[field], perm[field], field + ": before-image");
    const up = admit(g.state, ID, T0 + MIN);
    assert.equal(up.elevated, true, field);
    assert.deepEqual(up.profile[field], value, field + ": raised");
    for (const k of CLASSIC_OWNED) if (k !== field) assert.deepEqual(up.profile[k], perm[k], field + ": only that field moves (" + k + ")");
    const endings = [
      ["end", [{ type: "end", request_id: "e", id: ID, generation: 1, grant_id: gid, grant_rev: 1 }, T0 + 2 * MIN], T0 + 3 * MIN],
      ["stop", [{ type: "stop", request_id: "s" }, T0 + 2 * MIN], T0 + 3 * MIN],
      ["expiry", null, T0 + 60 * MIN],
      ["reset", [{ type: "reset", request_id: "r", id: ID, generation: 1 }, T0 + 2 * MIN], T0 + 3 * MIN],
    ];
    for (const [how, step, at] of endings) {
      const st = step ? run(g.state, [step]).state : g.state;
      const down = admit(st, ID, at);
      assert.equal(down.elevated, false, field + " / " + how);
      const want = how === "reset" ? normalizeProfile({}, "read-only") : perm; // reset: the inherited default
      assert.deepEqual(down.profile[field], want[field], field + " / " + how + ": reverted");
      if (how !== "reset") assert.deepEqual(st.rows[ID], s0.rows[ID], field + " / " + how + ": no copy-back");
    }
    // Stop wins; no resurrection after Resume
    const sr = run(g.state, [[{ type: "stop", request_id: "s" }, T0 + MIN], [{ type: "resume", request_id: "rs", expected_epoch: 1 }, T0 + 2 * MIN]]);
    assert.deepEqual(admit(sr.state, ID, T0 + 3 * MIN).profile[field], perm[field], field + ": no resurrection after Resume");
  }
});

test("2b-2 permanent edit during a grant: a permission edit ENDS it and the edit is the new revert target; a rename keeps it", () => {
  const s0 = world(); s0.rows[ID] = rowFrom(RESTRICTED_RAW);
  const g = run(s0, [[start({ patch: { calls_per_minute: 50, deny_tools: ["delete_*"] } }), T0]]);
  const gid = g.receipts[0].grant_id;
  // edit the raised field itself: the edited permanent value is what remains (not the raised, not the old permanent)
  const e = run(g.state, [[partial({ calls_per_minute: 30 }), T0 + MIN]]);
  assert.equal(e.state.grants[gid].reason, "permanent_edit");
  const after = admit(e.state, ID, T0 + 2 * MIN);
  assert.equal(after.elevated, false);
  assert.equal(after.profile.calls_per_minute, 30);
  assert.deepEqual(after.profile.deny_tools, ["delete_*", "merge_*"], "the other raised field reverts to its permanent value");
  // edit of a different permission field: also ends the grant; both fields show the permanent rows
  const e2 = run(g.state, [[partial({ tier: "read-write" }), T0 + MIN]]);
  assert.equal(e2.state.grants[gid].reason, "permanent_edit");
  assert.equal(admit(e2.state, ID, T0 + 2 * MIN).profile.calls_per_minute, 10);
  // a rename keeps the grant and its raises
  const r = run(g.state, [[partial({ label: "R2" }), T0 + MIN]]);
  assert.equal(r.state.grants[gid].state, "active");
  assert.equal(admit(r.state, ID, T0 + 2 * MIN).profile.calls_per_minute, 50);
});

test("2b-2 unverified state never elevates: a grant whose raise is no longer valid, or a tampered patch, gives the permanent base", () => {
  const s0 = world(); s0.rows[ID] = rowFrom(RESTRICTED_RAW);
  const g = run(s0, [[start({ patch: { token_access: ["main", "reserve"] } }), T0]]);
  const gid = g.receipts[0].grant_id;
  for (const [name, f] of [["token value smuggled", (st) => { st.grants[gid].patch.token = "ghp_secret"; }], ["enable smuggled", (st) => { st.grants[gid].patch.enabled = true; }],
    ["narrowing", (st) => { st.grants[gid].patch = { token_access: ["main"] }; }], ["global switch", (st) => { st.grants[gid].patch.stop_active = false; }]]) {
    const st = JSON.parse(JSON.stringify(g.state)); f(st);
    const d = admit(st, ID, T0 + MIN);
    assert.equal(d.elevated, false, name);
    assert.deepEqual(d.profile, st.rows[ID].profile, name);
  }
  assert.equal(JSON.stringify(g).includes("ghp_"), false);
});

test("2b-2 add_repos: default 50; a setting of 1000 (the ceiling) accepts 1000 names, 1001 refused; 1001 as a setting refused", () => {
  const names = (n) => Array.from({ length: n }, (_, i) => "team/x" + i);
  const one = (n, limits) => run(world(), [[start({ patch: { add_repos: names(n) } }), T0]], limits).receipts[0];
  assert.equal(one(50).ok, true);
  assert.equal(one(51).code, "bad_repos");
  assert.equal(one(1000, { add_repos_max: 1000 }).ok, true);
  assert.equal(one(1001, { add_repos_max: 1000 }).code, "bad_repos");
  assert.equal(one(1001, { add_repos_max: 5000 }).code, "bad_repos", "an unchecked setting is clamped to the ceiling");
  assert.deepEqual(checkLimits({ add_repos_max: 1001 }), { ok: false, code: "over_ceiling", field: "add_repos_max", max: 1000 });
  assert.equal(checkLimits({ add_repos_max: 1000 }).ok, true);
  // a grant started under a 1000 setting stays valid at admission after the setting is lowered again
  const g = run(world(), [[start({ patch: { add_repos: names(200) } }), T0]], { add_repos_max: 1000 });
  assert.equal(admit(g.state, ID, T0 + MIN).elevated, true);
  assert.equal(admit(g.state, ID, T0 + MIN).profile.repos.length, 201);
  // the same setting applies to a widened repos list (no bypass); lifting the restriction is a separate raise
  const wide = (n, limits) => run(world(), [[start({ patch: { repos: ["team/docs", ...names(n)] } }), T0]], limits).receipts[0];
  assert.equal(wide(50).ok, true);
  assert.equal(wide(51).code, "bad_repos");
  assert.equal(wide(51).field, "repos");
  assert.equal(wide(1000, { add_repos_max: 1000 }).ok, true);
  assert.equal(wide(1000, { add_repos_max: 999 }).code, "bad_repos");
  assert.equal(run(world(), [[start({ patch: { repos: [] } }), T0]]).receipts[0].ok, true);
  // piece 2b-4: a stored patch in the add_repos SHORTHAND is not the canonical approved form -> declined, even if
  // re-hashed (Start always stores the canonical repos list)
  const legacy = JSON.parse(JSON.stringify(g.state));
  const lg = legacy.grants[Object.keys(legacy.grants)[0]];
  for (const n of [200, 1001]) {
    lg.patch = { add_repos: names(n) }; lg.terms_hash = termsHash(lg);
    assert.equal(admit(legacy, ID, T0 + MIN).elevated, false, `shorthand ${n}`);
    assert.equal(timedDecision(legacy.rows[ID].profile, lg, ctxOf(legacy, ID, T0 + MIN)).reason, n === 200 ? "not_canonical" : "bad_patch:bad_repos");
  }
});

// ---------- piece 2b-3 (gaOA01 PR #439 review blockers 1, 3, 4, 6) ----------
// n live grants on n rows, built directly (one real Start cloned) so 1000 stays fast
function fleet(n) {
  const ids = Array.from({ length: n }, (_, i) => (i + 1).toString(16).padStart(16, "0"));
  const s = world(Object.fromEntries(ids.map((id) => [id, BASE])));
  const one = run(s, [[start({ id: ids[0], request_id: "f0" }), T0]]).state;
  const g0 = one.grants[`tg_${ids[0]}_1_1`];
  ids.forEach((id, i) => {
    const gid = `tg_${id}_1_${i + 1}`;
    one.grants[gid] = { ...structuredClone(g0), grant_id: gid, connection_id: id, request_id: "f" + i };
    if (i) one.active_ids.push(gid);
  });
  one.seq = n;
  return one;
}
test("2b-3 blocker 1: Stop / feature-off with 100, 101 and 1000 live grants -> reload, replay and reopen all work", () => {
  for (const n of [100, 101, 1000]) {
    const s = fleet(n);
    assert.equal(loadState(s).ok, true, n + ": fleet loads");
    for (const [close, reopen] of [["stop", "resume"], ["disable_feature", "enable_feature"]]) {
      const c = applyTimed(s, { type: close, request_id: "c-" + n }, { now: T0 + MIN });
      assert.equal(c.receipt.ok, true, `${n} ${close}`);
      assert.equal(c.receipt.ended.length, n, `${n} ${close}: ended all`);
      const reloaded = JSON.parse(JSON.stringify(c.state));
      const l = loadState(reloaded);
      assert.equal(l.ok, true, `${n} ${close}: reload (${l.problem})`);
      const replay = applyTimed(reloaded, { type: close, request_id: "c-" + n }, { now: T0 + 2 * MIN });
      assert.deepEqual(replay.receipt, c.receipt, `${n} ${close}: replay = same receipt`);
      assert.equal(replay.events.length, 0);
      const o = applyTimed(reloaded, { type: reopen, request_id: "o-" + n, expected_epoch: 1 }, { now: T0 + 3 * MIN });
      assert.equal(o.receipt.ok, true, `${n} ${reopen}: ${o.receipt.code}`);
      assert.equal(admit(o.state, `${(1).toString(16).padStart(16, "0")}`, T0 + 4 * MIN).elevated, false, `${n}: no resurrection`);
    }
  }
  // the typed list is still bounded: 1001 ids, a duplicate or a non-id is damaged state
  const c = applyTimed(fleet(3), { type: "stop", request_id: "c" }, { now: T0 + MIN }).state;
  for (const [name, v] of [["1001 ids", Array.from({ length: 1001 }, (_, i) => `tg_${ID}_1_${i + 1}`)], ["duplicate", [`tg_${ID}_1_1`, `tg_${ID}_1_1`]], ["not an id", ["x"]]]) {
    const st = JSON.parse(JSON.stringify(c)); st.receipts.c.receipt.ended = v;
    assert.equal(loadState(st).ok, false, name);
  }
});

test("2b-3 blocker 3: one canonical repo check at Start AND admission (setting at Start, ceiling at admission)", () => {
  const names = (n, p = "team/x") => Array.from({ length: n }, (_, i) => p + i);
  // 2000 existing + 1 added via the shorthand: Start ok and admission elevated (was: Start ok, admission refused)
  const big = world({ [ID]: normalizeProfile({ tier: "read-only", repos: names(2000, "old/r") }) });
  const g = run(big, [[start({ patch: { add_repos: ["team/new"] } }), T0]]);
  assert.equal(g.receipts[0].ok, true, JSON.stringify(g.receipts[0]));
  const up = admit(g.state, ID, T0 + MIN);
  assert.equal(up.elevated, true, up.reason);
  assert.equal(up.profile.repos.length, 2001);
  // the same through a widened canonical list
  const g2 = run(big, [[start({ patch: { repos: [...names(2000, "old/r"), ...names(1000)] } }), T0]], { add_repos_max: 1000 });
  assert.equal(g2.receipts[0].ok, true, JSON.stringify(g2.receipts[0]));
  assert.equal(admit(g2.state, ID, T0 + MIN).elevated, true);
  // a stored canonical repos patch adding more than the ceiling never elevates (was: delta skipped at admission)
  const s = run(world(), [[start({ patch: { add_repos: names(10) } }), T0]]).state;
  const gid = Object.keys(s.grants)[0];
  for (const [n, want] of [[1000, true], [1001, false]]) {
    const st = JSON.parse(JSON.stringify(s));
    st.grants[gid].patch = { repos: ["team/docs", ...names(n)] };
    assert.equal(admit(st, ID, T0 + MIN).elevated, false, `${n}: a changed patch without re-bound terms never elevates`);
    st.grants[gid].terms_hash = termsHash(st.grants[gid]); // isolate the repo rule
    assert.equal(admit(st, ID, T0 + MIN).elevated, want, `${n} stored additions`);
  }
  // a permanent list the canonical rule cannot carry (a 250-character entry) is refused AT START by the shorthand
  // too - never "Start ok, then admission refuses"
  const odd = world({ [ID]: normalizeProfile({ tier: "read-only", repos: ["team/" + "x".repeat(250)] }) });
  const o = run(odd, [[start({ patch: { add_repos: ["team/new"] } }), T0]]);
  assert.equal(o.receipts[0].ok, false);
  assert.equal(o.receipts[0].code, "bad_value");
  assert.equal(run(odd, [[start({ patch: { repos: ["team/" + "x".repeat(250), "team/new"] } }), T0]]).receipts[0].code, "bad_value", "same answer for the canonical route");
  // a later LOWER setting never cuts a running grant (admission uses the ceiling)
  const g3 = run(world(), [[start({ patch: { repos: ["team/docs", ...names(300)] } }), T0]], { add_repos_max: 1000 });
  assert.equal(admit(g3.state, ID, T0 + MIN).elevated, true);
});

test("2b-3 blocker 4: raises compare what the policies PERMIT (App allow-list, GitHub identities)", () => {
  const app = (fa) => normalizeProfile({ tier: "read-only", full_app: fa });
  const rows = [
    // full_app: empty allow-list = every command within risk / deny
    [{ full_app: { max_risk: 2, allow: ["perm:issues"], deny: [] } }, app({ max_risk: 2, allow: [], deny: [] }), "not_a_raise"], // empty -> restricted narrows
    [{ full_app: { max_risk: 3, allow: ["perm:issues"], deny: [] } }, app({ max_risk: 2, allow: [], deny: [] }), "not_a_raise"], // even with more risk
    [{ full_app: { max_risk: 3, allow: [], deny: [] } }, app({ max_risk: 2, allow: [], deny: [] }), true],
    [{ full_app: { max_risk: 2, allow: [], deny: [] } }, app({ max_risk: 2, allow: ["perm:issues"], deny: [] }), true], // restricted -> empty widens
    [{ full_app: { max_risk: 2, allow: [], deny: [] } }, app({ max_risk: 2, allow: [], deny: [] }), "not_a_raise"],
    [{ full_app_max_risk: 3 }, app({ max_risk: 2, allow: [], deny: ["delete-*"] }), true],
    // identities: token_access default + extra_tokens none drops a named extra token -> refused
    [{ token_access: "default" }, normalizeProfile({ token_access: ["main", "tok1"], extra_tokens: "none" }), "not_a_raise"],
    [{ token_access: "default", extra_tokens: "all" }, normalizeProfile({ token_access: ["main", "tok1"], extra_tokens: "none" }), true],
    [{ token_access: "default", extra_tokens: ["tok1"] }, normalizeProfile({ token_access: ["main", "tok1"], extra_tokens: "none" }), true], // + reserve
    [{ token_access: ["main", "tok1", "tok2"] }, normalizeProfile({ token_access: ["main", "tok1"] }), true],
    [{ token_access: ["main", "tok2"] }, normalizeProfile({ token_access: ["main", "tok1"] }), "not_a_raise"], // swaps one: not a widening
    [{ token_access: "default" }, normalizeProfile({ tier: "full", extra_tokens: "default" }), "not_a_raise"], // already everything
    [{ extra_tokens: "all" }, normalizeProfile({ tier: "full", extra_tokens: "default" }), "not_a_raise"], // default already = all when it can write
    [{ extra_tokens: "default", tier: "read-write" }, normalizeProfile({ extra_tokens: "none" }), true],
  ];
  for (const [patch, base, want] of rows) {
    const r = validatePatch(patch, base, { now: T0 });
    if (want === true) assert.equal(r.ok, true, JSON.stringify(patch) + " " + JSON.stringify(r));
    else { assert.equal(r.ok, false, JSON.stringify(patch)); assert.equal(r.code, want, JSON.stringify(patch) + " -> " + r.code); }
  }
  assert.deepEqual(tokenIdentities(normalizeProfile({ token_access: ["main", "tok1"] })), { main: true, reserve: false, extras: new Set(["tok1"]) });
  assert.deepEqual(tokenIdentities(normalizeProfile({ extra_tokens: "none" })), { main: true, reserve: true, extras: new Set() });
  assert.equal(tokenIdentities(normalizeProfile({ tier: "read-write" })).extras, "*");
  // reorder-only workflow list is a no-op, not a raise
  const wf = normalizeProfile({ workflow_writes: ["team/a", "team/b"] });
  assert.equal(validatePatch({ workflow_writes: ["team/b", "team/a"] }, wf, { now: T0 }).code, "not_a_raise");
  assert.equal(validatePatch({ workflow_writes: ["team/b", "team/a", "team/c"] }, wf, { now: T0 }).ok, true);
});

test("2b-3 blocker 6: presentation-only fields (label, listing) never end a grant; a permission edit still does", () => {
  const g = started();
  const gid = g.receipts[0].grant_id;
  for (const [name, fields] of [["listing", { listing: "full" }], ["label", { label: "Ana 9" }], ["both", { listing: "compact", label: "Z" }]]) {
    const r = run(g.state, [[partial(fields, "pe-" + name), T0 + MIN]]);
    assert.equal(r.receipts[0].ok, true, name);
    assert.equal(r.receipts[0].permission, false, name);
    assert.equal(r.state.grants[gid].state, "active", name);
    assert.equal(r.state.rows[ID].policy_rev, 1, name);
    assert.equal(admit(r.state, ID, T0 + 2 * MIN).elevated, true, name);
  }
  const p = run(g.state, [[partial({ listing: "full", calls_per_minute: 5 }, "pe-p"), T0 + MIN]]);
  assert.equal(p.state.grants[gid].reason, "permanent_edit");
  assert.equal(permissionKey(normalizeProfile({ listing: "full" })), permissionKey(normalizeProfile({ listing: "" })));
});

// ---------- piece 2b-4 (gaOA01 PR #439 review blockers 2 and 5) ----------
test("2b-4 blocker 2: admission elevates only the approved canonical terms of this revision; eligibility checked at issuance", () => {
  const g = started();
  const gid = g.receipts[0].grant_id;
  const base = g.state.rows[ID].profile;
  const dec = (mut, now = T0 + MIN) => { const st = JSON.parse(JSON.stringify(g.state)); mut(st.grants[gid]); return timedDecision(base, st.grants[gid], ctxOf(st, ID, now)); };
  assert.equal(dec(() => {}).elevated, true);
  for (const [name, mut, reason] of [
    ["another legal raise (tier full), not re-bound", (x) => { x.patch = { tier: "full" }; }, "terms_mismatch"],
    ["legal raise + extra repo, not re-bound", (x) => { x.patch = { tier: "read-write", repos: ["team/docs", "team/x"] }; }, "terms_mismatch"],
    ["later end, not re-bound", (x) => { x.end_at = isoAt(T0 + 999 * MIN); x.effective_end_at = x.end_at; }, "terms_mismatch"],
    ["revision bumped, not re-bound", (x) => { x.grant_rev = 2; }, "terms_mismatch"],
    ["hash missing", (x) => { delete x.terms_hash; }, "terms_mismatch"],
    ["hash of other terms", (x) => { x.terms_hash = termsHash({ ...x, patch: { tier: "full" } }); }, "terms_mismatch"],
    // control: the same canonical terms recomputed elevate. (The hash binds terms to the revision; it is not a
    // secret - a writer that re-binds OTHER terms is the storage-authentication problem of step 3.)
    ["control: same terms re-bound", (x) => { x.terms_hash = termsHash(x); }, null],
  ]) {
    const d = dec(mut);
    if (reason === null) { assert.equal(d.elevated, true, name); continue; }
    assert.equal(d.elevated, false, name);
    assert.equal(d.reason, reason, name);
    assert.equal(d.profile, base, name + ": the exact permanent base");
  }
  // extend re-binds the new revision: still elevated, new hash
  const e = run(g.state, [[extOf(g.receipts[0]), T0 + MIN]]);
  const ge = e.state.grants[gid];
  assert.notEqual(ge.terms_hash, g.state.grants[gid].terms_hash);
  assert.equal(ge.terms_hash, termsHash(ge));
  assert.equal(admit(e.state, ID, T0 + 2 * MIN).elevated, true);
  // load refuses a malformed hash (damaged), admission declines a well-formed wrong one
  const bad = JSON.parse(JSON.stringify(g.state)); bad.grants[gid].terms_hash = "zz";
  assert.equal(loadState(bad).ok, false);
  // issuance eligibility: a raised expires_at never makes a grant whose connection was NOT live at start_at elevate
  const exp = isoAt(T0 + 30 * MIN);
  const r = run(world({ [ID]: normalizeProfile({ ...BASE, expires_at: exp }) }), [[start({ duration_minutes: 120, patch: { expires_at: isoAt(T0 + 240 * MIN) } }), T0]]);
  const rg = r.receipts[0].grant_id;
  assert.equal(admit(r.state, ID, T0 + 60 * MIN).elevated, true, "live at start: the raise carries it past the permanent date");
  const late = JSON.parse(JSON.stringify(r.state));
  const lg = late.grants[rg];
  lg.start_at = isoAt(T0 + 31 * MIN); lg.terms_hash = termsHash(lg); // well-formed record issued after the connection ended
  const d = timedDecision(late.rows[ID].profile, lg, ctxOf(late, ID, T0 + 60 * MIN));
  assert.equal(d.elevated, false);
  assert.equal(d.reason, "not_live_at_start");
  lg.start_at = isoAt(T0 + 30 * MIN); lg.terms_hash = termsHash(lg); // == expiry: already expired at issuance
  assert.equal(timedDecision(late.rows[ID].profile, lg, ctxOf(late, ID, T0 + 60 * MIN)).reason, "not_live_at_start");
});

test("2b-4 blocker 5: credentials / opaque row data are never copied into a grant, receipt or event", () => {
  const SENT = "SENTINEL-7f3a";
  const raw = {
    ...RESTRICTED_RAW, label: "R",
    x_vendor_ext: { secret: SENT + "-nested", token: "ghp_" + SENT }, api_token: "github_pat_" + SENT, private_key: "-----BEGIN " + SENT,
    full_app: { ...RESTRICTED_RAW.full_app, client_secret: SENT + "-app" },
  };
  const s0 = world(); s0.rows[ID] = rowFrom(raw);
  const steps = [
    [start({ patch: { tier: "full", token_access: "default", extra_tokens: "all", full_app: { max_risk: 4, allow: ["perm:issues"], deny: [] } } }), T0],
    [extOf({ grant_id: `tg_${ID}_1_1` }, { request_id: "x2" }), T0 + MIN],
    [{ type: "end", request_id: "x3", id: ID, generation: 1, grant_id: `tg_${ID}_1_1`, grant_rev: 2 }, T0 + 2 * MIN],
    [start({ request_id: "x4", patch: { calls_per_minute: 99 }, base_rev: 1 }), T0 + 3 * MIN],
    [{ type: "stop", request_id: "x5" }, T0 + 4 * MIN],
  ];
  const { state, receipts, events } = run(s0, steps);
  for (const r of receipts) assert.equal(r.ok, true, JSON.stringify(r));
  const leak = (x) => /SENTINEL|ghp_|github_pat_|BEGIN /.test(JSON.stringify(x));
  for (const [name, x] of [["grants", state.grants], ["receipts", receipts], ["stored receipts", state.receipts], ["events", events]]) assert.equal(leak(x), false, name);
  for (const g of Object.values(state.grants)) {
    assert.deepEqual(Object.keys(g.before).sort(), ["normalized_base", "policy_rev", "row_rev", "stored"]);
    assert.deepEqual(Object.keys(g.before.normalized_base).sort(), [...PERMISSION_FIELDS].sort());
  }
  assert.deepEqual(PERMISSION_FIELDS, CLASSIC_OWNED.filter((k) => k !== "label" && k !== "listing"));
  // the opaque data stays on the permanent revision (referenced, untouched)
  assert.equal(state.rows[ID].raw_base.api_token, "github_pat_" + SENT);
  assert.equal(state.rows[ID].raw_base.x_vendor_ext.secret, SENT + "-nested");
  assert.equal(state.grants[`tg_${ID}_1_1`].before.row_rev, s0.rows[ID].row_rev);
  // a record carrying raw row data (old shape) is damaged state
  const old = JSON.parse(JSON.stringify(state)); old.grants[`tg_${ID}_1_1`].before.raw_base = raw;
  assert.equal(loadState(old).ok, false);
  const extra = JSON.parse(JSON.stringify(state)); extra.grants[`tg_${ID}_1_1`].before.normalized_base.api_token = "x";
  assert.equal(loadState(extra).ok, false);
});

// ---------- piece 2b-5 (gaOA01 re-review 62d57435) ----------
test("2b-5 blocker 2: Extend verifies the current revision's terms; a mismatch is refused (no new hash, no elevation)", () => {
  const g = started();
  const gid = g.receipts[0].grant_id;
  for (const [name, mut] of [
    ["patch swapped for another legal raise", (x) => { x.patch = { tier: "full" }; }],
    ["end moved", (x) => { x.end_at = isoAt(T0 + 600 * MIN); x.effective_end_at = x.end_at; }],
    ["hash of other terms", (x) => { x.terms_hash = termsHash({ ...x, patch: { tier: "full" } }); }],
    ["non-canonical patch re-hashed", (x) => { x.patch = { add_repos: ["team/x"] }; x.terms_hash = termsHash(x); }],
  ]) {
    const st = JSON.parse(JSON.stringify(g.state)); mut(st.grants[gid]);
    const before = JSON.stringify(st.grants[gid]);
    const r = applyTimed(st, extOf(g.receipts[0]), { now: T0 + MIN });
    assert.equal(r.receipt.ok, false, name);
    assert.equal(r.receipt.code, "terms_mismatch", name);
    assert.equal(JSON.stringify(r.state.grants[gid]), before, name + ": no new hash, nothing changed");
    assert.deepEqual(r.events, [], name);
    assert.equal(admit(r.state, ID, T0 + 2 * MIN).elevated, false, name + ": no elevation");
  }
  // the untouched grant still extends (control)
  assert.equal(run(g.state, [[extOf(g.receipts[0]), T0 + MIN]]).receipts[0].ok, true);
});

test("2b-5 blocker 5: reload deep-checks the before-image (unknown nested members / wrong types / non-canonical refused)", () => {
  const s0 = world(); s0.rows[ID] = rowFrom(RESTRICTED_RAW);
  const st = run(s0, [[start({ patch: { tier: "full" } }), T0]]).state;
  const gid = Object.keys(st.grants)[0];
  assert.equal(loadState(JSON.parse(JSON.stringify(st))).ok, true, "control");
  for (const [name, mut] of [
    ["unknown member inside full_app", (nb) => { nb.full_app.client_secret = "SENTINEL"; }],
    ["unknown member inside a list entry", (nb) => { nb.repos = [{ name: "team/docs", token: "x" }]; }],
    ["wrong type", (nb) => { nb.calls_per_minute = "10"; }],
    ["non-canonical tier", (nb) => { nb.tier = "admin"; }],
    ["non-canonical token list", (nb) => { nb.token_access = "main"; }],
    ["nested object where a string belongs", (nb) => { nb.expires_at = { at: "x" }; }],
  ]) {
    const bad = JSON.parse(JSON.stringify(st)); mut(bad.grants[gid].before.normalized_base);
    assert.equal(loadState(bad).ok, false, name);
    const r = applyTimed(bad, { type: "stop", request_id: "z" }, { now: T0 + MIN });
    assert.equal(r.receipt.code, "corrupt_state", name);
    assert.deepEqual(r.state, bad, name + ": unchanged");
    assert.equal(admit(bad, ID, T0 + MIN).available, false, name + ": damaged state never elevates");
  }
});

test("2b-5 NEW: removing a duplicate permanent repo entry keeps the grant valid on BOTH repo routes (distinct counting)", () => {
  const names = (n) => Array.from({ length: n }, (_, i) => "team/x" + i);
  const dup = { tier: "read-only", repos: ["team/docs", "team/docs"] };
  for (const [route, patch] of [["add_repos", { add_repos: names(1000) }], ["repos", { repos: ["team/docs", "team/docs", ...names(1000)] }]]) {
    const s0 = world(); s0.rows[ID] = rowFrom(dup);
    const g = run(s0, [[start({ patch }), T0]], { add_repos_max: 1000 });
    assert.equal(g.receipts[0].ok, true, route + " " + JSON.stringify(g.receipts[0]));
    const gid = g.receipts[0].grant_id;
    assert.equal(g.state.grants[gid].patch.repos.length, 1001, route + ": canonical list is de-duplicated");
    assert.equal(admit(g.state, ID, T0 + MIN).elevated, true, route + ": elevated before");
    // remove only the duplicate: same permission -> grant kept, policy_rev unchanged ...
    const e = run(g.state, [[partial({ repos: ["team/docs"] }), T0 + 2 * MIN]]);
    assert.equal(e.receipts[0].ok, true);
    assert.equal(e.receipts[0].permission, false, route);
    assert.equal(e.receipts[0].kept_grant, gid, route);
    assert.equal(e.state.rows[ID].policy_rev, 1, route);
    // ... and the next admission still elevates (was: bad_patch:bad_value)
    const d = admit(e.state, ID, T0 + 3 * MIN);
    assert.equal(d.elevated, true, route + ": " + d.reason);
    assert.equal(d.profile.repos.length, 1001);
    // adding the duplicate back is also not a permission change and keeps it
    const back = run(e.state, [[partial({ repos: ["team/docs", "TEAM/DOCS"] }, "r-back"), T0 + 4 * MIN]]);
    assert.equal(back.receipts[0].kept_grant, gid);
    assert.equal(admit(back.state, ID, T0 + 5 * MIN).elevated, true, route + ": duplicate added back");
  }
  // 1001 DISTINCT additions are still refused, duplicates or not
  const s1 = world(); s1.rows[ID] = rowFrom(dup);
  assert.equal(run(s1, [[start({ patch: { repos: ["team/docs", ...names(1001)] } }), T0]], { add_repos_max: 1000 }).receipts[0].code, "bad_value");
  assert.equal(run(s1, [[start({ patch: { repos: ["team/docs", ...names(1000), ...names(1000)] } }), T0]], { add_repos_max: 1000 }).receipts[0].ok, true, "a repeated addition counts once");
  // de-duplication is case-insensitive (enforcement matches case-insensitively); the first spelling is kept
  const ci = run(s1, [[start({ patch: { repos: ["team/docs", "TEAM/DOCS", "Team/New", "team/new"] } }), T0]]);
  assert.deepEqual(ci.state.grants[ci.receipts[0].grant_id].patch.repos, ["team/docs", "Team/New"]);
});

// ---------- piece 2b-6 (gaOA01 re-review 64445c34) ----------
test("2b-6 blocker 5: expires_at must be null or a date STRING in every state path (before-image, row, edit)", () => {
  const s0 = world({ [ID]: normalizeProfile({ ...BASE, expires_at: isoAt(T0 + 30 * MIN) }) });
  const st = run(s0, [[start({ patch: { expires_at: null } }), T0]]).state; // a grant that clears expiry
  const gid = Object.keys(st.grants)[0];
  assert.equal(loadState(JSON.parse(JSON.stringify(st))).ok, true, "control");
  for (const v of [{ at: isoAt(T0 + DAY) }, [isoAt(T0 + DAY)], 5, true, "", "not-a-date"]) {
    const bad = JSON.parse(JSON.stringify(st)); bad.grants[gid].before.normalized_base.expires_at = v;
    assert.equal(loadState(bad).ok, false, "before-image " + JSON.stringify(v));
    assert.equal(admit(bad, ID, T0 + MIN).available, false);
    const row = JSON.parse(JSON.stringify(st)); row.rows[ID].raw_base = { ...row.rows[ID].raw_base, expires_at: v }; row.rows[ID].profile.expires_at = v;
    assert.equal(loadState(row).ok, false, "row " + JSON.stringify(v)); // 2b-7: "" refused too (raw value checked)
  }
  // a permanent edit / trusted replace with a non-string date is refused like any malformed date
  for (const v of [{ toString: () => "2027-01-01" }, ["2027-01-01"]]) {
    assert.equal(run(st, [[partial({ expires_at: v }, "pe"), T0 + MIN]]).receipts[0].code, "invalid_field", JSON.stringify(v));
  }
});

test("2b-6 NEW a: 2002 copies of one permanent repo + 1 addition: both Start routes give the same (distinct-count) answer", () => {
  const copies = Array.from({ length: 2002 }, () => "team/docs");
  for (const n of [1, 1000]) {
    const add = Array.from({ length: n }, (_, i) => "team/new" + i);
    const s0 = world({ [ID]: normalizeProfile({ tier: "read-only", repos: copies }) });
    const L = { add_repos_max: 1000 };
    const a = run(s0, [[start({ patch: { add_repos: add } }), T0]], L).receipts[0];
    const b = run(s0, [[start({ patch: { repos: [...copies, ...add] } }), T0]], L).receipts[0];
    assert.equal(a.ok, true, `add_repos ${n}: ${JSON.stringify(a)}`);
    assert.equal(b.ok, true, `repos ${n}: ${JSON.stringify(b)}`);
  }
  const s0 = world({ [ID]: normalizeProfile({ tier: "read-only", repos: copies }) });
  const add = Array.from({ length: 1001 }, (_, i) => "team/new" + i);
  assert.equal(run(s0, [[start({ patch: { add_repos: add } }), T0]], { add_repos_max: 1000 }).receipts[0].code, "bad_repos");
  assert.equal(run(s0, [[start({ patch: { repos: [...copies, ...add] } }), T0]], { add_repos_max: 1000 }).receipts[0].ok, false);
  const g = run(s0, [[start({ patch: { add_repos: ["team/x"] } }), T0]]);
  assert.deepEqual(g.state.grants[g.receipts[0].grant_id].patch.repos, ["team/docs", "team/x"]);
  assert.equal(admit(g.state, ID, T0 + MIN).elevated, true);
});

test("2b-6 NEW b: de-duplication uses EXACTLY the Worker's matcher (Unicode look-alikes stay distinct; ASCII case folds)", () => {
  const KELVIN = "\u212A", LONG_S = "\u017F", DOTLESS = "\u0131";
  // the Worker's own glob is the oracle: matchKey equality <=> mutual glob match for literal entries
  for (const [a, b] of [["release-K", "release-" + KELVIN], ["s", LONG_S], ["i", DOTLESS], ["release-k", "release-K"], ["Team/Docs", "team/docs"], ["\u00e9", "\u00c9"], ["a", "b"]]) {
    assert.equal(matchKey(a) === matchKey(b), glob(a, b) && glob(b, a), `${a} vs ${b}`);
  }
  // reviewer repro: release-K + release-(Kelvin), add main -> all 3 kept
  const s0 = world({ [ID]: normalizeProfile({ tier: "read-only", write_branches: ["release-K", "release-" + KELVIN] }) });
  const g = run(s0, [[start({ patch: { write_branches: ["release-K", "release-" + KELVIN, "main"] } }), T0]]);
  assert.equal(g.receipts[0].ok, true, JSON.stringify(g.receipts[0]));
  assert.deepEqual(g.state.grants[g.receipts[0].grant_id].patch.write_branches, ["release-K", "release-" + KELVIN, "main"]);
  assert.deepEqual(admit(g.state, ID, T0 + MIN).profile.write_branches, ["release-K", "release-" + KELVIN, "main"]);
  // dropping the look-alike is NOT a raise (it removes access the Worker grants)
  assert.equal(run(s0, [[start({ patch: { write_branches: ["release-K", "main"] } }), T0]]).receipts[0].code, "not_a_raise");
  // ASCII case variants ARE one entry for the Worker (glob is case-insensitive), so they fold
  const s1 = world({ [ID]: normalizeProfile({ tier: "read-only", write_branches: ["dev"] }) });
  const c = run(s1, [[start({ patch: { write_branches: ["dev", "DEV", "main"] } }), T0]]);
  assert.deepEqual(c.state.grants[c.receipts[0].grant_id].patch.write_branches, ["dev", "main"]);
  // permanent edit: swapping a look-alike IS a permission edit (ends the grant); an ASCII case change is not
  const pe = run(g.state, [[partial({ write_branches: ["release-K", "release-k"] }, "pe1"), T0 + MIN]]);
  assert.equal(pe.receipts[0].permission, true);
  const repos = world({ [ID]: normalizeProfile({ tier: "read-only", repos: ["team/docs"] }) });
  const rg = run(repos, [[start(), T0]]);
  assert.equal(run(rg.state, [[partial({ repos: ["Team/Docs"] }, "pe2"), T0 + MIN]]).receipts[0].permission, false);
  assert.equal(run(rg.state, [[partial({ repos: ["team/doc" + LONG_S] }, "pe3"), T0 + MIN]]).receipts[0].permission, true);
  // add_repos: a look-alike of an allowed repo is a NEW repo for the Worker (not "already_allowed")
  assert.equal(run(repos, [[start({ patch: { add_repos: ["team/doc" + LONG_S] } }), T0]]).receipts[0].code, "bad_repo", "non-ASCII is not a valid repo name anyway");
});

// ---------- piece 2b-7 (gaOA01 re-review 4ce86727) ----------
test("2b-7 blocker 5: expires_at is ONLY null or a date string - false / 0 / '' / numbers / booleans / objects / arrays refused on every path; existing expiry intact", () => {
  const END = isoAt(T0 + 30 * MIN);
  const s0 = world({ [ID]: normalizeProfile({ ...BASE, expires_at: END }) });
  const g = run(s0, [[start({ patch: { tier: "full" } }), T0]]);
  const st = g.state, gid = g.receipts[0].grant_id;
  assert.equal(st.rows[ID].profile.expires_at, END);
  const BAD = [false, 0, "", 1, -1, true, NaN, {}, { at: END }, [END], undefined];
  const rep = (raw, rid) => ({ type: "permanent_edit", request_id: rid, id: ID, generation: 1, base_rev:1, edit: { kind: "replace", provenance: "server_merge", raw } });
  for (const v of BAD) {
    const tag = String(v) + " " + typeof v;
    // 1. edits: partial, whole form, trusted replace -> invalid_field, nothing changes, expiry kept, grant still runs
    for (const action of [partial({ expires_at: v }, "e1"), form({ ...BASE, expires_at: v }, "e2"), rep({ ...BASE, expires_at: v }, "e3")]) {
      const r = run(st, [[action, T0 + MIN]]);
      assert.equal(r.receipts[0].code, "invalid_field", "edit " + tag);
      assert.equal(r.receipts[0].field, "expires_at", "edit " + tag);
      assert.equal(core(r.state), core(st), "unchanged " + tag);
      assert.equal(r.events.length, 0);
      assert.equal(r.state.rows[ID].profile.expires_at, END);
      assert.equal(r.state.grants[gid].state, "active");
      const a = admit(r.state, ID, T0 + 31 * MIN);
      assert.equal(a.profile.expires_at, END, "expiry kept " + tag);
      assert.equal(a.elevated, false, "no elevation past the kept expiry " + tag);
      assert.equal(admit(r.state, ID, T0 + 2 * MIN).elevated, true);
    }
    // 2. raw-row reload (the cached profile keeps the real end date; only the stored raw value is bad)
    const row = JSON.parse(JSON.stringify(st)); row.rows[ID].raw_base = { ...row.rows[ID].raw_base, expires_at: v };
    if (v !== undefined) assert.equal(loadState(row).ok, false, "raw row " + tag);
    // ... and also when the cached profile is made CONSISTENT with what the normalizer derives from the bad raw value
    // (false / 0 / "" normalize to null = "no expiry"): the raw value itself must be refused, not silently cleared
    const rowc = JSON.parse(JSON.stringify(st)); rowc.rows[ID].raw_base = { ...rowc.rows[ID].raw_base, expires_at: v };
    rowc.rows[ID].profile = JSON.parse(JSON.stringify(normalizeProfile(rowc.rows[ID].raw_base, rowc.default_tier)));
    if (v !== undefined) {
      assert.equal(loadState(rowc).ok, false, "raw row (consistent cache) " + tag);
      assert.equal(admit(rowc, ID, T0 + 31 * MIN).available, false, "damaged row never answers " + tag);
    }
    // 3. snapshot (before-image) reload
    const snap = JSON.parse(JSON.stringify(st)); snap.grants[gid].before.normalized_base.expires_at = v;
    if (v !== undefined) {
      assert.equal(loadState(snap).ok, false, "before-image " + tag);
      assert.equal(admit(snap, ID, T0 + MIN).elevated, false);
    }
    // 4. grant patch: refused at Start (nothing issued) and on reload of a stored patch
    if (v !== undefined) {
      const s = run(s0, [[start({ patch: { expires_at: v } }), T0]]);
      assert.equal(s.receipts[0].ok, false, "start " + tag);
      assert.equal(Object.keys(s.state.grants).length, 0);
      assert.equal(s.state.rows[ID].profile.expires_at, END);
      const gp = JSON.parse(JSON.stringify(st)); gp.grants[gid].patch = { ...gp.grants[gid].patch, expires_at: v };
      assert.equal(loadState(gp).ok, false, "grant patch " + tag);
      assert.equal(admit(gp, ID, T0 + MIN).elevated, false);
    }
  }
  // control: null clears expiry (permission edit), a date string sets it, absent leaves it
  assert.equal(loadState(JSON.parse(JSON.stringify(st))).ok, true);
  const cleared = run(st, [[partial({ expires_at: null }, "ok1"), T0 + MIN]]);
  assert.equal(cleared.receipts[0].ok, true); assert.equal(cleared.state.rows[ID].profile.expires_at, null);
  const later = isoAt(T0 + DAY);
  const moved = run(st, [[partial({ expires_at: later }, "ok2"), T0 + MIN]]);
  assert.equal(moved.receipts[0].ok, true); assert.equal(moved.state.rows[ID].profile.expires_at, later);
  const label = run(st, [[partial({ label: "x" }, "ok3"), T0 + MIN]]);
  assert.equal(label.state.rows[ID].profile.expires_at, END);
});

// ---------- piece 2b-8 (gaOA01 re-review 5403edd7) ----------
test("2b-8: loadState checks the STORED grant patch's expires_at raw (null or a date string only; '' / false / 0 refused)", () => {
  // reviewer repro: 30-minute grant on a connection that expires in 120 minutes; stored patch gets expires_at ""
  const s0 = world({ [ID]: normalizeProfile({ ...BASE, expires_at: isoAt(T0 + 120 * MIN) }) });
  for (const patch of [{ tier: "full" }, { tier: "full", expires_at: isoAt(T0 + DAY) }]) {
    const g = run(s0, [[start({ duration_minutes: 30, patch }), T0]]);
    assert.equal(g.receipts[0].ok, true, JSON.stringify(g.receipts[0]));
    const gid = g.receipts[0].grant_id;
    assert.equal(loadState(JSON.parse(JSON.stringify(g.state))).ok, true, "control");
    for (const v of ["", false, 0, 5, true, {}, [isoAt(T0 + DAY)], "not-a-date"]) {
      const bad = JSON.parse(JSON.stringify(g.state)); bad.grants[gid].patch.expires_at = v;
      assert.equal(loadState(bad).ok, false, "stored patch expires_at " + JSON.stringify(v));
      assert.equal(admit(bad, ID, T0 + MIN).available, false, "damaged state never answers");
      assert.equal(applyTimed(bad, { type: "end", request_id: "r-end", id: ID, generation: 1, grant_id: gid }, { now: T0 + MIN }).receipt.code, "corrupt_state");
    }
    // null is a valid stored shape: it loads (admission then judges the terms: the hash no longer matches -> base)
    const nul = JSON.parse(JSON.stringify(g.state)); nul.grants[gid].patch.expires_at = null;
    assert.equal(loadState(nul).ok, true, "null loads");
    assert.equal(admit(nul, ID, T0 + MIN).elevated, false, "tampered terms never elevate");
  }
});

// ---------- purity ----------
test("purity: never mutates input; same input -> same output; deep-independent output; no clock/env/network", () => {
  const s = deepFreeze(started().state);
  const gid = Object.keys(s.grants)[0];
  const actions = [
    start({ request_id: "n1" }), extOf({ grant_id: gid }, { request_id: "n2", add_minutes: 5 }),
    { type: "end", request_id: "n3", id: ID, generation: 1, grant_id: gid, grant_rev: 1 }, { type: "stop", request_id: "n4" },
    form({ ...BASE, tier: "full" }, "n5"), { type: "reset", request_id: "n6", id: ID, generation: 1 },
    { type: "delete", request_id: "n7", id: ID, generation: 1 }, { type: "expire", grant_id: gid }, { type: "bogus", request_id: "n8" },
  ];
  for (const a of actions) {
    const fa = deepFreeze(structuredClone(a));
    const one = applyTimed(s, fa, { now: T0 + MIN }), two = applyTimed(s, fa, { now: T0 + MIN });
    assert.deepEqual(one, two, a.type);
    one.state.grants[gid].before.normalized_base.repos.push("scribble");
    assert.equal(s.grants[gid].before.normalized_base.repos.includes("scribble"), false, a.type + ": deep-independent");
  }
  assert.equal(applyTimed(s, start({ request_id: "n10" }), { now: NaN }).receipt.code, "bad_clock");
  assert.equal(applyTimed(s, start({ request_id: "n11" }), { now: 9e15 }).receipt.code, "bad_clock", "unrepresentable clock refused, no RangeError");
  const src = fs.readFileSync(new URL("../src/timed-access.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  for (const bad of [/\bfetch\s*\(/, /Date\.now\s*\(/, /\benv\./, /\bSTATE\b/, /new Date\(\)/, /Math\.random/]) assert.doesNotMatch(src, bad, String(bad));
  assert.deepEqual([...src.matchAll(/^import .* from "(.*)";$/gm)].map((m) => m[1]), ["./profiles.js", "./full-app.js"]); // both pure parsers
});

// ---------- not wired: what wrangler actually ships (step 3b-1 fix 4, coordinator decision) ----------
// The Worker is bundled with esbuild exactly as wrangler does (bundle, esm, platform neutral, cloudflare:* and node:*
// external) with a metafile; metafile.inputs is the authoritative list of every module the deployed Worker contains.
// esbuild comes from worker/package.json (devDependency, pinned to wrangler 4.169.1's esbuild 0.28.2) when installed,
// else from `npx --yes esbuild@0.28.2`. If neither works the test FAILS (no skip).
import { spawnSync } from "node:child_process";
const ESBUILD_VERSION = "0.28.2"; // = wrangler@4.169.1 dependencies.esbuild (deploy.yml pins wrangler 4.169.1)
const WORKER_DIR = fileURLToPath(new URL("../", import.meta.url));
async function bundleInputs(entry) {
  const opts = { entryPoints: [entry], bundle: true, format: "esm", platform: "neutral", metafile: true, write: false, external: ["cloudflare:*", "node:*"], logLevel: "silent", absWorkingDir: WORKER_DIR };
  let esbuild = null;
  try { esbuild = await import("esbuild"); } catch { esbuild = null; }
  if (esbuild && esbuild.build) {
    assert.equal(esbuild.version, ESBUILD_VERSION, "installed esbuild matches wrangler's");
    const r = await esbuild.build(opts);
    return r.metafile.inputs;
  }
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "esb-"));
  const meta = nodePath.join(dir, "meta.json"), out = nodePath.join(dir, "out.mjs");
  const args = ["--yes", `esbuild@${ESBUILD_VERSION}`, entry, "--bundle", "--format=esm", "--platform=neutral", "--external:cloudflare:*", "--external:node:*", `--metafile=${meta}`, `--outfile=${out}`, "--log-level=error"];
  const win = process.platform === "win32";
  const r = spawnSync(win ? "npx.cmd" : "npx", win ? args.map((a) => `"${a}"`) : args, { cwd: WORKER_DIR, encoding: "utf8", shell: win, timeout: 170000 });
  assert.equal(r.status, 0, "esbuild must run (devDependency or npx): " + String(r.error || r.stderr || "").slice(0, 400));
  const inputs = JSON.parse(fs.readFileSync(meta, "utf8")).inputs;
  fs.rmSync(dir, { recursive: true, force: true });
  return inputs;
}
// Step 3b-2 (+ fix): TimedShadow is bound (wrangler.toml TIMED_SHADOW, migration v5). The bound class extends
// DurableObject from "cloudflare:workers", so it lives in timed-shadow-entry.js and is exported only by the wrangler
// entry worker-entry.js (= index.js + that class). The shipped bundle therefore contains the shadow modules, but the
// import graph (esbuild metafile `imports`) must be exactly
//   src/worker-entry.js --(re-export)--> src/timed-shadow-entry.js --> src/timed-shadow-do.js --> src/timed-access.js
// with no other importer of any of them (index.js reaches none). Step 3c: timed-shadow-do.js also imports
// timed-classic.js (the seed translates classic rows itself); timed-shadow-do.js is its ONLY importer.
const base = (p) => nodePath.basename(p);
const CHAIN = [["worker-entry.js", "timed-shadow-entry.js"], ["timed-shadow-entry.js", "timed-shadow-do.js"], ["timed-shadow-do.js", "timed-access.js"], ["timed-shadow-do.js", "timed-classic.js"]];
const OUT_ALLOWED = { "timed-shadow-entry.js": ["timed-shadow-do.js"], "timed-shadow-do.js": ["timed-access.js", "timed-classic.js", "timed-reconcile.js"] };
function wiringProblems(inputs, entry = "src/worker-entry.js") {
  const bad = [];
  const files = Object.keys(inputs);
  const find = (n) => files.filter((p) => base(p) === n);
  const edges = (p) => (inputs[p].imports || []).filter((e) => !e.external);
  const importers = (n) => files.filter((p) => edges(p).some((e) => base(e.path) === n));
  for (const n of ["timed-shadow-entry.js", "timed-shadow-do.js", "timed-access.js", "timed-classic.js"]) if (find(n).length !== 1) bad.push(n + " present " + find(n).length + "x");
  for (const [from, to] of CHAIN) {
    // 3e-2 (owner decision): timed-admin.js (shadow-only admin preview) is the ONE extra importer of the classic
    // translation; of nothing else in the chain
    const imp = importers(to).filter((p) => !(to === "timed-classic.js" && base(p) === "timed-admin.js"));
    const want = from === "worker-entry.js" ? entry : find(from)[0];
    if (imp.length !== 1 || imp[0] !== want) bad.push(to + " imported by " + JSON.stringify(imp));
    const src = want && inputs[want] ? edges(want).filter((e) => base(e.path) === to) : [];
    if (src.length !== 1 || src[0].kind !== "import-statement") bad.push(from + " -> " + to + " edges " + JSON.stringify(src));
  }
  // the shadow modules import nothing but their links of the chain
  for (const [from, allowed] of Object.entries(OUT_ALLOWED)) {
    const f = find(from)[0];
    const out = f ? edges(f).map((e) => base(e.path)) : [];
    if (out.some((n) => !allowed.includes(n))) bad.push(from + " imports " + JSON.stringify(out));
  }
  const idx = inputs["src/index.js"];
  if (!idx) bad.push("index.js missing from the bundle");
  // 3d: the ONE sanctioned timed import of index.js is timed-mirror.js (post-commit mirror, off by default)
  // 3f-2: ... and timed-tap.js (the sampled tap, off by default), which itself imports only timed-mirror.js
  else if (edges("src/index.js").some((e) => /^timed-/.test(base(e.path)) && !["timed-mirror.js", "timed-tap.js"].includes(base(e.path)))) bad.push("index.js imports a timed module");
  for (const f of find("timed-tap.js")) if (edges(f).some((e) => base(e.path) !== "timed-mirror.js")) bad.push("timed-tap.js imports " + JSON.stringify(edges(f).map((e) => e.path)));
  // The shared outcome classifier must remain a leaf, reachable only from admin and the shadow object.
  for (const f of find("timed-reconcile.js")) {
    if (inputs[f].imports.length) bad.push("timed-reconcile.js must not import anything");
    const callers = importers("timed-reconcile.js").map(base).sort();
    if (callers.join(",") !== "timed-admin.js,timed-shadow-do.js") bad.push("timed-reconcile.js imported by " + callers);
  }
  // ... and timed-mirror.js imports nothing, so it cannot reach the model, the classic translation or the object
  for (const f of find("timed-mirror.js")) if ((inputs[f].imports || []).length) bad.push("timed-mirror.js imports " + JSON.stringify(inputs[f].imports.map((e) => e.path)));
  return bad;
}

test("3b-2 bound, not called: the wrangler bundle reaches the shadow modules only via worker-entry -> timed-shadow-entry -> timed-shadow-do -> timed-access; index.js alone reaches none", { timeout: 300000 }, async () => {
  const toml = fs.readFileSync(nodePath.join(WORKER_DIR, "wrangler.toml"), "utf8");
  const main = /^main = "([^"]+)"$/m.exec(toml)[1];
  assert.equal(main, "src/worker-entry.js");
  const inputs = await bundleInputs(main); // exactly what wrangler ships
  const names = Object.keys(inputs).map(base);
  assert.ok(names.includes("index.js") && names.includes("profiles.js") && names.length > 10, "the bundle is the real Worker: " + names.length + " inputs");
  assert.deepEqual(wiringProblems(inputs), []);
  // the Worker module itself (what the Node tests and admin-browser bundle) contains no timed module at all
  const idxNames = Object.keys(await bundleInputs("src/index.js")).map(base);
  for (const file of ['policy-book-entry.js', 'policy-book.js']) {
    assert.ok(names.includes(file), `missing deployment module: ${file}`);
    assert.ok(!idxNames.includes(file), `unexpected classic dependency: ${file}`);
  }
  // (3d: except timed-mirror.js, the sanctioned post-commit mirror that imports nothing)
  // (3e: and timed-admin.js, the shadow-only admin diagnostics: it imports no model / translation / object module -
  //  asserted on its source below - and reaches the object only through timed-mirror.js)
  // (3e-2: timed-admin.js imports the classic TRANSLATION, so timed-classic.js is in this bundle too; the model
  //  timed-access.js and the object timed-shadow-do.js / timed-shadow-entry.js still are not)
  // (3f-2: and timed-tap.js, the sampled tap: it imports only timed-mirror.js - asserted in wiringProblems)
  const timedInIdx = idxNames.filter((n) => /^timed-/.test(n) && n !== "timed-mirror.js" && n !== "timed-admin.js" && n !== "timed-classic.js" && n !== "timed-reconcile.js" && n !== "timed-tap.js");
  assert.equal(timedInIdx.length, 0, timedInIdx.join(","));
  // only timed-mirror.js (the one 3d call site, imports nothing) names the binding; only the chain files name the model /
  // classic translation / object modules
  const srcDir = nodePath.join(WORKER_DIR, "src");
  const codeOnly = (t) => t.split("\n").map((l) => l.replace(/\s*\/\/.*$/, "")).join("\n");
  for (const f of fs.readdirSync(srcDir, { recursive: true }).filter((x) => /\.m?js$/.test(x))) {
    const t = codeOnly(fs.readFileSync(nodePath.join(srcDir, f), "utf8"));
    if (base(f) !== 'policy-copy.js') assert.doesNotMatch(t, /\bPOLICY_BOOK\b/, f + ': binding restricted to comparison module');
    else assert.doesNotMatch(t, /\.commit\(|\.put\(|\.delete\(|\bpolicyTxn\b|\bsaveProfiles\b/);
    // 3d: the binding is named only by timed-mirror.js (the one call site); settings TIMED_SHADOW_* are not the binding
    if (base(f) !== "timed-mirror.js") assert.doesNotMatch(t, /\bTIMED_SHADOW\b/, f);
    if (!/^timed-/.test(base(f)) && base(f) !== "worker-entry.js") assert.doesNotMatch(t, /timed-(access|classic|shadow)/, f);
  }
  // 3e: timed-admin.js is in the Worker bundle, so its imports are pinned: mirror, classic modules and the pure outcome classifier only
  const adminImports = [...codeOnly(fs.readFileSync(nodePath.join(srcDir, "timed-admin.js"), "utf8")).matchAll(/^\s*import\b[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]).sort();
  assert.deepEqual(adminImports, ["./profiles.js", "./runner-settings.js", "./timed-classic.js", "./timed-mirror.js", "./timed-reconcile.js"]);
  assert.doesNotMatch(codeOnly(fs.readFileSync(nodePath.join(srcDir, "timed-admin.js"), "utf8")), /\bimport\(/, "no dynamic import");
  // negative controls: the same check SEES an extra route to the model or to the classic translation
  const dir = fs.mkdtempSync(nodePath.join(WORKER_DIR, "test", ".ctl-"));
  try {
    const rel = (p) => nodePath.relative(WORKER_DIR, p).split(nodePath.sep).join("/");
    fs.writeFileSync(nodePath.join(dir, "a.js"), 'export * from "../../src/worker-entry.js";\nexport { default } from "../../src/worker-entry.js";\nconst m = await import("../../src/timed-access.js");\nexport { m };\n');
    fs.writeFileSync(nodePath.join(dir, "b.js"), 'export * from "../../src/worker-entry.js";\nexport { translateExpiry } from "../../src/timed-classic.js";\n');
    const a = wiringProblems(await bundleInputs(rel(nodePath.join(dir, "a.js"))), "src/worker-entry.js");
    const b = wiringProblems(await bundleInputs(rel(nodePath.join(dir, "b.js"))), "src/worker-entry.js");
    assert.ok(a.some((x) => /timed-access\.js imported by/.test(x)), "control a: " + JSON.stringify(a));
    assert.ok(b.some((x) => /timed-classic\.js imported by/.test(x)), "control b: " + JSON.stringify(b));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("3b-2 wiringProblems (pure): accepts only the one allowed chain", () => {
  const st = (p) => ({ path: p, kind: "import-statement" });
  const ok = {
    "src/worker-entry.js": { imports: [st("src/index.js"), st("src/timed-shadow-entry.js")] },
    "src/index.js": { imports: [st("src/profiles.js")] },
    "src/profiles.js": { imports: [] },
    "src/timed-shadow-entry.js": { imports: [{ path: "cloudflare:workers", kind: "import-statement", external: true }, st("src/timed-shadow-do.js")] },
    "src/timed-shadow-do.js": { imports: [st("src/timed-access.js"), st("src/timed-classic.js")] },
    "src/timed-classic.js": { imports: [st("src/profiles.js")] },
    "src/timed-access.js": { imports: [] },
  };
  assert.deepEqual(wiringProblems(ok), []);
  const clone = () => JSON.parse(JSON.stringify(ok));
  { // 3e-2: timed-admin.js importing the classic translation is accepted; importing the model or the object is not
    const withAdmin = (extra) => { const x = clone(); x["src/index.js"].imports.push(st("src/admin.js")); x["src/admin.js"] = { imports: [st("src/timed-admin.js")] }; x["src/timed-admin.js"] = { imports: [st("src/profiles.js"), st("src/timed-classic.js"), ...extra] }; return x; };
    assert.deepEqual(wiringProblems(withAdmin([])), []);
    assert.ok(wiringProblems(withAdmin([st("src/timed-access.js")])).some((p) => /timed-access\.js imported by/.test(p)));
    assert.ok(wiringProblems(withAdmin([st("src/timed-shadow-do.js")])).some((p) => /timed-shadow-do\.js imported by/.test(p)));
  }
  const m = {
    profilesImportsDo: (x) => x["src/profiles.js"].imports.push(st("src/timed-shadow-do.js")),
    dynamicModel: (x) => x["src/profiles.js"].imports.push({ path: "src/timed-access.js", kind: "dynamic-import" }),
    doImportsMore: (x) => x["src/timed-shadow-do.js"].imports.push(st("src/profiles.js")),
    entryImportsMore: (x) => x["src/timed-shadow-entry.js"].imports.push(st("src/admin.js")),
    classicElsewhere: (x) => x["src/index.js"].imports.push(st("src/timed-classic.js")),
    noClassic: (x) => { delete x["src/timed-classic.js"]; x["src/timed-shadow-do.js"].imports.pop(); },
    dynamicEntry: (x) => { x["src/worker-entry.js"].imports[1].kind = "dynamic-import"; },
    indexImportsEntry: (x) => x["src/index.js"].imports.push(st("src/timed-shadow-entry.js")),
    noDo: (x) => { delete x["src/timed-shadow-do.js"]; x["src/timed-shadow-entry.js"].imports.pop(); },
    indexMissing: (x) => { delete x["src/index.js"]; x["src/worker-entry.js"].imports.shift(); },
    mirrorImports: (x) => { x["src/index.js"].imports.push(st("src/timed-mirror.js")); x["src/timed-mirror.js"] = { imports: [st("src/profiles.js")] }; },
    indexImportsOtherTimed: (x) => { x["src/index.js"].imports.push(st("src/timed-mirror.js"), st("src/timed-other.js")); x["src/timed-mirror.js"] = { imports: [] }; x["src/timed-other.js"] = { imports: [] }; },
  };
  // 3d: index.js importing the import-free timed-mirror.js is the sanctioned shape
  const withMirror = clone(); withMirror["src/index.js"].imports.push(st("src/timed-mirror.js")); withMirror["src/timed-mirror.js"] = { imports: [] };
  assert.deepEqual(wiringProblems(withMirror), []);
  for (const [n, f] of Object.entries(m)) { const x = clone(); f(x); assert.notDeepEqual(wiringProblems(x), [], n); }
});
