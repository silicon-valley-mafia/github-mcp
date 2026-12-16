// assessChange (admin rebuild Phase 2, 2026-12-16): the test table of the spec, section 7
// (agent-webchat-logs handoff/agents/gaAA01/2026-12-16-assesschange-spec.md). Every row that belongs to a kind of this
// pass is one test named with its row number: connection.save (1-92), the unknown kind (93), connection.reset (94-96),
// connection.preset (26), fullapp.switch (97-100) and timer (105-107). fullapp.policy has no row in the table; its
// tests are named "extra". Rows 101-104 and 108-124 belong to kinds of a later pass.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { assessChange } from "../src/assess-change.js";
import { applyPreset, BUILTIN_PRESETS } from "../src/admin-status.js";

const tiers = ["read-only", "read-write", "full"];
const B = { tier: "read-write", enabled: true, repos: ["me/a"], write_branches: ["feat/*"], api_rules: ["GET /repos/**"], allow_tools: ["x"], deny_paths: [".github/**"],
  deny_tools: ["y"], workflow_writes: "off", extra_tokens: "default", calls_per_minute: 10, expires_at: "2026-12-10T00:00:00Z", oauth_idle_days: null };
const R = { tier: "read-write", repos: ["me/a"], write_branches: ["feat/*"], api_rules: ["GET /repos/**"], workflow_writes: "off" };
const NOW = { now: "2026-12-06T00:00:00Z" };
const P = (o) => ({ ...B, ...o });
const save = (a, b, ctx) => assessChange("connection.save", a, b, { tiers, ...(ctx || {}) });
const sig = (r) => r.items.map((i) => `${i.field}:${i.level}`);
const LEVELS = ["none", "info", "warn", "danger"];
// the answer has the exact shape of spec section 1, and its level is the highest item level
function shape(r) {
  assert.deepEqual(Object.keys(r), ["level", "items"]);
  assert.ok(LEVELS.includes(r.level), String(r.level));
  assert.ok(Array.isArray(r.items));
  let top = 0;
  for (const it of r.items) {
    assert.deepEqual(Object.keys(it), ["field", "text", "why", "level"]);
    assert.equal(typeof it.field, "string");
    assert.ok(typeof it.text === "string" && it.text.length > 0);
    assert.ok(typeof it.why === "string" && it.why.length > 0);
    assert.ok(LEVELS.indexOf(it.level) >= 1, String(it.level));
    top = Math.max(top, LEVELS.indexOf(it.level));
  }
  assert.equal(r.level, LEVELS[top]);
}
function is(r, level, sigs, note) {
  shape(r);
  assert.equal(r.level, level, note);
  assert.deepEqual(sig(r), sigs, note);
  return r;
}
const text = (r, i = 0) => r.items[i].text;

// ---------- connection.save: rows 1 - 25 (the legacy tests of wideningChanges / riskyChanges) ----------
test("row 1: nothing changed -> none", () => { is(save(B, B), "none", []); });
test("row 2: a new write branch -> warn (C15)", () => {
  const r = is(save(B, P({ write_branches: ["feat/x"] })), "warn", ["write_branches:warn"]);
  assert.match(text(r), /^Write branches added: feat\/x$/);
});
test("row 3: narrowing only -> none", () => {
  is(save(B, P({ tier: "read-only", deny_paths: [".github/**", "secrets/**"], calls_per_minute: 5, expires_at: "2026-12-08T00:00:00Z", extra_tokens: "none" })), "none", []);
});
test("row 4: tier full -> danger (C01), one item", () => {
  const r = is(save(B, P({ tier: "full" })), "danger", ["tier:danger"]);
  assert.match(text(r), /^FULL level: it can delete branches/);
});
test("row 5: switched on -> warn (C05)", () => {
  const r = is(save(P({ enabled: false }), B), "warn", ["enabled:warn"]);
  assert.equal(text(r), "Connection switched ON (level read-write)");
});
test("row 6: repos emptied on a writing level -> danger (C11)", () => {
  const r = is(save(B, P({ repos: [] })), "danger", ["repos:danger"]);
  assert.match(text(r), /^Can WRITE to EVERY repository/);
});
test("row 7: a repository added -> warn (C13)", () => {
  const r = is(save(B, P({ repos: ["me/a", "me/b"] })), "warn", ["repos:warn"]);
  assert.equal(text(r), "Repositories added: me/b");
});
test("row 8: write branches emptied -> danger (C14)", () => {
  const r = is(save(B, P({ write_branches: [] })), "danger", ["write_branches:danger"]);
  assert.match(text(r), /^Can write to ANY branch, including main/);
});
test("row 9: API rules emptied on a writing level -> danger (C18)", () => {
  const r = is(save(B, P({ api_rules: [] })), "danger", ["api_rules:danger"]);
  assert.match(text(r), /^Raw REST \/ GraphQL calls no longer limited/);
});
test("row 10: a tool added to the allow-list -> warn (C21)", () => {
  const r = is(save(B, P({ allow_tools: ["x", "z"] })), "warn", ["allow_tools:warn"]);
  assert.equal(text(r), "Tools added to the allow-list: z");
});
test("row 11: protected paths emptied -> warn (C17) with the git_push part", () => {
  const r = is(save(B, P({ deny_paths: [] })), "warn", ["deny_paths:warn"]);
  assert.equal(text(r), "Protected paths removed: .github/**; git_push is allowed again");
});
test("row 12: a blocked tool removed -> warn (C22)", () => {
  const r = is(save(B, P({ deny_tools: [] })), "warn", ["deny_tools:warn"]);
  assert.equal(text(r), "Tools no longer blocked: y");
});
test("row 13: workflow writes on -> danger (C26, every repository)", () => {
  const r = is(save(B, P({ workflow_writes: "on" })), "danger", ["workflow_writes:danger"]);
  assert.match(text(r), /^Workflow-file writes ON \(every repository\): /);
});
test("row 14: extra_tokens default -> all at a writing level -> info (C31), changed on purpose", () => {
  const r = is(save(B, P({ extra_tokens: "all" })), "info", ["extra_tokens:info"]);
  assert.match(text(r), /^Extra tokens stay allowed even if the level is lowered/);
});
test("row 15: rate limit removed -> warn (C23)", () => {
  const r = is(save(B, P({ calls_per_minute: null })), "warn", ["calls_per_minute:warn"]);
  assert.equal(text(r), "Rate limit 10 -> no limit calls/min");
});
test("row 16: rate limit raised -> warn (C23)", () => {
  const r = is(save(B, P({ calls_per_minute: 20 })), "warn", ["calls_per_minute:warn"]);
  assert.equal(text(r), "Rate limit 10 -> 20 calls/min");
});
test("row 17: end date removed -> warn (C07)", () => {
  const r = is(save(B, P({ expires_at: null })), "warn", ["expires_at:warn"]);
  assert.equal(text(r), "End date removed: it never expires");
});
test("row 18: end date moved later -> warn (C08)", () => {
  const r = is(save(B, P({ expires_at: "2027-01-01T00:00:00Z" })), "warn", ["expires_at:warn"]);
  assert.equal(text(r), "End date moved later: 2027-01-01T00:00:00Z");
});
test("row 19: idle limit 'off' -> warn (C24)", () => {
  const r = is(save(B, P({ oauth_idle_days: "off" })), "warn", ["oauth_idle_days:warn"]);
  assert.match(text(r), /^Sign-in idle limit off/);
});
test("row 20: idle limit 0 (number) -> warn (C24)", () => { is(save(B, P({ oauth_idle_days: 0 })), "warn", ["oauth_idle_days:warn"]); });
test("row 21: an empty repo list gets an entry (narrowing) -> none", () => { is(save(P({ repos: [] }), P({ repos: ["me/z"] })), "none", []); });
test("row 22: workflow writes for one repository -> danger (C26, me/a)", () => {
  const r = is(save(R, { ...R, workflow_writes: ["me/a"] }), "danger", ["workflow_writes:danger"]);
  assert.match(text(r), /^Workflow-file writes ON \(me\/a\): /);
});
test("row 23: read-only -> read-write without limits: exactly two danger items", () => {
  const r = is(save({ tier: "read-only" }, { tier: "read-write" }), "danger", ["tier:warn", "repos:danger", "write_branches:danger", "tier:warn"]);
  assert.match(text(r, 0), /^Level read-only -> read-write: /);
  assert.match(text(r, 3), /^May use EVERY extra token/);
  assert.equal(r.items.filter((i) => i.level === "danger").length, 2);
});
test("row 24: read-only, lists emptied -> warn (C12) + info (C16), no danger", () => {
  const a = { ...R, tier: "read-only" };
  const r = is(save(a, { ...a, repos: [], write_branches: [] }), "warn", ["repos:warn", "write_branches:info"]);
  assert.match(text(r, 0), /^Can READ every repository/);
  assert.match(text(r, 1), /no effect while the level is read-only$/);
});
test("row 25: full with workflow writes on, unchanged -> none", () => {
  const a = { ...R, tier: "full", workflow_writes: "on" };
  is(save(a, { ...a }), "none", []);
});

// ---------- connection.preset ----------
test("row 26: connection.preset with the built-in 'Risk 5: Full access' -> danger (C01 and C14)", () => {
  const stored = { tier: "read-write", repos: ["me/a"], write_branches: ["x"] };
  const next = applyPreset(stored, BUILTIN_PRESETS["Risk 5: Full access"]);
  const r = assessChange("connection.preset", stored, next, { tiers });
  shape(r);
  assert.equal(r.level, "danger");
  assert.ok(sig(r).includes("tier:danger"), sig(r).join(" "));
  assert.ok(sig(r).includes("write_branches:danger"), sig(r).join(" "));
  assert.deepEqual(r, assessChange("connection.save", stored, next, { tiers }), "the same answer as the save");
});

// ---------- full_app (rows 27 - 41) ----------
const FA = { tier: "read-write", full_app: "off" };
const fa = (v) => save(FA, { ...FA, full_app: v });
test("row 27: full_app '5,-delete-*' -> danger (C38) only", () => {
  const r = is(fa("5,-delete-*"), "danger", ["full_app:danger"]);
  assert.match(text(r), /^App commands up to risk 5: /);
});
test("row 28: full_app '3,tokens' -> warn (C37) + danger (C43)", () => {
  const r = is(fa("3,tokens"), "danger", ["full_app:warn", "full_app:danger"]);
  assert.equal(text(r, 0), "App commands switched on, up to risk 3 (normal write)");
  assert.match(text(r, 1), /credentials \(tokens\)/);
});
test("row 29: full_app '5', 'on', 'risk:5 +perm:issues', '-delete-*,5' -> danger (C38)", () => {
  for (const v of ["5", "on", "risk:5 +perm:issues", "-delete-*,5"]) is(fa(v), "danger", ["full_app:danger"], v);
});
test("row 30: full_app '3', '4 -delete-*', '2,+perm:issues' -> warn (C37), no danger", () => {
  for (const v of ["3", "4 -delete-*", "2,+perm:issues"]) is(fa(v), "warn", ["full_app:warn"], v);
});
test("row 31: full_app '15' is invalid (server 400) -> none", () => { is(fa("15"), "none", []); });
test("row 32: full_app 'tokensX' is a pattern (risk 1) -> warn (C37), no danger", () => {
  const r = is(fa("tokensX"), "warn", ["full_app:warn"]);
  assert.equal(text(r), "App commands switched on, up to risk 1 (harmless read)");
});
test("row 33: rebuilt with vm.runInNewContext and the __name shim -> danger (C38)", () => {
  const rebuilt = vm.runInNewContext("var __name=(f)=>f;(" + assessChange.toString() + ")", {});
  const r = rebuilt("connection.save", FA, { ...FA, full_app: "5,-delete-*" }, { tiers });
  assert.equal(r.level, "danger");
  assert.equal(r.items.map((i) => `${i.field}:${i.level}`).join(" "), "full_app:danger"); // a string: the array is from the other context
  assert.match(r.items[0].text, /risk 5/);
});
test("row 34: the page carries the same text (after the __name shim)", { skip: "the bridge pastes assessChange into admin.js after this pass" }, () => {});
test("row 35: full_app off -> '3' -> warn (C37, up to risk 3)", () => {
  const r = is(save(P({ full_app: "off" }), P({ full_app: "3" })), "warn", ["full_app:warn"]);
  assert.match(text(r), /up to risk 3/);
});
test("row 36: stored object risk 2 with a deny -> '4' -> warn (C39 2 -> 4, C40 delete-*)", () => {
  const r = is(save(P({ full_app: { max_risk: 2, allow: [], deny: ["delete-*"] } }), P({ full_app: "4" })), "warn", ["full_app:warn", "full_app:warn"]);
  assert.equal(text(r, 0), "App commands risk 2 -> 4 (destructive / security write)");
  assert.equal(text(r, 1), "App commands: deny pattern(s) removed: delete-*");
});
test("row 37: allow list removed -> warn (C41)", () => {
  const r = is(save(P({ full_app: "3 +perm:issues" }), P({ full_app: "3" })), "warn", ["full_app:warn"]);
  assert.match(text(r), /^App commands: allow list removed/);
});
test("row 38: risk lowered and a deny added -> none", () => { is(save(P({ full_app: "4" }), P({ full_app: "2 -delete-*" })), "none", []); });
test("row 39: risk 3 -> 5 -> danger (C38)", () => { is(save(P({ full_app: "3" }), P({ full_app: "5" })), "danger", ["full_app:danger"]); });
test("row 40: tokens added -> danger (C43)", () => {
  const r = is(save(P({ full_app: "3" }), P({ full_app: "3 tokens" })), "danger", ["full_app:danger"]);
  assert.match(text(r), /^App commands may return credentials/);
});
test("row 41: risk 5 unchanged -> none", () => { is(save(P({ full_app: "5" }), P({ full_app: "5" })), "none", []); });

// ---------- copy guard, token pin, token list (rows 42 - 58) ----------
test("row 42: copy_needs_workflows on -> off -> warn (C28)", () => { is(save(P({ copy_needs_workflows: true }), B), "warn", ["copy_needs_workflows:warn"]); });
test("row 43: copy_needs_workflows off -> on -> none", () => { is(save(B, P({ copy_needs_workflows: true })), "none", []); });
test("row 44: token_choice user -> auto -> warn (C35)", () => {
  const r = is(save(P({ token_choice: "user" }), P({ token_choice: "auto" })), "warn", ["token_choice:warn"]);
  assert.match(text(r), /\(user -> auto\)/);
});
test("row 45: token_choice reserve -> auto -> warn (C35), never danger", () => { is(save(P({ token_choice: "reserve" }), P({ token_choice: "auto" })), "warn", ["token_choice:warn"]); });
test("row 46: token_choice reserve -> user -> warn (C36)", () => {
  const r = is(save(P({ token_choice: "reserve" }), P({ token_choice: "user" })), "warn", ["token_choice:warn"]);
  assert.match(text(r), /^GitHub identity reserve -> user/);
});
test("row 47: auto -> user, auto -> reserve, user -> reserve, missing -> missing -> none", () => {
  is(save(P({ token_choice: "auto" }), P({ token_choice: "user" })), "none", [], "auto -> user");
  is(save(P({ token_choice: "auto" }), P({ token_choice: "reserve" })), "none", [], "auto -> reserve");
  is(save(P({ token_choice: "user" }), P({ token_choice: "reserve" })), "none", [], "user -> reserve");
  is(save(B, { ...B }), "none", [], "missing -> missing");
});
test("row 48: token list -> default -> warn (C33)", () => {
  const r = is(save(P({ token_access: ["de-zone"] }), P({ token_access: "default" })), "warn", ["token_access:warn"]);
  assert.equal(text(r), "GitHub tokens: de-zone -> all (default)");
});
test("row 49: main added to the token list -> warn (C34)", () => {
  const r = is(save(P({ token_access: ["de-zone"] }), P({ token_access: ["de-zone", "main"] })), "warn", ["token_access:warn"]);
  assert.equal(text(r), "GitHub tokens added: main");
});
test("row 50: default -> a list, and a shorter list -> none", () => {
  is(save(P({ token_access: "default" }), P({ token_access: ["de-zone"] })), "none", [], "default -> list");
  is(save(P({ token_access: ["main", "de-zone"] }), P({ token_access: ["de-zone"] })), "none", [], "shorter list");
});
test("row 51: token list [main] -> default -> warn (C33), never danger", () => { is(save(P({ token_access: ["main"] }), P({ token_access: "default" })), "warn", ["token_access:warn"]); });
const T2 = ["read-only", "write", "full"];
const S = { tier: "write", extra_tokens: ["friend-a", "friend-b"], token_access: ["main", "friend-a"] };
const s2 = (b) => assessChange("connection.save", S, b, { tiers: T2 });
test("row 52: typed token lists equal the stored arrays -> none", () => { is(s2({ tier: "write", extra_tokens: "friend-a, friend-b", token_access: "main, friend-a" }), "none", []); });
test("row 53: other order, case and separators -> none", () => { is(s2({ tier: "write", extra_tokens: "FRIEND-B friend-a", token_access: "friend-a,main" }), "none", []); });
test("row 54: typed token list -> default -> warn (C33)", () => { is(s2({ tier: "write", extra_tokens: "friend-a, friend-b", token_access: "default" }), "warn", ["token_access:warn"]); });
test("row 55: a name added to the typed token list -> warn (C34, friend-c)", () => {
  const r = is(s2({ tier: "write", extra_tokens: "friend-a, friend-b", token_access: "main, friend-a, friend-c" }), "warn", ["token_access:warn"]);
  assert.equal(text(r), "GitHub tokens added: friend-c");
});
test("row 56: extra_tokens changed while a token list is set -> info (C32), changed on purpose", () => {
  const r = is(s2({ tier: "write", extra_tokens: "friend-a, friend-b, friend-c", token_access: "main, friend-a" }), "info", ["extra_tokens:info"]);
  assert.match(text(r), /^Extra tokens setting has no effect/);
});
test("row 57: extra_tokens 'default' -> '' -> none", () => { is(save({ extra_tokens: "default" }, { extra_tokens: "" }), "none", []); });
test("row 58: row 52 with the function rebuilt by new Function -> none", () => {
  const rebuilt = new Function("return " + assessChange.toString())();
  is(rebuilt("connection.save", S, { tier: "write", extra_tokens: "friend-a, friend-b", token_access: "main, friend-a" }, { tiers: T2 }), "none", []);
});

// ---------- NEW rows 59 - 92 (the findings W1 - W11 of spec section 9) ----------
test("row 59: idle limit typed '0' -> warn (C24)", () => { is(save(B, P({ oauth_idle_days: "0" })), "warn", ["oauth_idle_days:warn"]); });
test("row 60: idle limit typed 'never' -> warn (C24)", () => { is(save(B, P({ oauth_idle_days: "never" })), "warn", ["oauth_idle_days:warn"]); });
test("row 61: idle limit default -> 90 -> info (C25, 30 -> 90)", () => {
  const r = is(save(B, P({ oauth_idle_days: 90 })), "info", ["oauth_idle_days:info"]);
  assert.equal(text(r), "Sign-in idle limit 30 -> 90 days");
});
test("row 62: idle limit 5 -> '' -> info (C25, 5 -> 30)", () => {
  const r = is(save(P({ oauth_idle_days: 5 }), P({ oauth_idle_days: "" })), "info", ["oauth_idle_days:info"]);
  assert.equal(text(r), "Sign-in idle limit 5 -> 30 days");
});
test("row 63: stored kind: patterns equal the typed ones -> none", () => {
  is(save(P({ full_app: { max_risk: 3, allow: ["kind:R"], deny: ["kind:O"] } }), P({ full_app: "3 +kind:R -kind:O" })), "none", []);
});
test("row 64: full_app '3 on' is risk 3 with a pattern -> warn (C37), no danger", () => {
  const r = is(save(B, P({ full_app: "3 on" })), "warn", ["full_app:warn"]);
  assert.match(text(r), /up to risk 3/);
});
test("row 65: workflow_writes 'no' is off -> none", () => { is(save(B, P({ workflow_writes: "no" })), "none", []); });
test("row 66: workflow_writes on -> 'yes' -> none", () => { is(save(P({ workflow_writes: "on" }), P({ workflow_writes: "yes" })), "none", []); });
test("row 67: workflow_writes on -> one repository (narrowing) -> none", () => { is(save(P({ workflow_writes: "on" }), P({ workflow_writes: "me/a" })), "none", []); });
test("row 68: the same workflow list in another order -> none", () => { is(save(P({ workflow_writes: ["me/a", "me/b"] }), P({ workflow_writes: "me/b,me/a" })), "none", []); });
test("row 69: workflow_writes on -> 'on, !me/prod' (an exclusion added) -> none", () => { is(save(P({ workflow_writes: "on" }), P({ workflow_writes: "on, !me/prod" })), "none", []); });
test("row 70: a repository added to the workflow list -> danger (C26, me/a, me/b)", () => {
  const r = is(save(P({ workflow_writes: ["me/a"] }), P({ workflow_writes: "me/a, me/b" })), "danger", ["workflow_writes:danger"]);
  assert.match(text(r), /^Workflow-file writes ON \(me\/a, me\/b\): /);
});
test("row 71: an exclusion list -> on -> danger (C26, every repository)", () => {
  const r = is(save(P({ workflow_writes: ["!me/prod"] }), P({ workflow_writes: "on" })), "danger", ["workflow_writes:danger"]);
  assert.match(text(r), /^Workflow-file writes ON \(every repository\): /);
});
test("row 72: workflow writes no longer on everywhere while copies need them -> info (C27)", () => {
  const a = P({ workflow_writes: "on", copy_needs_workflows: true });
  const r = is(save(a, { ...a, workflow_writes: "me/a" }), "info", ["workflow_writes:info"]);
  assert.match(text(r), /^Workflow writes no longer ON everywhere/);
});
test("row 73: extra_tokens two names -> one name -> none", () => { is(save(P({ extra_tokens: ["a", "b"] }), P({ extra_tokens: "a" })), "none", []); });
test("row 74: extra_tokens all -> one name -> none", () => { is(save(P({ extra_tokens: "all" }), P({ extra_tokens: "a" })), "none", []); });
test("row 75: extra_tokens none -> default at a writing level -> warn (C29)", () => {
  const r = is(save(P({ extra_tokens: "none" }), P({ extra_tokens: "default" })), "warn", ["extra_tokens:warn"]);
  assert.match(text(r), /^May use EVERY extra token/);
});
test("row 76: read-only, extra_tokens default -> all -> warn (C29)", () => {
  is(save(P({ tier: "read-only" }), P({ tier: "read-only", extra_tokens: "all" })), "warn", ["extra_tokens:warn"]);
});
test("row 77: repos ['*'] is no limit -> danger (C11)", () => { is(save(B, P({ repos: ["*"] })), "danger", ["repos:danger"]); });
test("row 78: write_branches ['*'] is no limit -> danger (C14)", () => { is(save(B, P({ write_branches: ["*"] })), "danger", ["write_branches:danger"]); });
test("row 79: api_rules ['* *'] is no limit -> danger (C18)", () => { is(save(B, P({ api_rules: ["* *"] })), "danger", ["api_rules:danger"]); });
test("row 80: token_choice reserve -> 'default' (= auto) -> warn (C35)", () => { is(save(P({ token_choice: "reserve" }), P({ token_choice: "default" })), "warn", ["token_choice:warn"]); });
test("row 81: token_access [main] -> 'pat' (the same token) -> none", () => { is(save(P({ token_access: ["main"] }), P({ token_access: "pat" })), "none", []); });
test("row 82: read-only with workflow writes on -> read-write -> danger (C02, C03, C29)", () => {
  const r = is(save(P({ tier: "read-only", workflow_writes: "on" }), P({ tier: "read-write", workflow_writes: "on" })), "danger", ["tier:warn", "workflow_writes:danger", "tier:warn"]);
  assert.match(text(r, 1), /^Workflow-file writes become active/);
  assert.match(text(r, 2), /^May use EVERY extra token/);
});
test("row 83: end date set into the past -> info (C09) with ctx.now, none without", () => {
  const r = is(save(B, P({ expires_at: "2026-12-01T00:00:00Z" }), NOW), "info", ["expires_at:info"]);
  assert.match(text(r), /^End date is already past/);
  is(save(B, P({ expires_at: "2026-12-01T00:00:00Z" })), "none", [], "without ctx.now");
});
test("row 84: an expired connection gets a later date -> warn (C10)", () => {
  const r = is(save(P({ expires_at: "2026-12-01T00:00:00Z" }), P({ expires_at: "2026-12-20T00:00:00Z" }), NOW), "warn", ["expires_at:warn"]);
  assert.equal(text(r), "Expired connection works again until 2026-12-20T00:00:00Z");
});
test("row 85: switched off -> info (C06)", () => {
  const r = is(save(B, P({ enabled: false })), "info", ["enabled:info"]);
  assert.match(text(r), /^Connection switched off/);
});
test("row 86: listing -> full -> info (C45)", () => {
  const r = is(save(B, P({ listing: "full" })), "info", ["listing:info"]);
  assert.match(text(r), /^Tool list style server default -> full: /);
});
test("row 87: only the label changed -> none", () => { is(save(B, P({ label: "new name" })), "none", []); });
test("row 88: a switched-off connection loses its repo list -> danger (C11) + the closing note (C46)", () => {
  const r = is(save(P({ enabled: false }), P({ enabled: false, repos: [] })), "danger", ["repos:danger", "enabled:info"]);
  assert.match(text(r, 1), /^This connection is off or expired/);
});
test("row 89: full_app '5' while App commands are off for the server -> danger (C38) + info (C44)", () => {
  const r = is(save(B, P({ full_app: "5" }), { fullAppOn: false }), "danger", ["full_app:danger", "full_app:info"]);
  assert.match(text(r, 1), /^App commands are OFF for the whole server/);
});
test("row 90: repos sent as text 'me/a, me/b' -> warn (C13, me/b)", () => {
  const r = is(save(B, P({ repos: "me/a, me/b" })), "warn", ["repos:warn"]);
  assert.equal(text(r), "Repositories added: me/b");
});
test("row 91: calls_per_minute 'abc' means no limit -> warn (C23)", () => {
  const r = is(save(B, P({ calls_per_minute: "abc" })), "warn", ["calls_per_minute:warn"]);
  assert.equal(text(r), "Rate limit 10 -> no limit calls/min");
});
test("row 92: tier 'admin' is invalid (server 400) -> none", () => { is(save(B, P({ tier: "admin" })), "none", []); });

// ---------- unknown kind ----------
test("row 93: an unknown kind -> warn, field kind", () => {
  const r = is(assessChange("nope", {}, {}, {}), "warn", ["kind:warn"]);
  assert.deepEqual(r, { level: "warn", items: [{ field: "kind", text: "Unknown change type: check it yourself before saving", why: "The page asked about a change this version does not know.", level: "warn" }] });
});

// ---------- connection.reset ----------
test("row 94: reset to a read-only default -> warn with the real list", () => {
  const r = is(assessChange("connection.reset", B, undefined, { tiers, defaultTier: "read-only" }), "warn",
    ["reset:warn", "expires_at:warn", "repos:warn", "write_branches:info", "deny_paths:info", "api_rules:warn", "allow_tools:warn", "deny_tools:warn", "calls_per_minute:warn"]);
  assert.match(text(r, 0), /^Reset: its stored settings are removed and it gets the server default \(level read-only\)/);
  assert.equal(text(r, 1), "End date removed: it never expires");
  assert.match(text(r, 2), /^Can READ every repository/);
  assert.match(text(r, 5), /^Raw REST \/ GraphQL calls no longer limited/);
  assert.match(text(r, 6), /^Tool allow-list removed/);
});
test("row 95: reset to a full default -> danger (C01, C11, C14, C18) and the warn items of row 94", () => {
  const r = is(assessChange("connection.reset", B, null, { tiers, defaultTier: "full" }), "danger",
    ["reset:warn", "tier:danger", "expires_at:warn", "repos:danger", "write_branches:danger", "deny_paths:warn", "api_rules:danger", "allow_tools:warn", "deny_tools:warn", "calls_per_minute:warn"]);
  assert.match(text(r, 0), /\(level full\)/);
});
test("row 96: reset of a row that is already the default -> info (R2)", () => {
  const r = is(assessChange("connection.reset", { tier: "read-only" }, null, { tiers, defaultTier: "read-only" }), "info", ["reset:info"]);
  assert.equal(text(r), "Already on the server default: a reset changes nothing");
});

// ---------- fullapp.switch ----------
const OFF = { on: false, app: "full" };
test("row 97: App commands ON with a risk-5 connection -> danger (F1)", () => {
  const r = is(assessChange("fullapp.switch", OFF, { on: true, app: "full" }, { policies: 3, risk5: 1 }), "danger", ["on:danger"]);
  assert.equal(text(r), "App commands ON for the whole server: 3 connection(s) can run full-permission App commands, 1 of them up to risk 5 or with credentials");
});
test("row 98: App commands ON, no risk-5 connection -> warn (F2)", () => {
  const r = is(assessChange("fullapp.switch", OFF, { on: true, app: "full" }, { policies: 2, risk5: 0 }), "warn", ["on:warn"]);
  assert.equal(text(r), "App commands ON for the whole server: 2 connection(s) can run full-permission App commands within their level");
});
test("row 99: App commands ON, no connection has a level -> info (F3)", () => {
  const r = is(assessChange("fullapp.switch", OFF, { on: true, app: "full" }, { policies: 0, risk5: 0 }), "info", ["on:info"]);
  assert.match(text(r), /^App commands ON, but no connection has an App commands level yet$/);
});
test("row 100: App commands OFF -> info (F4)", () => {
  const r = is(assessChange("fullapp.switch", { on: true, app: "full" }, { on: false }), "info", ["on:info"]);
  assert.match(text(r), /^App commands OFF: refused for every connection/);
});

// ---------- timer ----------
test("row 105: timer removed while one is set -> warn (TM1)", () => {
  const r = is(assessChange("timer", { expires_at: "2026-12-16T03:00:00Z" }, { minutes: 0 }), "warn", ["timer:warn"]);
  assert.match(text(r), /^Auto-off timer removed: /);
});
test("row 106: 'no timer' when none was set -> none", () => { is(assessChange("timer", { expires_at: null }, { minutes: null }), "none", []); });
test("row 107: 30 minutes -> none; 2880 minutes -> warn (TM2, 2 days)", () => {
  is(assessChange("timer", { expires_at: null }, { minutes: 30 }), "none", []);
  const r = is(assessChange("timer", { expires_at: null }, { minutes: 2880 }), "warn", ["timer:warn"]);
  assert.equal(text(r), "The admin page stays on for 2 day(s)");
});

// ---------- extra: rules without a row in the table ----------
test("extra: fullapp.policy gives the same full_app items as connection.save (profiles, policy text, policy object)", () => {
  const viaSave = save(P({ full_app: { max_risk: 2, allow: [], deny: ["delete-*"] } }), P({ full_app: "4" }));
  is(assessChange("fullapp.policy", P({ full_app: { max_risk: 2, allow: [], deny: ["delete-*"] } }), P({ full_app: "4" }), {}), "warn", ["full_app:warn", "full_app:warn"]);
  assert.deepEqual(assessChange("fullapp.policy", { max_risk: 2, allow: [], deny: ["delete-*"] }, "4", {}), viaSave, "bare policies");
  is(assessChange("fullapp.policy", "off", "5,-delete-*", {}), "danger", ["full_app:danger"]);
  is(assessChange("fullapp.policy", "off", "3,tokens", { fullAppOn: false }), "danger", ["full_app:warn", "full_app:danger", "full_app:info"]);
  is(assessChange("fullapp.policy", "3 +perm:issues", "3 +perm:issues +perm:pull_requests", {}), "warn", ["full_app:warn"]);
  is(assessChange("fullapp.policy", "4", "2 -delete-*", {}), "none", []);
  is(assessChange("fullapp.policy", "3", "15", {}), "none", [], "invalid: the server answers 400");
  // only the full_app field counts: other profile changes are not this kind's business
  is(assessChange("fullapp.policy", P({ full_app: "3" }), P({ full_app: "3", tier: "full", repos: [] }), {}), "none", []);
});
test("extra: fullapp.switch - unknown counts (F2 wording), another App (F5), an App with a class (F6), no change", () => {
  const r = is(assessChange("fullapp.switch", OFF, { on: true }, {}), "warn", ["on:warn"]);
  assert.equal(text(r), "App commands ON for the whole server: every connection that has an App commands level can run full-permission App commands within that level");
  const r5 = is(assessChange("fullapp.switch", { on: true, app: "full" }, { on: true, app: "other" }, { policies: 1 }), "warn", ["app:warn"]);
  assert.equal(text(r5), "App commands now use the App other (was full): its permissions and installations apply");
  const r6 = is(assessChange("fullapp.switch", OFF, { on: true, app: "full" }, { policies: 1, risk5: 0, appUse: "read" }), "warn", ["on:warn", "app:warn"]);
  assert.match(text(r6, 1), /^"full" has class "read": /);
  is(assessChange("fullapp.switch", { on: true, app: "full" }, { on: true, app: "full" }, { policies: 4, risk5: 2 }), "none", []);
  is(assessChange("fullapp.switch", OFF, { on: false }, { policies: 4, risk5: 2 }), "none", []);
});
test("extra: timer - short timer (TM3), invalid minutes, missing minutes, '' with a timer set", () => {
  const r = is(assessChange("timer", { expires_at: null }, { minutes: 3 }), "info", ["timer:info"]);
  assert.match(text(r), /^The admin page switches off in 3 minute\(s\)/);
  is(assessChange("timer", { expires_at: "2026-12-16T03:00:00Z" }, { minutes: "abc" }), "none", []);
  is(assessChange("timer", { expires_at: "2026-12-16T03:00:00Z" }, { minutes: 999999 }), "none", []);
  is(assessChange("timer", { expires_at: "2026-12-16T03:00:00Z" }, {}), "none", []);
  is(assessChange("timer", { expires_at: "2026-12-16T03:00:00Z" }, { minutes: "" }), "warn", ["timer:warn"]);
  is(assessChange("timer", { expires_at: null }, { minutes: 1440 }), "none", []);
});
test("extra: connection.save rules that no row covers (C19, C20, C26r, C30, C42, C07 on an expired row, ctx.oauth)", () => {
  is(save(B, P({ api_rules: ["GET /repos/**", "POST /graphql"] })), "warn", ["api_rules:warn"]); // C19
  is(save(B, P({ allow_tools: [] })), "warn", ["allow_tools:warn"]); // C20
  const ro = P({ tier: "read-only" });
  const r = is(save(ro, { ...ro, workflow_writes: "on, !me/prod" }), "info", ["workflow_writes:info"]); // C26r
  assert.equal(text(r), "Workflow-file writes set to on, !me/prod: no effect while the level is read-only");
  const r30 = is(save(P({ extra_tokens: ["a"] }), P({ extra_tokens: "a, b" })), "warn", ["extra_tokens:warn"]); // C30
  assert.equal(text(r30), "May use extra token(s): b");
  is(save(P({ full_app: "3 +perm:issues" }), P({ full_app: "3 +perm:issues +perm:actions" })), "warn", ["full_app:warn"]); // C42
  // an expired row whose end date is removed: C10 replaces C07
  const r10 = is(save(P({ expires_at: "2026-12-01T00:00:00Z" }), P({ expires_at: null }), NOW), "warn", ["expires_at:warn"]);
  assert.equal(text(r10), "Expired connection works again");
  is(save(B, P({ oauth_idle_days: "off" }), { oauth: false }), "none", [], "not an OAuth sign-in: idle items are skipped");
  // switched off AND widened in one save: the closing note C46 is added, the switch-off note alone does not call for it
  is(save(B, P({ enabled: false, repos: [] })), "danger", ["enabled:info", "repos:danger", "enabled:info"]);
  // a missing key in after is the default (a save replaces the whole profile); only the tier is kept
  is(save(B, { tier: "read-write" }), "danger", ["expires_at:warn", "repos:danger", "write_branches:danger", "deny_paths:warn", "api_rules:danger", "allow_tools:warn", "deny_tools:warn", "calls_per_minute:warn"]);
  is(save(B, { ...B, tier: undefined }), "none", [], "the tier falls back to the tier before");
});
test("extra: kinds of a later pass answer none for now", () => {
  for (const k of ["preset.save", "preset.delete", "connection.restore", "connection.dismiss_restore", "bulk", "backup.restore", "fullapp.run", "login.mode", "repos.setting",
    "runner.settings", "listed.tools", "tokens.remove", "tokens.class", "stop", "stop.resume", "codeguard", "handover"]) {
    assert.deepEqual(assessChange(k, {}, {}, {}), { level: "none", items: [] }, k);
  }
});

// ---------- (a) rebuilt from its own text: the same results ----------
test("(a) rebuilt from its own .toString() with var __name=(f)=>f, 10 rows give the same results", () => {
  const rebuilt = vm.runInNewContext("var __name=(f)=>f;(" + assessChange.toString() + ")", {});
  const cases = [
    ["connection.save", B, B, { tiers }], // row 1
    ["connection.save", B, P({ tier: "full" }), { tiers }], // row 4
    ["connection.save", B, P({ deny_paths: [] }), { tiers }], // row 11
    ["connection.save", { tier: "read-only" }, { tier: "read-write" }, { tiers }], // row 23
    ["connection.save", FA, { ...FA, full_app: "3,tokens" }, { tiers }], // row 28
    ["connection.save", S, { tier: "write", extra_tokens: "friend-a, friend-b, friend-c", token_access: "main, friend-a" }, { tiers: T2 }], // row 56
    ["connection.save", P({ expires_at: "2026-12-01T00:00:00Z" }), P({ expires_at: "2026-12-20T00:00:00Z" }), { tiers, ...NOW }], // row 84
    ["nope", {}, {}, {}], // row 93
    ["connection.reset", B, null, { tiers, defaultTier: "full" }], // row 95
    ["fullapp.switch", OFF, { on: true, app: "full" }, { policies: 3, risk5: 1 }], // row 97
    ["timer", { expires_at: "2026-12-16T03:00:00Z" }, { minutes: 0 }, {}], // row 105
    ["fullapp.policy", "3", "5 tokens", { fullAppOn: false }],
  ];
  assert.ok(cases.length >= 10);
  for (const [k, a, b, ctx] of cases) {
    // through JSON: objects made in the other context have another Object.prototype
    assert.deepEqual(JSON.parse(JSON.stringify(rebuilt(k, a, b, ctx))), assessChange(k, a, b, ctx), k + " " + JSON.stringify(b));
  }
  assert.equal(JSON.parse(JSON.stringify(rebuilt("connection.save", B, P({ tier: "full" }), { tiers }))).level, "danger");
});

// ---------- (b) the text is safe to paste into the page and pure ----------
test("(b) the source holds no closing script tag, no HTML comment opener, no clock / random / network / logging / module syntax", () => {
  const file = readFileSync(new URL("../src/assess-change.js", import.meta.url), "utf8");
  const fn = assessChange.toString();
  for (const bad of ["</script", "<!--", "Date.now", "Math.random", "fetch(", "import ", "console."]) {
    assert.ok(!file.includes(bad), "file: " + bad);
    assert.ok(!fn.includes(bad), "function: " + bad);
  }
  assert.ok(!/<\/script/i.test(file), "closing script tag in any case");
  assert.ok(!/new Date\(\s*\)/.test(file), "no clock read");
  assert.ok(!/\b(require|globalThis|window|document|process|setTimeout|await|async)\b/.test(fn), "nothing from outside");
  // one function declaration, nothing else at module level
  assert.ok(fn.startsWith("function assessChange(kind, before, after, ctx) {"));
  const code = file.split("\n").filter((l) => !l.startsWith("//")).join("\n").trim();
  assert.equal(code, "export " + fn, "the file is exactly that one function (plus leading comment lines)");
});

// ---------- (c) never throws ----------
test("(c) never throws for null / undefined / garbage on every kind of this pass", () => {
  const circular = {}; circular.self = circular; circular.repos = [circular]; circular.full_app = circular;
  const hostile = { get tier() { throw new Error("getter"); } };
  const noProto = Object.create(null); noProto.tier = "full"; noProto.enabled = Object.create(null);
  const garbage = [null, undefined, 0, 1, -1, NaN, Infinity, "", "x", "off", true, false, [], [null], [[]], {}, () => {}, Symbol("s"), 10n, new Date(0), /x/, circular, hostile, noProto,
    { tier: {}, enabled: "maybe", repos: 5, write_branches: {}, deny_paths: [null, undefined, {}, 7], api_rules: [[]], allow_tools: "a,,b\n", deny_tools: false, calls_per_minute: {},
      expires_at: {}, oauth_idle_days: [], workflow_writes: [{}], extra_tokens: {}, token_choice: [], token_access: 7, full_app: [], copy_needs_workflows: {}, listing: [] },
    { tier: "full", expires_at: "not a date", oauth_idle_days: "99999", workflow_writes: "on, me/a", extra_tokens: "!!", token_choice: "zzz", token_access: "none", full_app: { max_risk: 9 } },
    { full_app: { max_risk: 3, allow: 5, deny: {} } }, { full_app: Symbol("p") }, { repos: [Symbol("r")] }, { enabled: Symbol("e") }, { minutes: {} }, { minutes: Symbol("m") },
    { minutes: Object.create(null) }, { on: "yes", app: {} }, { on: true, app: Symbol("a") }, { max_risk: "x" }, { expires_at: Symbol("t") }];
  const ctxs = [null, undefined, {}, 5, "x", [], { tiers: "x" }, { tiers: [] }, { tiers: [null, {}] }, { now: "garbage" }, { now: {} }, { now: Symbol("n") }, { now: 0 }, { tiers, ...NOW },
    { defaultTier: {} }, { defaultTier: "full" }, { policies: {}, risk5: "x", appUse: {} }, { policies: Symbol("p") }, { fullAppOn: false, oauth: false }, hostile];
  const kinds = ["connection.save", "connection.preset", "connection.reset", "fullapp.policy", "fullapp.switch", "timer", "nope", "bulk", "tokens.add", "", null, undefined, 5, {}, [], Symbol("k")];
  let n = 0;
  for (const k of kinds) for (const a of garbage) for (const b of garbage) {
    const ctx = ctxs[n % ctxs.length];
    let r;
    assert.doesNotThrow(() => { r = assessChange(k, a, b, ctx); }, `${String(k)} #${n}`);
    shape(r);
    n++;
  }
  for (const k of kinds) for (const ctx of ctxs) {
    let r;
    assert.doesNotThrow(() => { r = assessChange(k, B, P({ tier: "full" }), ctx); });
    shape(r);
  }
  assert.doesNotThrow(() => assessChange());
  shape(assessChange());
  // garbage never hides a real answer: a good pair still gives its items whatever the unknown ctx keys are
  is(assessChange("connection.save", B, P({ tier: "full" }), { tiers, junk: circular }), "danger", ["tier:danger"]);
});
