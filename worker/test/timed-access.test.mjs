// Timed access step 2 (pure model): worker/src/timed-access.js. Clock injected; no KV/env/fetch. Table-driven.
// Round A adds the gaOA01 PR #437 must-fixes M1-M5 and the review's missed faults (before-image, rename, cap no-op,
// recorded_at, event ids, live cap, refusal leaves state unchanged).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { normalizeProfile } from "../src/profiles.js";
import {
  DEFAULT_LIMITS, TERMINAL_REASONS, CLASSIC_OWNED, resolveLimits, validatePatch, applyPatch, timedDecision, effectiveProfile, admit,
  emptyState, rowFrom, activeGrantOf, applyTimed, fingerprint,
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
const form = (p, rid = "r-edit", extra = {}) => ({ type: "permanent_edit", request_id: rid, id: ID, generation: 1, edit: { kind: "owned", fields: p, form: true }, ...extra });
const partial = (fields, rid = "r-edit", extra = {}) => ({ type: "permanent_edit", request_id: rid, id: ID, generation: 1, edit: { kind: "owned", fields }, ...extra });
// everything except the receipts map (a refusal may add its own receipt, nothing else)
const core = (s) => JSON.stringify({ ...s, receipts: undefined });

// ---------- limits ----------
test("limits: defaults, configurable, and bounded by the code's ceilings", () => {
  assert.deepEqual(DEFAULT_LIMITS, { default_minutes: 60, min_minutes: 1, max_total_minutes: 1440, ceiling_minutes: 10080, max_active: 20, hard_max_active: 50, receipt_days: 7 });
  assert.deepEqual(resolveLimits(), DEFAULT_LIMITS);
  assert.deepEqual(resolveLimits({ max_total_minutes: 480, max_active: 5, default_minutes: 30 }), { ...DEFAULT_LIMITS, max_total_minutes: 480, max_active: 5, default_minutes: 30 });
  for (const [input, key, want] of [
    [{ max_total_minutes: 99999 }, "max_total_minutes", 10080], [{ max_active: 500 }, "max_active", 50], [{ hard_max_active: 999, max_active: 999 }, "max_active", 50],
    [{ ceiling_minutes: 99999, max_total_minutes: 20000 }, "max_total_minutes", 10080], [{ default_minutes: 5000 }, "default_minutes", 1440],
    [{ max_active: -1 }, "max_active", 20], [{ max_active: 2.5 }, "max_active", 20], [{ min_minutes: "5" }, "min_minutes", 1], [{ receipt_days: 99 }, "receipt_days", 30],
  ]) assert.equal(resolveLimits(input)[key], want, JSON.stringify(input));
  assert.deepEqual(TERMINAL_REASONS, ["expired", "owner_ended", "permanent_edit", "reset", "deleted", "revoked", "emergency_stop", "feature_disabled"]);
});

// ---------- validatePatch ----------
test("validatePatch: V1 scope table (raise tier, add explicit repos to a restricted list, raise App risk; refuse the rest)", () => {
  const open = normalizeProfile({ tier: "read-only" });
  const off = normalizeProfile({ tier: "read-only", enabled: false, repos: ["a/b"] });
  const fifty = Array.from({ length: 50 }, (_, i) => "team/r" + i);
  const rows = [
    [{ tier: "read-write" }, BASE, true], [{ tier: "full" }, BASE, true], [{ tier: "read-only" }, BASE, "not_a_raise"], [{ tier: "admin" }, BASE, "bad_tier"],
    [{ add_repos: ["team/api"] }, BASE, true], [{ add_repos: ["team/api", "Team/Web"] }, BASE, true],
    [{ add_repos: fifty }, BASE, true], [{ add_repos: [...fifty, "team/r50"] }, BASE, "bad_repos"],
    [{ add_repos: ["team/*"] }, BASE, "bad_repo"], [{ add_repos: ["team/a?"] }, BASE, "bad_repo"], [{ add_repos: ["justname"] }, BASE, "bad_repo"],
    [{ add_repos: ["team/a..b"] }, BASE, "bad_repo"], [{ add_repos: ["team/.."] }, BASE, "bad_repo"], [{ add_repos: ["team/" + "x".repeat(101)] }, BASE, "bad_repo"],
    [{ add_repos: ["team/docs"] }, BASE, "already_allowed"], [{ add_repos: ["TEAM/DOCS"] }, BASE, "already_allowed"],
    [{ add_repos: ["x/y", "X/Y"] }, BASE, "duplicate_repo"], [{ add_repos: [] }, BASE, "bad_repos"], [{ add_repos: "team/api" }, BASE, "bad_repos"],
    [{ add_repos: ["team/api"] }, open, "not_restricted"],
    [{ full_app_max_risk: 4 }, BASE, true], [{ full_app_max_risk: 2 }, BASE, "not_a_raise"], [{ full_app_max_risk: 6 }, BASE, "bad_risk"], [{ full_app_max_risk: 3 }, open, "app_off"],
    [{ tier: "full", add_repos: ["team/api"], full_app_max_risk: 5 }, BASE, true],
    [{ expires_at: "2099-01-01T00:00:00Z" }, BASE, "connection_end_date"], [{ oauth_idle_days: 0 }, BASE, "oauth_idle"], [{ enabled: true }, off, "enable_row"],
    [{ token_access: ["main"] }, BASE, "credentials"], [{ token_choice: "user" }, BASE, "credentials"], [{ extra_tokens: "all" }, BASE, "credentials"],
    [{ deny_tools: [] }, BASE, "not_allowed"], [{ workflow_writes: "on" }, BASE, "not_allowed"], [{ tier: "full", label: "x" }, BASE, "not_allowed"],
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
    ["interval beyond hard ceiling", { now: T0 + MIN }, { end_at: new Date(T0 + 10081 * MIN).toISOString() }, base],
    ["end before start", { now: T0 + MIN }, { start_at: new Date(T0 + 2 * MIN).toISOString(), end_at: new Date(T0 + MIN).toISOString() }, base],
    ["generation as string", {}, { generation: "1" }, base], ["epoch missing", {}, { stop_epoch: undefined }, base], ["rev as float", {}, { base_policy_rev: 1.5 }, base],
    ["grant_rev 0", {}, { grant_rev: 0 }, base], ["patch tampered: credentials", {}, { patch: { token_access: ["main"] } }, base],
    ["patch tampered: lower tier", {}, { patch: { tier: "read-only" } }, base], ["patch tampered: wildcard repo", {}, { patch: { add_repos: ["*/*"] } }, base],
    ["patch tampered: null", {}, { patch: null }, base], ["grant is an array", {}, null, base],
  ];
  for (const [name, c, gpatch, want] of cases) {
    const gg = gpatch === null ? [g] : { ...g, ...gpatch };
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
test("start: server-derived times; before-image = the real stored bit + raw row (inherited vs stored, opaque fields); no edit to the row", () => {
  const raw = { tier: "read-only", label: "Ana", repos: ["team/docs"], future_ext: { k: 1 } };
  const s0 = emptyState({ feature_enabled: true });
  s0.rows[ID] = rowFrom(raw); // explicitly stored, sparse, opaque field
  s0.rows[ID2] = rowFrom(null); // inherited default
  s0.rows[ID2].profile = normalizeProfile({ repos: [] }); // same as default
  const { state, receipts, events } = run(s0, [[start(), T0], [start({ id: ID2, request_id: "r2", patch: { tier: "full" } }), T0]]);
  const g1 = state.grants[receipts[0].grant_id], g2 = state.grants[receipts[1].grant_id];
  assert.deepEqual(Object.keys(g1).sort(), ["actor_ref", "base_policy_rev", "before", "connection_id", "end_at", "generation", "grant_id", "grant_rev", "patch", "request_id", "start_at", "state", "stop_epoch"].sort());
  assert.equal(g1.start_at, "2026-12-16T09:00:00.000Z");
  assert.equal(g1.end_at, "2026-12-16T13:00:00.000Z");
  assert.deepEqual(g1.before, { stored: true, raw_base: raw, normalized_base: normalizeProfile(raw) });
  assert.deepEqual(g2.before, { stored: false, raw_base: null, normalized_base: normalizeProfile({}) });
  assert.notEqual(g1.before.raw_base, s0.rows[ID].raw_base, "before is a copy");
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
    ["duration over max (A1: rejected, not clamped)", world(), start({ duration_minutes: 1441 }), "bad_duration"],
    ["duration over owner max", world(), start({ duration_minutes: 61 }), "bad_duration", { max_total_minutes: 60 }],
    ["expired row (== now)", expiredRow, start(), "row_expired"], ["disabled row", offRow, start(), "row_disabled"],
    ["credential patch", world(), start({ patch: { token_access: ["main"] } }), "credentials"], ["unknown connection", world(), start({ id: "cccccccccccccccc" }), "unknown_connection"],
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
  assert.equal(run(world(), [[start({ duration_minutes: 1440 }), T0]]).receipts[0].ok, true, "max 24 h");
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
  ({ receipts } = run(state, [[extOf(r0, { request_id: "r-big", grant_rev: 2, add_minutes: 1440 }), T0 + 31 * MIN]]));
  assert.equal(receipts[0].end_at, new Date(T0 + 1440 * MIN).toISOString());
  assert.equal(receipts[0].capped, true);
  ({ receipts } = run(s1, [[extOf(r0, { add_minutes: 100 }), T0]], { max_total_minutes: 120 }));
  assert.equal(receipts[0].end_at, new Date(T0 + 120 * MIN).toISOString());
  const exp = new Date(T0 + 90 * MIN).toISOString();
  const w = run(world({ [ID]: normalizeProfile({ ...BASE, expires_at: exp }) }), [[start({ duration_minutes: 60 }), T0], [extOf(r0), T0 + MIN]]);
  assert.equal(w.receipts[1].end_at, exp);
});

test("extend at the cap (A2): ok, changed:false, capped:true, both deadlines, same revision, replay = same receipt, no events", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  const toCap = run(s1, [[extOf(r0, { add_minutes: 1440 }), T0]]);
  const capEnd = new Date(T0 + 1440 * MIN).toISOString();
  const { state, receipts, events } = run(toCap.state, [[extOf(r0, { request_id: "r-2", grant_rev: 2 }), T0 + 1], [extOf(r0, { request_id: "r-2", grant_rev: 2 }), T0 + 2]]);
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
  const skew = structuredClone(s1); skew.grants[r0.grant_id].base_policy_rev = 7;
  assert.equal(applyTimed(skew, extOf(r0), { now: T0 + MIN }).receipt.code, "stale_policy");
  const skew2 = structuredClone(s1); skew2.grants[r0.grant_id].stop_epoch = 7;
  assert.equal(applyTimed(skew2, extOf(r0), { now: T0 + MIN }).receipt.code, "stale_stop");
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
  assert.equal(receipts[1].code, "not_active");
  const g = state.grants[r0.grant_id];
  assert.equal(g.ended_at, new Date(T0 + 60 * MIN).toISOString());
  assert.equal(g.recorded_at, new Date(late).toISOString());
  assert.deepEqual(events.map((e) => [e.event_id, e.ended_at, e.recorded_at, e.actor]), [[`grant-ended:${r0.grant_id}`, g.ended_at, g.recorded_at, "system/cron"]]);
});

// ---------- permanent edits (M4) ----------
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
  let { state, receipts, events } = run(s, [[{ type: "permanent_edit", request_id: "n1", id: ID, generation: 1, edit: noop }, T0], [{ type: "permanent_edit", request_id: "n2", id: ID2, generation: 1, edit: noop }, T0]]);
  assert.equal(receipts[0].noop, true);
  assert.deepEqual(state.rows[ID], s.rows[ID], "inherited row stays inherited: stored:false, raw null, same revisions");
  assert.deepEqual(state.rows[ID2], s.rows[ID2], "stored row unchanged too");
  assert.deepEqual(events, []);
  // a deliberate legacy explicit save may create an override - modelled separately
  ({ state, receipts } = run(s, [[{ type: "permanent_edit", request_id: "n3", id: ID, generation: 1, edit: { ...noop, create_override: true } }, T0]]));
  assert.equal(state.rows[ID].stored, true);
  assert.equal(receipts[0].permission, false);
  // inherited policy resolves against the CURRENT default tier, not the row's previous tier
  const s2 = emptyState({ feature_enabled: true, default_tier: "read-write" }); s2.rows[ID] = rowFrom({ tier: "full", label: "x" });
  ({ state } = run(s2, [[{ type: "permanent_edit", request_id: "n4", id: ID, generation: 1, edit: { kind: "owned", fields: { label: "y" }, form: true } }, T0]]));
  assert.equal(state.rows[ID].profile.tier, "read-write");
  // full replacement needs trusted provenance
  assert.equal(applyTimed(s, { type: "permanent_edit", request_id: "n5", id: ID, generation: 1, edit: { kind: "replace", raw: { tier: "full" } } }, { now: T0 }).receipt.code, "untrusted_replace");
  const rep = applyTimed(s, { type: "permanent_edit", request_id: "n6", id: ID, generation: 1, edit: { kind: "replace", raw: { tier: "full", opaque: 1 }, provenance: "server_merge" } }, { now: T0 });
  assert.deepEqual(rep.state.rows[ID].raw_base, { tier: "full", opaque: 1 });
  assert.equal(rep.events[0].full_replace, true);
  // a raw profile instead of a typed edit is refused
  assert.equal(applyTimed(s, { type: "permanent_edit", request_id: "n7", id: ID, generation: 1, profile: { tier: "full" } }, { now: T0 }).receipt.code, "bad_edit");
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
    ["stop at the deadline", { type: "stop", request_id: "e" }, 0, "expired", (s) => s.stop_active === true && s.stop_epoch === 1],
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
});

// ---------- stop / resume / feature (M2) ----------
test("stop (M2): ends ALL active grants with unique ids; blocks Start AND admission until an explicit Resume; Resume never reissues", () => {
  const { state: s1, receipts } = run(world(), [[start(), T0], [start({ id: ID2, request_id: "r2", patch: { tier: "full" } }), T0]]);
  const { state, receipts: [rs], events } = run(s1, [[{ type: "stop", request_id: "r-stop" }, T0 + MIN]]);
  assert.equal(rs.stop_epoch, 1);
  assert.equal(rs.stop_active, true);
  assert.deepEqual(events.map((e) => e.event_id).sort(), [receipts[0].grant_id, receipts[1].grant_id].map((g) => "grant-ended:" + g).sort());
  assert.deepEqual(events.map((e) => e.reason), ["emergency_stop", "emergency_stop"]);
  // a Start with the NEW epoch is refused while stopped (the old test expected success here)
  assert.equal(applyTimed(state, start({ request_id: "r-new", stop_epoch: 1 }), { now: T0 + 3 * MIN }).receipt.code, "stopped");
  // a forged active grant at the current epoch still cannot elevate while stopped
  const forged = structuredClone(state); Object.assign(forged.grants[receipts[0].grant_id], { state: "active", stop_epoch: 1 });
  assert.equal(admit(forged, ID, T0 + 2 * MIN).elevated, false);
  assert.equal(applyTimed(state, { type: "stop", request_id: "r-stop-2" }, { now: T0 + 4 * MIN }).receipt.code, "already_stopped");
  // explicit Resume: epoch moves on again; nothing is reissued; a Start prepared during the stop is stale
  const res = run(state, [[{ type: "resume", request_id: "r-res" }, T0 + 5 * MIN]]);
  assert.equal(res.receipts[0].stop_epoch, 2);
  assert.equal(res.state.stop_active, false);
  assert.deepEqual(res.events, []);
  for (const id of [ID, ID2]) assert.equal(admit(res.state, id, T0 + 6 * MIN).elevated, false, "no grant comes back");
  assert.equal(applyTimed(res.state, start({ request_id: "r-frozen", stop_epoch: 1 }), { now: T0 + 6 * MIN }).receipt.code, "stale_stop");
  assert.equal(applyTimed(res.state, start({ request_id: "r-fresh", stop_epoch: 2 }), { now: T0 + 6 * MIN }).receipt.ok, true);
  assert.equal(applyTimed(res.state, { type: "resume", request_id: "r-res-2" }, { now: T0 + 7 * MIN }).receipt.code, "not_stopped");
  // a state that does not say whether a stop is active is treated as stopped
  const unknown = structuredClone(s1); delete unknown.stop_active;
  assert.equal(admit(unknown, ID, T0 + MIN).elevated, false);
  assert.equal(applyTimed(unknown, start({ request_id: "u", id: ID2 }), { now: T0 + MIN }).receipt.code, "stopped");
});

test("feature off (M2): ends all, blocks Start and admission, delayed Starts stay refused after re-enable; default state is OFF", () => {
  assert.equal(emptyState().feature_enabled, false, "unknown/new = off");
  const { state: s1, receipts: [r0] } = started();
  const off = run(s1, [[{ type: "disable_feature", request_id: "off" }, T0 + MIN]]);
  assert.deepEqual(off.events.map((e) => [e.event_id, e.reason]), [[`grant-ended:${r0.grant_id}`, "feature_disabled"]]);
  assert.equal(off.state.feature_enabled, false);
  assert.equal(off.state.stop_epoch, 1);
  assert.equal(applyTimed(off.state, start({ request_id: "d", stop_epoch: 1 }), { now: T0 + 2 * MIN }).receipt.code, "feature_disabled");
  const forged = structuredClone(off.state); Object.assign(forged.grants[r0.grant_id], { state: "active", stop_epoch: 1 });
  assert.equal(admit(forged, ID, T0 + 2 * MIN).elevated, false);
  const on = run(off.state, [[{ type: "enable_feature", request_id: "on" }, T0 + 3 * MIN]]);
  assert.equal(on.state.stop_epoch, 2);
  assert.deepEqual(on.events, []);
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
  const oauth = run(s1, [[{ type: "reset", request_id: "x", id: ID, generation: 1, keep_label: "OAuth: Claude" }, T0]]).state.rows[ID];
  assert.deepEqual(oauth, { generation: 2, policy_rev: 2, row_rev: 2, stored: true, raw_base: { tier: "read-only", label: "OAuth: Claude" }, profile: normalizeProfile({ tier: "read-only", label: "OAuth: Claude" }) });
  assert.equal(applyTimed(s1, { type: "reset", request_id: "x", id: ID, generation: 1, profile: { tier: "full" } }, { now: T0 }).receipt.code, "bad_reset");
  assert.equal(applyTimed(s1, { type: "reset", request_id: "x", id: ID, generation: 1, keep_label: "Not OAuth" }, { now: T0 }).receipt.code, "bad_reset");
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
  const keep = run(started(T0, { duration_minutes: 1440 }).state, [[{ type: "resume", request_id: "noop" }, T0 + 86400000 + 1]], { receipt_days: 1 });
  assert.equal(keep.state.receipts["r-start"].tombstone, undefined, "active grant keeps its start receipt");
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
  assert.deepEqual([...src.matchAll(/^import .* from "(.*)";$/gm)].map((m) => m[1]), ["./profiles.js"]);
});

test("not wired: no existing worker file imports timed-access.js (no live behaviour change)", () => {
  const dir = new URL("../src/", import.meta.url);
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".js") && f !== "timed-access.js") assert.doesNotMatch(fs.readFileSync(new URL(f, dir), "utf8"), /timed-access/, f);
});
