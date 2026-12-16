// Timed access step 2 (pure model): worker/src/timed-access.js. Clock injected; no KV/env/fetch. Table-driven.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { normalizeProfile } from "../src/profiles.js";
import {
  DEFAULT_LIMITS, TERMINAL_REASONS, resolveLimits, validatePatch, applyPatch, timedDecision, effectiveProfile,
  emptyState, rowFrom, activeGrantOf, applyTimed,
} from "../src/timed-access.js";

const T0 = Date.parse("2026-12-16T09:00:00.000Z");
const MIN = 60000;
const ID = "aaaaaaaaaaaaaaaa", ID2 = "bbbbbbbbbbbbbbbb";
const BASE = normalizeProfile({ tier: "read-only", label: "Ana", repos: ["team/docs"], full_app: { max_risk: 2, allow: ["perm:issues"], deny: ["delete-*"] } });
const deepFreeze = (o) => { if (o && typeof o === "object") { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };
function world(rows = { [ID]: BASE, [ID2]: normalizeProfile({ tier: "read-only", label: "Bo" }) }) {
  const s = emptyState();
  for (const [id, p] of Object.entries(rows)) s.rows[id] = rowFrom(p);
  return s;
}
// run a list of [action, now] and return the final {state, receipts, events}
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
const started = (now = T0, extra = {}) => run(world(), [[start(extra), now]]);
const ctxOf = (state, id = ID, now) => ({ now, stop_epoch: state.stop_epoch, generation: state.rows[id].generation, policy_rev: state.rows[id].policy_rev, connection_id: id });
const eff = (state, now, id = ID) => timedDecision(state.rows[id].profile, activeGrantOf(state, id), ctxOf(state, id, now));

// ---------- limits ----------
test("limits: defaults, configurable, and bounded by the code's ceilings", () => {
  assert.deepEqual(DEFAULT_LIMITS, { default_minutes: 60, min_minutes: 1, max_total_minutes: 1440, ceiling_minutes: 10080, max_active: 20, hard_max_active: 50 });
  assert.deepEqual(resolveLimits(), DEFAULT_LIMITS);
  assert.deepEqual(resolveLimits({ max_total_minutes: 480, max_active: 5, default_minutes: 30 }), { ...DEFAULT_LIMITS, max_total_minutes: 480, max_active: 5, default_minutes: 30 });
  for (const [input, key, want] of [
    [{ max_total_minutes: 99999 }, "max_total_minutes", 10080], [{ max_active: 500 }, "max_active", 50], [{ hard_max_active: 999, max_active: 999 }, "max_active", 50],
    [{ ceiling_minutes: 99999, max_total_minutes: 20000 }, "max_total_minutes", 10080], [{ default_minutes: 5000 }, "default_minutes", 1440],
    [{ max_active: -1 }, "max_active", 20], [{ max_active: 2.5 }, "max_active", 20], [{ min_minutes: "5" }, "min_minutes", 1],
  ]) assert.equal(resolveLimits(input)[key], want, JSON.stringify(input));
  assert.deepEqual(TERMINAL_REASONS, ["expired", "owner_ended", "permanent_edit", "reset", "deleted", "revoked", "emergency_stop", "feature_disabled"]);
});

// ---------- validatePatch ----------
test("validatePatch: V1 scope table (raise tier, add explicit repos to a restricted list, raise App risk; refuse the rest)", () => {
  const open = normalizeProfile({ tier: "read-only" });
  const off = normalizeProfile({ tier: "read-only", enabled: false, repos: ["a/b"] });
  const expired = normalizeProfile({ tier: "read-only", repos: ["a/b"], expires_at: "2026-12-16T08:00:00Z" });
  const rows = [
    // [patch, base, ok | code]
    [{ tier: "read-write" }, BASE, true],
    [{ tier: "full" }, BASE, true],
    [{ tier: "read-only" }, BASE, "not_a_raise"],
    [{ tier: "admin" }, BASE, "bad_tier"],
    [{ add_repos: ["team/api"] }, BASE, true],
    [{ add_repos: ["team/api", "Team/Web"] }, BASE, true],
    [{ add_repos: ["team/*"] }, BASE, "bad_repo"],
    [{ add_repos: ["team/a?"] }, BASE, "bad_repo"],
    [{ add_repos: ["justname"] }, BASE, "bad_repo"],
    [{ add_repos: ["team/docs"] }, BASE, "already_allowed"],
    [{ add_repos: ["TEAM/DOCS"] }, BASE, "already_allowed"],
    [{ add_repos: ["x/y", "X/Y"] }, BASE, "duplicate_repo"],
    [{ add_repos: [] }, BASE, "bad_repos"],
    [{ add_repos: "team/api" }, BASE, "bad_repos"],
    [{ add_repos: ["team/api"] }, open, "not_restricted"],
    [{ full_app_max_risk: 4 }, BASE, true],
    [{ full_app_max_risk: 2 }, BASE, "not_a_raise"],
    [{ full_app_max_risk: 6 }, BASE, "bad_risk"],
    [{ full_app_max_risk: 3 }, open, "app_off"],
    [{ tier: "full", add_repos: ["team/api"], full_app_max_risk: 5 }, BASE, true],
    [{ expires_at: "2099-01-01T00:00:00Z" }, BASE, "connection_end_date"],
    [{ oauth_idle_days: 0 }, BASE, "oauth_idle"],
    [{ enabled: true }, off, "enable_row"],
    [{ token_access: ["main"] }, BASE, "credentials"],
    [{ token_choice: "user" }, BASE, "credentials"],
    [{ extra_tokens: "all" }, BASE, "credentials"],
    [{ deny_tools: [] }, BASE, "not_allowed"],
    [{ workflow_writes: "on" }, BASE, "not_allowed"],
    [{ tier: "full", label: "x" }, BASE, "not_allowed"],
    [{}, BASE, "empty_patch"],
    [null, BASE, "bad_patch"],
    [["tier"], BASE, "bad_patch"],
    [{ tier: "full" }, off, "row_disabled"],
    [{ tier: "full" }, null, "bad_base"],
  ];
  for (const [patch, base, want] of rows) {
    const r = validatePatch(patch, base, { now: T0 });
    if (want === true) assert.equal(r.ok, true, JSON.stringify(patch) + " " + JSON.stringify(r));
    else { assert.equal(r.ok, false, JSON.stringify(patch)); assert.equal(r.code, want, JSON.stringify(patch) + " -> " + r.code); }
  }
  assert.equal(validatePatch({ tier: "full" }, expired, { now: T0 }).code, "row_expired");
  assert.equal(validatePatch({ tier: "full" }, normalizeProfile({ expires_at: "2026-12-16T09:00:00.000Z" }), { now: T0 }).code, "row_expired", "expires_at == now is expired");
  assert.equal(validatePatch({ tier: "full" }, normalizeProfile({ expires_at: "garbage" }), { now: T0 }).code, "row_expired");
});

test("applyPatch: elevated view keeps every other field; App risk keeps allow/deny; repos appended", () => {
  const e = applyPatch(BASE, { tier: "full", add_repos: ["team/api"], full_app_max_risk: 4 });
  assert.deepEqual(e, { ...BASE, tier: "full", repos: ["team/docs", "team/api"], full_app: { max_risk: 4, allow: ["perm:issues"], deny: ["delete-*"] } });
  assert.deepEqual(applyPatch(BASE, { tier: "read-write" }), { ...BASE, tier: "read-write" });
});

// ---------- effectiveProfile ----------
test("effectiveProfile: elevated ONLY when every condition holds; boundaries; any invalid metadata -> base", () => {
  const { state } = started();
  const g = activeGrantOf(state, ID);
  const base = state.rows[ID].profile;
  const ctx = (o = {}) => ({ ...ctxOf(state, ID, T0 + MIN), ...o });
  const elevated = { ...base, tier: "read-write" };
  assert.deepEqual(effectiveProfile(base, g, ctx()), elevated);
  const end = Date.parse(g.end_at);
  const cases = [
    ["start_at == now", { now: T0 }, {}, elevated],
    ["1 ms before start", { now: T0 - 1 }, {}, base],
    ["1 ms before end", { now: end - 1 }, {}, elevated],
    ["now == end_at", { now: end }, {}, base],
    ["after end", { now: end + 1 }, {}, base],
    ["other generation", { generation: 2 }, {}, base],
    ["other stop epoch", { stop_epoch: 1 }, {}, base],
    ["other policy rev", { policy_rev: 2 }, {}, base],
    ["other connection", { connection_id: ID2 }, {}, base],
    ["clock NaN", { now: NaN }, {}, base],
    ["clock missing", { now: undefined }, {}, base],
    ["grant ended", {}, { state: "ended" }, base],
    ["grant state junk", {}, { state: "ACTIVE" }, base],
    ["start_at garbage", {}, { start_at: "garbage" }, base],
    ["end_at garbage", {}, { end_at: "garbage" }, base],
    ["end_at missing", {}, { end_at: undefined }, base],
    ["generation as string", {}, { generation: "1" }, base],
    ["epoch missing", {}, { stop_epoch: undefined }, base],
    ["rev as float", {}, { base_policy_rev: 1.5 }, base],
    ["grant_rev 0", {}, { grant_rev: 0 }, base],
    ["patch tampered: credentials", {}, { patch: { token_access: ["main"] } }, base],
    ["patch tampered: lower tier", {}, { patch: { tier: "read-only" } }, base],
    ["patch tampered: wildcard repo", {}, { patch: { add_repos: ["*/*"] } }, base],
    ["patch tampered: null", {}, { patch: null }, base],
    ["grant is an array", {}, null, base],
  ];
  for (const [name, c, gpatch, want] of cases) {
    const gg = gpatch === null ? [g] : { ...g, ...gpatch };
    const d = timedDecision(base, gg, ctx(c));
    assert.deepEqual(d.profile, want, name);
    assert.equal(d.elevated, want === elevated, name);
  }
  // base side: disabled, expired (== now), unparseable expiry
  for (const [name, b] of [["disabled", { ...base, enabled: false }], ["expires_at == now", { ...base, expires_at: new Date(T0 + MIN).toISOString() }], ["expires garbage", { ...base, expires_at: "x" }]]) {
    assert.deepEqual(effectiveProfile(b, g, ctx()), b, name);
  }
  assert.deepEqual(effectiveProfile(base, null, ctx()), base);
  assert.equal(effectiveProfile(base, null, ctx()), base, "the same base object when not elevated");
});

test("effectiveProfile: effective end = the EARLIER of grant end and the connection's expires_at", () => {
  const exp = new Date(T0 + 30 * MIN).toISOString();
  const s = world({ [ID]: normalizeProfile({ ...BASE, expires_at: exp }) });
  const { state, receipts } = run(s, [[start(), T0]]);
  assert.equal(receipts[0].end_at, new Date(T0 + 240 * MIN).toISOString());
  assert.equal(receipts[0].effective_end_at, exp);
  assert.equal(eff(state, T0 + 30 * MIN - 1).elevated, true);
  assert.equal(eff(state, T0 + 30 * MIN - 1).effective_end_at, exp);
  assert.equal(eff(state, T0 + 30 * MIN).elevated, false, "connection end wins");
});

// ---------- reducer: start ----------
test("start: records server-derived times + immutable before; no edit to the permanent row; receipt and event", () => {
  const s0 = world();
  const { state, receipts, events } = run(s0, [[start({ actor_ref: "admin" }), T0]]);
  const r = receipts[0];
  assert.equal(r.ok, true, JSON.stringify(r));
  const g = state.grants[r.grant_id];
  assert.deepEqual(Object.keys(g).sort(), ["actor_ref", "base_policy_rev", "before", "connection_id", "end_at", "generation", "grant_id", "grant_rev", "patch", "request_id", "start_at", "state", "stop_epoch"].sort());
  assert.equal(g.start_at, "2026-12-16T09:00:00.000Z");
  assert.equal(g.end_at, "2026-12-16T13:00:00.000Z");
  assert.deepEqual(g.before, { stored: true, raw_base: BASE, normalized_base: BASE });
  assert.deepEqual(state.rows[ID], s0.rows[ID], "permanent row untouched");
  assert.deepEqual(events.map((e) => e.type), ["grant-started"]);
  // Ana's example: at 13:00 UTC the write tier is gone, the permanent read-only stays
  assert.equal(eff(state, Date.parse("2026-12-16T12:59:59.999Z")).profile.tier, "read-write");
  assert.equal(eff(state, Date.parse("2026-12-16T13:00:00.000Z")).profile.tier, "read-only");
  // default duration
  assert.equal(run(world(), [[start({ duration_minutes: undefined }), T0]]).receipts[0].end_at, new Date(T0 + 60 * MIN).toISOString());
});

test("start refusals table", () => {
  const expiredRow = world({ [ID]: normalizeProfile({ ...BASE, expires_at: new Date(T0).toISOString() }) });
  const offRow = world({ [ID]: normalizeProfile({ ...BASE, enabled: false }) });
  for (const [name, s, action, code, limits] of [
    ["stale generation", world(), start({ generation: 2 }), "stale_generation"],
    ["missing generation", world(), start({ generation: undefined }), "stale_generation"],
    ["stale base rev", world(), start({ base_rev: 0 }), "stale_policy"],
    ["stale stop epoch", world(), start({ stop_epoch: 1 }), "stale_stop"],
    ["duration 0", world(), start({ duration_minutes: 0 }), "bad_duration"],
    ["duration float", world(), start({ duration_minutes: 1.5 }), "bad_duration"],
    ["duration over max", world(), start({ duration_minutes: 1441 }), "bad_duration"],
    ["duration over owner max", world(), start({ duration_minutes: 61 }), "bad_duration", { max_total_minutes: 60 }],
    ["expired row (== now)", expiredRow, start(), "row_expired"],
    ["disabled row", offRow, start(), "row_disabled"],
    ["credential patch", world(), start({ patch: { token_access: ["main"] } }), "credentials"],
    ["unknown connection", world(), start({ id: "cccccccccccccccc" }), "unknown_connection"],
    ["no request_id", world(), start({ request_id: undefined }), "request_id_required"],
  ]) {
    const r = applyTimed(s, action, { now: T0, limits }).receipt;
    assert.equal(r.ok, false, name);
    assert.equal(r.code, code, name + " -> " + r.code);
  }
  assert.equal(run(world(), [[start({ duration_minutes: 1 }), T0]]).receipts[0].ok, true, "min 1 minute");
  assert.equal(run(world(), [[start({ duration_minutes: 1440 }), T0]]).receipts[0].ok, true, "max 24 h");
});

test("start: one active grant per generation; identical retry = same receipt (no fresh clock); reused request_id refused", () => {
  const { state, receipts, events } = run(world(), [
    [start(), T0],
    [start(), T0 + 5 * MIN], // identical retry, later
    [start({ request_id: "r-other" }), T0 + 6 * MIN], // a different concurrent start
    [start({ duration_minutes: 60 }), T0 + 7 * MIN], // same request_id, different body
  ]);
  assert.deepEqual(receipts[1], receipts[0], "same receipt, same end_at, same `at`");
  assert.equal(receipts[2].code, "active_grant");
  assert.equal(receipts[2].grant_id, receipts[0].grant_id);
  assert.equal(receipts[3].code, "request_id_reused");
  assert.equal(Object.keys(state.grants).length, 1);
  assert.equal(events.length, 1, "a retry emits no event");
});

test("start: max_active counts live grants across connections (configurable, hard ceiling 50)", () => {
  const rows = {};
  for (let i = 0; i < 4; i++) rows[String(i).repeat(16)] = BASE;
  let s = world(rows);
  const ids = Object.keys(rows);
  const steps = ids.map((id, i) => [start({ id, request_id: "r" + i }), T0]);
  const { receipts } = run(s, steps, { max_active: 3 });
  assert.deepEqual(receipts.map((r) => r.ok), [true, true, true, false]);
  assert.equal(receipts[3].code, "too_many_grants");
  // an expired-but-unsettled grant does not hold a slot
  const r2 = run(s, [...steps.slice(0, 3).map(([a]) => [{ ...a, duration_minutes: 1 }, T0]), [steps[3][0], T0 + MIN]], { max_active: 3 });
  assert.equal(r2.receipts[3].ok, true);
});

// ---------- extend ----------
test("extend: adds to the CURRENT deadline; capped by max_total from start and by expires_at; never changes before", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  const ext = (o = {}) => ({ type: "extend", request_id: "r-ext", id: ID, grant_id: r0.grant_id, grant_rev: 1, stop_epoch: 0, base_rev: 1, add_minutes: 60, ...o });
  // requested at 09:30 by a client: the add is from the deadline (10:00), not from 09:30
  let { state, receipts, events } = run(s1, [[ext(), T0 + 30 * MIN]]);
  assert.equal(receipts[0].old_end_at, "2026-12-16T10:00:00.000Z");
  assert.equal(receipts[0].end_at, "2026-12-16T11:00:00.000Z");
  assert.equal(receipts[0].grant_rev, 2);
  assert.deepEqual(events.map((e) => [e.type, e.old_end_at, e.new_end_at]), [["grant-extended", "2026-12-16T10:00:00.000Z", "2026-12-16T11:00:00.000Z"]]);
  assert.deepEqual(state.grants[r0.grant_id].before, s1.grants[r0.grant_id].before);
  // cap: max_total 24 h from start
  ({ receipts } = run(state, [[ext({ request_id: "r-big", grant_rev: 2, add_minutes: 1440 }), T0 + 31 * MIN]]));
  assert.equal(receipts[0].end_at, new Date(T0 + 1440 * MIN).toISOString());
  assert.equal(receipts[0].capped, true);
  // cap: owner limit
  ({ receipts } = run(s1, [[ext({ add_minutes: 100 }), T0]], { max_total_minutes: 120 }));
  assert.equal(receipts[0].end_at, new Date(T0 + 120 * MIN).toISOString());
  assert.equal(receipts[0].capped, true);
  assert.equal(applyTimed(s1, ext({ add_minutes: 121 }), { now: T0, limits: { max_total_minutes: 120 } }).receipt.code, "bad_duration", "one add above the total is refused");
  // cap: connection expires_at
  const exp = new Date(T0 + 90 * MIN).toISOString();
  const w = run(world({ [ID]: normalizeProfile({ ...BASE, expires_at: exp }) }), [[start({ duration_minutes: 60 }), T0], [ext(), T0 + MIN]]);
  assert.equal(w.receipts[1].end_at, exp);
  // already at the cap: ok, unchanged, no event, no rev bump
  const at = run(s1, [[ext({ add_minutes: 1440 }), T0], [ext({ request_id: "r-2", grant_rev: 2 }), T0 + 1]]);
  assert.equal(at.receipts[1].changed, false);
  assert.equal(at.state.grants[r0.grant_id].grant_rev, 2);
  assert.equal(at.events.length, 1);
});

test("extend refusals: stale grant_rev / epoch / policy; at or after expiry = settled, no resurrection", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  const ext = (o = {}) => ({ type: "extend", request_id: "r-ext", id: ID, grant_id: r0.grant_id, grant_rev: 1, stop_epoch: 0, base_rev: 1, add_minutes: 60, ...o });
  for (const [name, a, code] of [["stale grant_rev", ext({ grant_rev: 2 }), "stale_grant"], ["stale epoch", ext({ stop_epoch: 1 }), "stale_stop"], ["stale policy", ext({ base_rev: 2 }), "stale_policy"],
    ["bad add", ext({ add_minutes: 0 }), "bad_duration"], ["other grant", ext({ grant_id: "tg_x" }), "unknown_grant"]]) {
    assert.equal(applyTimed(s1, a, { now: T0 + MIN }).receipt.code, code, name);
  }
  for (const now of [T0 + 60 * MIN, T0 + 61 * MIN]) { // == end and after
    const { state, receipts, events } = run(s1, [[ext(), now]]);
    assert.equal(receipts[0].code, "not_active", String(now));
    assert.equal(receipts[0].reason, "expired");
    assert.equal(state.grants[r0.grant_id].state, "ended");
    assert.equal(state.grants[r0.grant_id].ended_at, new Date(T0 + 60 * MIN).toISOString(), "effective end, not the request time");
    assert.deepEqual(events.map((e) => e.reason), ["expired"]);
    assert.equal(eff(state, now).elevated, false);
  }
});

// ---------- end / expire ----------
test("end now: one transition + one unique event; duplicate = recorded result; old request cannot end a newer grant", () => {
  const { state: s1, receipts: [r0] } = started();
  const end = (o = {}) => ({ type: "end", request_id: "r-end", id: ID, grant_id: r0.grant_id, grant_rev: 1, ...o });
  const second = start({ request_id: "r-start-2", duration_minutes: 30 });
  const { state, receipts, events } = run(s1, [
    [end(), T0 + MIN], [end(), T0 + 2 * MIN], // duplicate delivery
    [second, T0 + 3 * MIN],
    [end(), T0 + 4 * MIN], // old request replayed after the new grant exists
    [end({ request_id: "r-end-again" }), T0 + 5 * MIN], // new request naming the OLD grant
  ]);
  assert.equal(receipts[0].ok, true);
  assert.equal(receipts[0].reason, "owner_ended");
  assert.deepEqual(receipts[1], receipts[0]);
  assert.equal(receipts[2].ok, true, "a new grant can start after End now");
  assert.deepEqual(receipts[3], receipts[0], "replayed old request returns the old receipt");
  assert.equal(receipts[4].code, "not_active");
  const g2 = state.grants[receipts[2].grant_id];
  assert.equal(g2.state, "active", "the newer grant is untouched");
  assert.equal(events.filter((e) => e.type === "grant-ended").length, 1);
  assert.equal(new Set(events.map((e) => e.event_id)).size, events.length, "event ids unique");
  // End now does NOT copy `before` back: the current permanent base shows
  assert.deepEqual(eff(run(s1, [[end(), T0 + MIN]]).state, T0 + MIN).profile, s1.rows[ID].profile);
  assert.equal(applyTimed(s1, end({ grant_rev: 2 }), { now: T0 }).receipt.code, "stale_grant");
});

test("expire (reconciliation): only when due; == deadline is due; settles once; unknown/ended are refusals", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  const ex = { type: "expire", grant_id: r0.grant_id };
  assert.equal(applyTimed(s1, ex, { now: T0 + 60 * MIN - 1 }).receipt.code, "not_due");
  const { state, receipts, events } = run(s1, [[ex, T0 + 60 * MIN], [ex, T0 + 61 * MIN]]);
  assert.equal(receipts[0].ok, true);
  assert.equal(receipts[0].reason, "expired");
  assert.equal(receipts[1].code, "not_active");
  assert.equal(events.length, 1);
  assert.equal(state.grants[r0.grant_id].recorded_at, new Date(T0 + 60 * MIN).toISOString());
  assert.equal(applyTimed(s1, { type: "expire", grant_id: "nope" }, { now: T0 }).receipt.code, "unknown_grant");
});

// ---------- permanent edits ----------
test("permanent_edit: label-only keeps the grant; a permission edit ends it (permanent_edit) BEFORE applying; disable cancels", () => {
  const { state: s1, receipts: [r0] } = started();
  const edit = (profile, rid = "r-edit") => ({ type: "permanent_edit", request_id: rid, id: ID, generation: 1, profile });
  // label only
  let { state, receipts, events } = run(s1, [[edit({ ...BASE, label: "Ana (renamed)" }), T0 + MIN]]);
  assert.equal(receipts[0].permission, false);
  assert.equal(receipts[0].kept_grant, r0.grant_id);
  assert.equal(state.grants[r0.grant_id].state, "active");
  assert.equal(state.rows[ID].policy_rev, 1, "cosmetic edit does not move the policy revision");
  assert.equal(state.rows[ID].row_rev, 2);
  assert.equal(eff(state, T0 + 2 * MIN).profile.label, "Ana (renamed)");
  assert.equal(eff(state, T0 + 2 * MIN).elevated, true, "label save keeps the timer");
  // normalized no-op (string list form) keeps it too
  ({ state, receipts } = run(s1, [[edit({ ...BASE, repos: "team/docs" }), T0 + MIN]]));
  assert.equal(receipts[0].permission, false);
  assert.equal(state.grants[r0.grant_id].state, "active");
  // permission edits: repos (Ana's noon example), tier, deny list, disable
  for (const [name, p] of [["repos", { ...BASE, repos: ["team/docs", "team/api"] }], ["tier", { ...BASE, tier: "full" }], ["deny", { ...BASE, deny_tools: ["x"] }], ["disable", { ...BASE, enabled: false }]]) {
    ({ state, receipts, events } = run(s1, [[edit(p), Date.parse("2026-12-16T12:00:00Z")]]));
    assert.equal(receipts[0].permission, true, name);
    assert.equal(receipts[0].ended_grant, r0.grant_id, name);
    assert.deepEqual(events.map((e) => e.type), ["grant-ended", "row-edited"], name + ": ended before the edit");
    assert.equal(state.grants[r0.grant_id].reason, "permanent_edit", name);
    assert.equal(state.rows[ID].policy_rev, 2, name);
    // the deliberate edit wins; expiry later never writes the old list back
    const later = eff(state, Date.parse("2026-12-16T14:00:00Z"));
    assert.deepEqual(later.profile, normalizeProfile(p, "read-only"), name);
  }
  assert.equal(applyTimed(s1, { ...edit({ ...BASE, tier: "full" }), generation: 2 }, { now: T0 }).receipt.code, "stale_generation");
});

test("equal timestamps: a due deadline settles BEFORE a later admin action at the same instant", () => {
  const { state: s1, receipts: [r0] } = started(T0, { duration_minutes: 60 });
  const due = T0 + 60 * MIN;
  for (const [name, action, wantReason] of [
    ["permission edit at the deadline", { type: "permanent_edit", request_id: "e", id: ID, generation: 1, profile: { ...BASE, tier: "full" } }, "expired"],
    ["end now at the deadline", { type: "end", request_id: "e", id: ID, grant_id: r0.grant_id, grant_rev: 1 }, "expired"],
    ["stop at the deadline", { type: "stop", request_id: "e" }, "expired"],
    ["reset at the deadline", { type: "reset", request_id: "e", id: ID, generation: 1 }, "expired"],
    ["delete at the deadline", { type: "delete", request_id: "e", id: ID, generation: 1 }, "expired"],
    ["permission edit 1 ms before", { type: "permanent_edit", request_id: "e", id: ID, generation: 1, profile: { ...BASE, tier: "full" } }, "permanent_edit"],
  ]) {
    const offset = name.includes("1 ms before") ? -1 : 0;
    const { state, events } = run(s1, [[action, due + offset]]);
    assert.equal(state.grants[r0.grant_id].reason, wantReason, name);
    assert.equal(events.filter((e) => e.type === "grant-ended").length, 1, name);
  }
});

// ---------- stop / reset / delete / feature off ----------
test("stop: ends ALL active grants, epoch is monotonic; old-epoch grants never elevate; start needs the new epoch", () => {
  const { state: s1, receipts } = run(world(), [[start(), T0], [start({ id: ID2, request_id: "r2", patch: { tier: "full" } }), T0]]);
  const { state, receipts: [rs], events } = run(s1, [[{ type: "stop", request_id: "r-stop" }, T0 + MIN]]);
  assert.equal(rs.stop_epoch, 1);
  assert.deepEqual(rs.ended.sort(), [receipts[0].grant_id, receipts[1].grant_id].sort());
  assert.deepEqual(events.map((e) => e.reason), ["emergency_stop", "emergency_stop"]);
  for (const id of [ID, ID2]) assert.equal(eff(state, T0 + 2 * MIN, id).elevated, false);
  // even a grant forced back to "active" cannot elevate under the new epoch
  const forged = { ...state.grants[receipts[0].grant_id], state: "active" };
  assert.equal(timedDecision(state.rows[ID].profile, forged, ctxOf(state, ID, T0 + 2 * MIN)).elevated, false);
  assert.equal(applyTimed(state, start({ request_id: "r-new" }), { now: T0 + 3 * MIN }).receipt.code, "stale_stop");
  assert.equal(applyTimed(state, start({ request_id: "r-new", stop_epoch: 1 }), { now: T0 + 3 * MIN }).receipt.ok, true);
  // second stop: epoch goes on up, nothing to end
  const again = applyTimed(state, { type: "stop", request_id: "r-stop-2" }, { now: T0 + 4 * MIN });
  assert.equal(again.receipt.stop_epoch, 2);
  assert.deepEqual(again.receipt.ended, []);
  // feature switched off ends everything with its own reason, no epoch change
  const off = applyTimed(s1, { type: "disable_feature", request_id: "r-off" }, { now: T0 + MIN });
  assert.equal(off.state.stop_epoch, 0);
  assert.deepEqual(off.events.map((e) => e.reason), ["feature_disabled", "feature_disabled"]);
});

test("reset / delete / revoke: end with their reason, advance the generation; an old timer or request cannot attach", () => {
  const { state: s1, receipts: [r0] } = started();
  for (const [type, reason] of [["reset", "reset"], ["delete", "deleted"], ["revoke", "revoked"]]) {
    const { state, receipts, events } = run(s1, [[{ type, request_id: "x", id: ID, generation: 1 }, T0 + MIN]]);
    assert.equal(receipts[0].ok, true, type);
    assert.equal(receipts[0].ended_grant, r0.grant_id);
    assert.equal(state.grants[r0.grant_id].reason, reason);
    assert.equal(events.filter((e) => e.type === "grant-ended").length, 1);
    assert.equal(state.rows[ID].generation, 2, type);
    // a forged copy of the old grant never elevates the replacement
    if (type === "reset") {
      assert.equal(state.rows[ID].stored, false);
      assert.deepEqual(state.rows[ID].profile, normalizeProfile({}));
      assert.equal(timedDecision(state.rows[ID].profile, { ...state.grants[r0.grant_id], state: "active" }, ctxOf(state, ID, T0 + 2 * MIN)).elevated, false);
      assert.equal(applyTimed(state, start({ request_id: "y" }), { now: T0 + 2 * MIN }).receipt.code, "stale_generation");
      assert.equal(applyTimed(state, { type: "end", request_id: "z", id: ID, grant_id: r0.grant_id, grant_rev: 1 }, { now: T0 }).receipt.code, "not_active");
    } else {
      assert.deepEqual(state.rows[ID], { generation: 2, deleted: true }, "tombstone");
      assert.equal(applyTimed(state, start({ request_id: "y", generation: 2 }), { now: T0 + 2 * MIN }).receipt.code, "unknown_connection");
    }
  }
  // reset of a live OAuth row keeps its labelled default (resetRow result passed in)
  const oauth = run(s1, [[{ type: "reset", request_id: "x", id: ID, generation: 1, profile: { tier: "read-only", label: "OAuth: Claude" } }, T0]]).state.rows[ID];
  assert.equal(oauth.stored, true);
  assert.equal(oauth.profile.label, "OAuth: Claude");
});

// ---------- purity ----------
test("purity: never mutates input (frozen state + action); same input -> same output; no clock/env/network in the module", () => {
  const s = deepFreeze(started().state);
  const actions = [
    start({ request_id: "n1" }), { type: "extend", request_id: "n2", id: ID, grant_id: Object.keys(s.grants)[0], grant_rev: 1, add_minutes: 5 },
    { type: "end", request_id: "n3", id: ID, grant_id: Object.keys(s.grants)[0], grant_rev: 1 }, { type: "stop", request_id: "n4" },
    { type: "permanent_edit", request_id: "n5", id: ID, generation: 1, profile: { ...BASE, tier: "full" } }, { type: "reset", request_id: "n6", id: ID, generation: 1 },
    { type: "delete", request_id: "n7", id: ID, generation: 1 }, { type: "expire", grant_id: Object.keys(s.grants)[0] }, { type: "bogus", request_id: "n8" },
  ];
  for (const a of actions) {
    const fa = deepFreeze(structuredClone(a));
    const one = applyTimed(s, fa, { now: T0 + MIN }), two = applyTimed(s, fa, { now: T0 + MIN });
    assert.deepEqual(one, two, a.type);
    one.state.rows[ID] = "scribble"; // returned state shares nothing with the input
    assert.notEqual(s.rows[ID], "scribble");
  }
  assert.equal(applyTimed(s, { type: "bogus", request_id: "n9" }, { now: T0 }).receipt.code, "unknown_action");
  assert.equal(applyTimed(s, start({ request_id: "n10" }), { now: NaN }).receipt.code, "bad_clock");
  assert.equal(applyTimed(s, start({ request_id: "n11" }), {}).receipt.code, "bad_clock");
  const src = fs.readFileSync(new URL("../src/timed-access.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  for (const bad of [/\bfetch\s*\(/, /Date\.now\s*\(/, /\benv\./, /\bSTATE\b/, /new Date\(\)/, /Math\.random/]) assert.doesNotMatch(src, bad, String(bad));
  assert.deepEqual([...src.matchAll(/^import .* from "(.*)";$/gm)].map((m) => m[1]), ["./profiles.js"]);
});

test("not wired: no existing worker file imports timed-access.js (no live behaviour change)", () => {
  const dir = new URL("../src/", import.meta.url);
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".js") && f !== "timed-access.js") assert.doesNotMatch(fs.readFileSync(new URL(f, dir), "utf8"), /timed-access/, f);
});
