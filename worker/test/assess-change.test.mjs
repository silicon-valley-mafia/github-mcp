// assessChange (admin rebuild Phase 2, 2026-12-16): the test table of the spec, section 7
// (agent-webchat-logs handoff/agents/gaAA01/2026-12-16-assesschange-spec.md). Every row that belongs to a kind of this
// pass is one test named with its row number: connection.save (1-92), the unknown kind (93), connection.reset (94-96),
// connection.preset (26), fullapp.switch (97-100) and timer (105-107). fullapp.policy has no row in the table; its
// tests are named "extra". Rows 101-104 and 108-124 belong to kinds of a later pass.
// Review gaOA01 2026-12-16 (agent-webchat-logs handoff/agents/gaOA01/2026-12-16-phase2-review.md): the tests named
// R1 - R10 are derived from the enforcement code itself (profiles.js checkCall, full-app.js policyProblem, the
// runner's extra-token rules); rows 2, 47, 50 and 74 of the table called a narrowing a widening or missed one and
// are corrected here.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { assessChange } from "../src/assess-change.js";
import { applyPreset, BUILTIN_PRESETS } from "../src/admin-status.js";
import { normalizeProfile, checkCall, extraTokensHeader, workflowsAllowedFor } from "../src/profiles.js";
import { policyProblem, parseFullAppPolicy, catalog as fullAppCatalog, ownersOfRepos, accountVisible } from "../src/full-app.js";
import { parseDenyPaths, deniedBy, DENY_ALL } from "../../runner/deny-paths.mjs";
import { denyPathsHeader } from "../src/profiles.js";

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
// Row 2 of the table changed feat/* to feat/x and called it a new branch. It is a narrowing (feat/* matches feat/x:
// profiles.js anyGlob(p.write_branches, b)), so the row now ADDS a branch; the narrowing is asserted next to it.
test("row 2: a new write branch -> warn (C15); feat/* -> feat/x is a narrowing -> none", () => {
  const r = is(save(B, P({ write_branches: ["feat/*", "fix/x"] })), "warn", ["write_branches:warn"]);
  assert.match(text(r), /^Write branches added: fix\/x$/);
  is(save(B, P({ write_branches: ["feat/x"] })), "none", [], "narrowing");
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
test("row 47: auto -> user, auto -> reserve, missing -> missing -> none; user -> reserve -> warn (review R6)", () => {
  is(save(P({ token_choice: "auto" }), P({ token_choice: "user" })), "none", [], "auto -> user");
  is(save(P({ token_choice: "auto" }), P({ token_choice: "reserve" })), "none", [], "auto -> reserve");
  is(save(P({ token_choice: "user" }), P({ token_choice: "reserve" })), "warn", ["token_choice:warn"], "user -> reserve");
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
test("row 50: default -> [main], and a shorter list -> none; default -> a NAMED extra token -> warn (review R2)", () => {
  is(save(P({ token_access: "default" }), P({ token_access: ["main"] })), "none", [], "default -> [main]");
  is(save(P({ token_access: ["main", "de-zone"] }), P({ token_access: ["de-zone"] })), "none", [], "shorter list");
  const r = is(save(P({ token_access: "default" }), P({ token_access: ["de-zone"] })), "warn", ["token_access:warn"], "default -> a named extra token");
  assert.match(text(r), /^Extra token\(s\) now named: de-zone: /);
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
test("row 74: extra_tokens all -> one name -> warn (review R2: a named token ignores its class); all -> none -> none", () => {
  const r = is(save(P({ extra_tokens: "all" }), P({ extra_tokens: "a" })), "warn", ["extra_tokens:warn"]);
  assert.match(text(r), /^Extra token\(s\) now named: a: /);
  is(save(P({ extra_tokens: "all" }), P({ extra_tokens: "none" })), "none", []);
});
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

// ---------- review gaOA01 2026-12-16 (R1 - R7): rows derived from the REAL enforcement code ----------
// Each row first asks the code that decides a call (profiles.js checkCall / workflowsAllowedFor / extraTokensHeader,
// full-app.js policyProblem) what the change does to one concrete call, and only then asks assessChange. A widening
// must give an item (warn or danger); a narrowing must give neither warn nor danger. Both directions, every finding.
const AT = Date.parse("2026-12-16T02:00:00Z");
const FULL = { tier: "full" };
const can = (p, tool, args) => checkCall(normalizeProfile(p), tool, args, AT).ok;
// the call was refused before and is allowed after = the change widens (asked of checkCall, not of assessChange)
const opens = (a, b, tool, args) => !can(a, tool, args) && can(b, tool, args);
const calm = (r, note) => { shape(r); assert.ok(r.level === "none" || r.level === "info", `${note || ""} -> ${r.level}: ${sig(r).join(" ")}`); return r; };
const GQL = { graphql: "query { viewer { login } }" };
const NEW_REPO = { method: "POST", path: "/user/repos" };
const MERGE = { owner: "me", repo: "a", pullNumber: 1 };
const put = (branch, repo = "a") => ({ owner: "me", repo, branch, path: "x.txt", content: "x", message: "m" });

// ----- R1: the PRESENCE of a list is enforced apart from what its patterns match -----
test("R1 repos: [*] -> [] lifts the GraphQL / account-wide bans -> danger on a writing level, warn on read-only; [] -> [*] is calm", () => {
  const a = { ...FULL, repos: ["*"] }, b = { ...FULL, repos: [] };
  assert.ok(opens(a, b, "github_api", GQL), "checkCall: GraphQL was refused while the repo list had an entry");
  assert.ok(opens({ ...FULL, repos: ["*/*"] }, b, "github_api", NEW_REPO), "checkCall: an account-wide write was refused");
  assert.ok(can(a, "create_or_update_file", put("main")) && can(b, "create_or_update_file", put("main")), "the repositories themselves were reachable before and after");
  const r = is(save(a, b), "danger", ["repos:danger"]);
  assert.match(text(r), /^Repo list emptied \(it was \*\): GraphQL, account-wide API writes/);
  is(save({ ...FULL, repos: ["*/*"] }, b), "danger", ["repos:danger"]);
  const ro = is(save({ tier: "read-only", repos: ["*"] }, { tier: "read-only", repos: [] }), "warn", ["repos:warn"]);
  assert.match(text(ro), /^Repo list emptied/);
  // the other way adds those bans
  assert.ok(!opens(b, a, "github_api", GQL) && !opens(b, a, "create_or_update_file", put("main")));
  calm(save(b, a), "[] -> [*]");
  is(save(b, a), "none", []);
});
test("R1 repos: me/a -> */*/* does not say EVERY repository (it matches none); me/a -> */* does; */* -> me/a is calm", () => {
  const a = { ...FULL, repos: ["me/a"] };
  const none = { ...FULL, repos: ["*/*/*"] }, all = { ...FULL, repos: ["*/*"] };
  assert.ok(!can(none, "create_or_update_file", put("main")) && !can(none, "create_or_update_file", put("main", "b")), "checkCall: */*/* matches no owner/repo");
  const r = is(save(a, none), "warn", ["repos:warn"]);
  assert.equal(text(r), "Repositories added: */*/*");
  assert.ok(!r.items.some((i) => /EVERY/.test(i.text)));
  assert.ok(opens(a, all, "create_or_update_file", put("main", "b")), "checkCall: */* reaches another repository");
  const r2 = is(save(a, all), "danger", ["repos:danger"]);
  assert.equal(text(r2), "Can WRITE to EVERY repository the server reaches (repo list: */*)");
  assert.ok(!opens(all, a, "create_or_update_file", put("main", "b")));
  is(save(all, a), "none", []);
});
test("R1 repos: an entry an old pattern covers is not new (me/* -> me/*, me/a; case only); a real new one is", () => {
  const a = { ...FULL, repos: ["me/*"] };
  assert.ok(!opens(a, { ...FULL, repos: ["me/*", "me/a"] }, "create_or_update_file", put("main")));
  is(save(a, { ...FULL, repos: ["me/*", "me/a"] }), "none", []);
  is(save(a, { ...FULL, repos: ["ME/*"] }), "none", [], "glob() has the i flag");
  is(save(a, { ...FULL, repos: ["me/a"] }), "none", [], "narrowed to one repository");
  assert.ok(opens(a, { ...FULL, repos: ["me/*", "you/b"] }, "create_or_update_file", { ...put("main", "b"), owner: "you" }));
  const r = is(save(a, { ...FULL, repos: ["me/*", "you/b"] }), "warn", ["repos:warn"]);
  assert.equal(text(r), "Repositories added: you/b");
  // widening a pattern is new as well
  assert.ok(opens({ ...FULL, repos: ["me/a"] }, a, "create_or_update_file", put("main", "b")));
  is(save({ ...FULL, repos: ["me/a"] }, a), "warn", ["repos:warn"]);
});
test("R1 write_branches: [*] -> [] lifts the merge / raw-write / gh-write bans -> danger; [] -> [*] is calm", () => {
  const a = { ...FULL, write_branches: ["*"] }, b = { ...FULL, write_branches: [] };
  assert.ok(opens(a, b, "merge_pull_request", MERGE), "checkCall: a merge was refused while the list had an entry");
  assert.ok(opens(a, b, "github_api", NEW_REPO), "checkCall: a raw API write was refused");
  assert.ok(can(a, "create_or_update_file", put("main")), "main itself was writable already");
  const r = is(save(a, b), "danger", ["write_branches:danger"]);
  assert.match(text(r), /^Write-branch list emptied \(it was \*\): merges, raw API writes, gh writes/);
  is(save({ tier: "read-only", write_branches: ["*"] }, { tier: "read-only", write_branches: [] }), "info", ["write_branches:info"]);
  assert.ok(!opens(b, a, "merge_pull_request", MERGE) && !opens(b, a, "create_or_update_file", put("main")));
  is(save(b, a), "none", []);
});
test("R1 write_branches: */* -> * adds main -> danger; * -> */* is calm", () => {
  const a = { ...FULL, write_branches: ["*/*"] }, b = { ...FULL, write_branches: ["*"] };
  assert.ok(opens(a, b, "create_or_update_file", put("main")), "checkCall: */* does not match main, * does");
  assert.ok(!can(b, "merge_pull_request", MERGE), "the merge ban stays: the list still has an entry");
  const r = is(save(a, b), "danger", ["write_branches:danger"]);
  assert.equal(text(r), "Can write to ANY branch, including main (write branches: *)");
  assert.match(r.items[0].why, /stay refused while the list has an entry/);
  assert.ok(!opens(b, a, "create_or_update_file", put("main")) && !opens(b, a, "create_or_update_file", put("feat/x")));
  is(save(b, a), "none", []);
});
test("R1 write_branches: feat/* -> feat/x (and case only) is a narrowing -> none; feat/x -> feat/* is a widening -> warn", () => {
  const wide = { ...FULL, write_branches: ["feat/*"] }, one = { ...FULL, write_branches: ["feat/x"] };
  assert.ok(!opens(wide, one, "create_or_update_file", put("feat/x")) && !opens(wide, one, "create_or_update_file", put("feat/y")));
  is(save(wide, one), "none", []);
  is(save(wide, { ...FULL, write_branches: ["FEAT/*", "feat/x"] }), "none", []);
  assert.ok(opens(one, wide, "create_or_update_file", put("feat/y")));
  const r = is(save(one, wide), "warn", ["write_branches:warn"]);
  assert.equal(text(r), "Write branches added: feat/*");
});
test("R1 api_rules: GraphQL paths are query / mutation: '* /*' -> '* *' (or -> empty) opens GraphQL -> danger; back is calm", () => {
  const a = { ...FULL, api_rules: ["* /*"] }, star = { ...FULL, api_rules: ["* *"] }, empty = { ...FULL, api_rules: [] };
  assert.ok(can(a, "github_api", { path: "/user" }), "every REST path was allowed");
  assert.ok(opens(a, star, "github_api", GQL), "checkCall: '* /*' does not match the GraphQL path");
  assert.ok(opens(a, empty, "github_api", GQL));
  const r = is(save(a, star), "danger", ["api_rules:danger"]);
  assert.equal(text(r), "Raw REST / GraphQL calls no longer limited (API rule * *)");
  is(save(a, empty), "danger", ["api_rules:danger"]);
  is(save({ tier: "read-only", api_rules: ["* /*"] }, { tier: "read-only", api_rules: ["* *"] }), "warn", ["api_rules:warn"]);
  assert.ok(!opens(star, a, "github_api", GQL) && !opens(empty, a, "github_api", { path: "/user" }));
  is(save(star, a), "none", []);
  is(save(empty, a), "none", []);
});
test("R1 api_rules: a GraphQL rule added is new; a rule an old one covers is not; '* *' and empty are enforced alike", () => {
  const a = { ...FULL, api_rules: ["GET /repos/*"] };
  const q = { ...FULL, api_rules: ["GET /repos/*", "GRAPHQL query"] };
  assert.ok(opens(a, q, "github_api", GQL));
  const r = is(save(a, q), "warn", ["api_rules:warn"]);
  assert.equal(text(r), "API rules added: GRAPHQL query");
  const cov = { ...FULL, api_rules: ["GET /repos/*", "get /repos/me/a/releases"] };
  assert.ok(!opens(a, cov, "github_api", { path: "/repos/me/a/releases" }));
  is(save(a, cov), "none", []);
  is(save(q, a), "none", []);
  // the only test of the list's presence is "p.api_rules.length && !apiRuleMatches(...)": '* *' = no rules
  const star = { ...FULL, api_rules: ["* *"] }, empty = { ...FULL, api_rules: [] };
  for (const args of [GQL, { graphql: "mutation { x }" }, NEW_REPO, { path: "/user" }, { method: "DELETE", path: "/repos/me/a" }]) {
    assert.equal(can(star, "github_api", args), can(empty, "github_api", args), JSON.stringify(args));
  }
  is(save(star, empty), "none", []);
  is(save(empty, star), "none", []);
  // a rule that does not parse matches nothing: the list still limits
  assert.ok(!can({ ...FULL, api_rules: ["GET"] }, "github_api", { path: "/user" }));
  is(save({ ...FULL, api_rules: ["GET"] }, empty), "danger", ["api_rules:danger"]);
});

// ----- R2: "all" -> names is not a plain narrowing -----
// runner/extra-tokens.mjs accessOf, ported line by line (the source lines are checked below)
const accessOf = (header, readOnly, r, write) => {
  const a = header === "*" ? "*" : header === "-" ? [] : header.split(",");
  let level;
  if (a === "*") {
    if (r.use === "off") return { problem: "only listed" };
    level = r.use === "read" ? "read" : "full";
  } else {
    if (!a.includes(r.name)) return { problem: "may not use" };
    level = "full";
  }
  if (readOnly) level = "read";
  if (write && level === "read") return { problem: "read-only" };
  return { level };
};
const tokenOpens = (a, b, tok, write) => {
  const pa = normalizeProfile(a), pb = normalizeProfile(b);
  return !!accessOf(extraTokensHeader(pa), pa.tier === "read-only", tok, write).problem && !accessOf(extraTokensHeader(pb), pb.tier === "read-only", tok, write).problem;
};
const RW = { tier: "read-write" };
const LISTED = { name: "a", use: "off" }, READ = { name: "a", use: "read" };
test("R2: the runner lines this section ports are still there", () => {
  const src = readFileSync(new URL("../../runner/extra-tokens.mjs", import.meta.url), "utf8");
  for (const line of ['if (a === "*") {', 'if (r.use === "off") return { problem:', 'level = r.use === "read" ? "read" : "full";', 'level = "full";', 'if (readOnlyNow()) level = "read";',
    'if (write && level === "read") return { problem:']) assert.ok(src.includes(line), line);
});
test("R2 extra_tokens: all -> [a] on a writing level frees an 'only listed' / read-only token -> warn; [a] -> all warns as before; [a, b] -> [a] is calm", () => {
  const all = { ...RW, extra_tokens: "all" }, one = { ...RW, extra_tokens: ["a"] };
  assert.equal(extraTokensHeader(normalizeProfile(all)), "*");
  assert.equal(extraTokensHeader(normalizeProfile(one)), "a");
  assert.ok(tokenOpens(all, one, LISTED, false), "accessOf: a token of class 'only listed' is refused under * and usable when named");
  assert.ok(tokenOpens(all, one, READ, true), "accessOf: a read-only token may write when named");
  const r = is(save(all, one), "warn", ["extra_tokens:warn"]);
  assert.equal(text(r), 'Extra token(s) now named: a: a named token is used even if its class is "only listed", and with write access even if its class is read-only');
  is(save(RW, one), "warn", ["extra_tokens:warn"], "default at a writing level is * too");
  // on read-only the named token is still freed for reads
  assert.ok(tokenOpens({ tier: "read-only", extra_tokens: "all" }, { tier: "read-only", extra_tokens: ["a"] }, LISTED, false));
  const ro = is(save({ tier: "read-only", extra_tokens: "all" }, { tier: "read-only", extra_tokens: ["a"] }), "warn", ["extra_tokens:warn"]);
  assert.match(text(ro), /\(read access\)$/);
  // narrowing: a shorter list, and names -> none
  const two = { ...RW, extra_tokens: ["a", "b"] };
  assert.ok(!tokenOpens(two, one, LISTED, true) && !tokenOpens(two, one, { name: "b", use: "full" }, true));
  is(save(two, one), "none", []);
  is(save(one, { ...RW, extra_tokens: "none" }), "none", []);
  is(save(all, { ...RW, extra_tokens: "none" }), "none", []);
});
test("R2 token_access: default -> [a] on a writing level -> warn; default -> [main] and a shorter list are calm", () => {
  const d = { ...RW, token_access: "default" }, one = { ...RW, token_access: ["a"] };
  assert.equal(extraTokensHeader(normalizeProfile(d)), "*");
  assert.equal(extraTokensHeader(normalizeProfile(one)), "a");
  assert.ok(tokenOpens(d, one, LISTED, false) && tokenOpens(d, one, READ, true));
  const r = is(save(d, one), "warn", ["token_access:warn"]);
  assert.match(text(r), /^Extra token\(s\) now named: a: /);
  // [main] names no extra token: header "-"
  assert.equal(extraTokensHeader(normalizeProfile({ ...RW, token_access: ["main"] })), "-");
  assert.ok(!tokenOpens(d, { ...RW, token_access: ["main"] }, LISTED, false));
  is(save(d, { ...RW, token_access: ["main"] }), "none", []);
  assert.ok(!tokenOpens({ ...RW, token_access: ["main", "a"] }, one, LISTED, true));
  is(save({ ...RW, token_access: ["main", "a"] }, one), "none", []);
});

// ----- R3: text is split exactly like profiles.js normalizeProfile (commas only) -----
test("R3: 'a\\nb' is ONE stored pattern: two blocked tools typed with a line break are no longer blocked -> warn; with a comma -> none", () => {
  const a = { ...FULL, deny_tools: ["get_me", "search_code"] };
  const typed = { ...FULL, deny_tools: "get_me\nsearch_code" };
  assert.deepEqual(normalizeProfile(typed).deny_tools, ["get_me\nsearch_code"], "what the server stores");
  assert.ok(opens(a, typed, "get_me", {}), "checkCall: get_me is callable again");
  const r = is(save(a, typed), "warn", ["deny_tools:warn"]);
  assert.equal(text(r), "Tools no longer blocked: get_me, search_code");
  const comma = { ...FULL, deny_tools: " get_me , search_code ,, " };
  assert.deepEqual(normalizeProfile(comma).deny_tools, ["get_me", "search_code"]);
  assert.ok(!opens(a, comma, "get_me", {}));
  is(save(a, comma), "none", []);
  // the same rule for every list field: the assessment sees the stored list
  for (const [k, v] of [["repos", "me/a\nme/b"], ["write_branches", "feat/*\nmain"], ["api_rules", "GET /repos/**\nPOST /x"], ["allow_tools", "x\nz"], ["deny_paths", ".github/**\nsecrets/**"]]) {
    const stored = normalizeProfile({ ...B, [k]: v })[k];
    assert.equal(stored.length, 1, k);
    assert.deepEqual(save(B, P({ [k]: v })), save(B, P({ [k]: stored })), k + ": text and stored list give the same answer");
  }
  // one pattern "x\nz" matches neither x nor z (the s flag only lets * cross the line break): the tool x is gone, nothing is added
  assert.ok(!opens(B, P({ allow_tools: "x\nz" }), "z", {}));
});

// ----- R4: workflow_writes is judged by anyGlob (flags "is"), not by spelling -----
const wfOk = (w, repo) => workflowsAllowedFor(normalizeProfile({ ...FULL, workflow_writes: w }), "create_or_update_file", { owner: "me", repo, branch: "main", path: ".github/workflows/x.yml" });
const wfSave = (wa, wb) => save({ ...FULL, workflow_writes: wa }, { ...FULL, workflow_writes: wb });
test("R4 workflow_writes: me/* -> me/a and Me/A -> me/a are not widenings -> none; me/a -> me/* and a lost exclusion are -> danger", () => {
  // subset
  assert.ok(wfOk("me/*", "a") && wfOk("me/a", "a") && !wfOk("me/a", "b"));
  is(wfSave("me/*", "me/a"), "none", []);
  // case only
  assert.ok(wfOk("Me/A", "a") && wfOk("me/a", "a"));
  is(wfSave("Me/A", "me/a"), "none", []);
  is(wfSave("me/a", "ME/A"), "none", []);
  // an exclusion added, an exclusion kept under a narrower inclusion, an exclusion that cannot meet the new inclusion
  is(wfSave("me/*", "me/*, !me/prod"), "none", []);
  is(wfSave(["me/*", "!me/prod"], ["me/a", "!me/prod"]), "none", []);
  assert.ok(!wfOk(["me/a"], "prod"));
  is(wfSave("on, !me/prod", "me/a"), "none", []);
  is(wfSave(["me/*", "!me/pr*"], ["me/a"]), "none", [], "me/a does not match the old exclusion me/pr*");
  // real widenings
  assert.ok(!wfOk("me/a", "b") && wfOk("me/*", "b"));
  const r = is(wfSave("me/a", "me/*"), "danger", ["workflow_writes:danger"]);
  assert.match(text(r), /^Workflow-file writes ON \(me\/\*\): /);
  assert.ok(!wfOk(["me/*", "!me/prod"], "prod") && wfOk("me/*", "prod"));
  is(wfSave(["me/*", "!me/prod"], "me/*"), "danger", ["workflow_writes:danger"]);
  is(wfSave(["me/*", "!me/prod"], ["me/prod"]), "danger", ["workflow_writes:danger"], "the new inclusion is the old exclusion");
  is(wfSave(["me/*", "!me/pr*"], ["me/p*"]), "danger", ["workflow_writes:danger"], "two patterns: no proof, so it warns");
  is(wfSave("me/a", "on, !me/prod"), "danger", ["workflow_writes:danger"]);
  is(wfSave("off", "me/a"), "danger", ["workflow_writes:danger"]);
});

// ----- R5: full_app - what can run, not the configured ceiling alone -----
const cat = [...fullAppCatalog().values()];
const TOP = cat.find((c) => c.risk === 5);
const runs = (policy, c) => policyProblem(parseFullAppPolicy(policy), c) === null;
const faSave = (a, b) => save({ ...FULL, full_app: a }, { ...FULL, full_app: b });
test("R5 full_app: '4 -*' -> '5 -*' frees nothing -> no warn / danger; '5 -*' -> '5' frees critical commands -> danger; back is calm", () => {
  assert.ok(TOP, "the catalog has a risk-5 command");
  assert.ok(!cat.some((c) => runs("5 -*", c)), "policyProblem: with the deny pattern * no command runs at any level");
  assert.ok(!runs("4 -*", TOP) && !runs("5 -*", TOP));
  const r = calm(faSave("4 -*", "5 -*"));
  assert.deepEqual(sig(r), ["full_app:info"]);
  assert.equal(text(r), "App commands risk 4 -> 5: no command can run while the deny pattern * is set");
  const on = is(faSave("off", "5 -*"), "warn", ["full_app:warn"]);
  assert.match(text(on), /^App commands switched on, up to risk 5 .*deny pattern \* blocks every command/);
  // removing the broad deny at risk 5
  assert.ok(runs("5", TOP), "policyProblem: the risk-5 command runs once the deny is gone");
  const d = is(faSave("5 -*", "5"), "danger", ["full_app:danger", "full_app:danger"]);
  assert.match(text(d, 0), /^App commands up to risk 5: /);
  assert.equal(text(d, 1), "App commands: deny pattern(s) removed: * (at risk 5: critical commands may run again)");
  // any deny removed at risk 5 is red, below risk 5 it stays a warning
  const del = cat.find((c) => c.risk === 5 && /^delete-/.test(c.name.split("/").pop()));
  if (del) assert.ok(!runs("5 -delete-*", del) && runs("5", del), del.name);
  is(faSave("5 -delete-*", "5"), "danger", ["full_app:danger"]);
  is(faSave("4 -delete-*", "4"), "warn", ["full_app:warn"]);
  // narrowing: a deny added, the level lowered, a covered deny dropped
  is(faSave("5", "5 -*"), "none", []);
  is(faSave("5 -*", "4 -*"), "none", []);
  is(faSave("5 -delete-* -*", "5 -*"), "none", [], "* covers delete-*");
  is(faSave("5 -delete-* -delete-a-repository", "5 -delete-*"), "none", [], "delete-* covers delete-a-repository");
  is(faSave("4 -*", "5 -* tokens"), "danger", ["full_app:info", "full_app:danger"], "credentials stay red");
});

// ----- R6: token_choice user -> reserve is not surely narrower -----
test("R6 token_choice: user -> reserve -> warn (and reserve -> user as before); auto -> a pin is calm", () => {
  const src = readFileSync(new URL("../../runner/token-choice.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("if (given === undefined || given === null) return { choice: p };"), "a pinned connection always runs as its pin");
  const r = is(save(P({ token_choice: "user" }), P({ token_choice: "reserve" })), "warn", ["token_choice:warn"]);
  assert.equal(text(r), "GitHub identity user -> reserve: it always acts as the reserve app / token");
  is(save(P({ token_choice: "reserve" }), P({ token_choice: "user" })), "warn", ["token_choice:warn"]);
  // auto lets the caller choose either identity, so a pin only takes a choice away
  is(save(P({ token_choice: "auto" }), P({ token_choice: "reserve" })), "none", []);
  is(save(P({ token_choice: "auto" }), P({ token_choice: "user" })), "none", []);
  is(save(P({ token_choice: "reserve" }), P({ token_choice: "bot" })), "none", [], "the same pin by another name");
});

// ----- R7: an end date without a zone is read as the Worker reads it (UTC), whatever the zone of the page -----
const inZone = (tz, fn) => {
  const old = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
};
test("R7 expires_at without a zone: the same answer in Los Angeles, Kolkata and UTC, and it is the Worker's answer", () => {
  const ctx = { now: "2026-12-16T02:00:00Z" };
  const a = P({ expires_at: "2026-12-16T00:00:00" }), b = P({ expires_at: "2026-12-16T08:00:00.000Z" });
  // the Worker (its zone is UTC): checkCall refuses a as expired at that moment, and allows b
  inZone("UTC", () => {
    assert.equal(checkCall(normalizeProfile({ ...FULL, expires_at: a.expires_at }), "get_me", {}, AT).code, "connection_expired");
    assert.ok(checkCall(normalizeProfile({ ...FULL, expires_at: b.expires_at }), "get_me", {}, AT).ok);
  });
  const answers = ["America/Los_Angeles", "Asia/Kolkata", "UTC"].map((tz) => inZone(tz, () => {
    assert.equal(new Date(Date.UTC(2026, 11, 16, 12)).getHours(), tz === "UTC" ? 12 : tz === "Asia/Kolkata" ? 17 : 4, "the zone is really in force: " + tz);
    const r = is(save(a, b, ctx), "warn", ["expires_at:warn"], tz);
    assert.equal(text(r), "Expired connection works again until 2026-12-16T08:00:00.000Z", tz);
    // the other way: a live connection gets a zone-less date that is past in UTC -> it stops (info), no warning
    const back = is(save(b, a, ctx), "info", ["expires_at:info"], tz);
    assert.match(text(back), /^End date is already past/);
    // zone-less and zoned spellings of one moment are the same date -> none
    is(save(P({ expires_at: "2026-12-20T10:00" }), P({ expires_at: "2026-12-20T10:00:00Z" }), ctx), "none", [], tz);
    is(save(P({ expires_at: "2026-12-20 10:00:00" }), P({ expires_at: "2026-12-20T11:00:00+01:00" }), ctx), "none", [], tz);
    is(save(P({ expires_at: "Dec 20 2026 10:00" }), P({ expires_at: "2026-12-20T10:00:00Z" }), ctx), "none", [], tz);
    is(save(P({ expires_at: "2026-12-20" }), P({ expires_at: "2026-12-20T00:00:00Z" }), ctx), "none", [], tz);
    // a zone-less ctx.now is read the same way
    is(save(a, b, { now: "2026-12-16T02:00:00" }), "warn", ["expires_at:warn"], tz);
    // later / earlier by one hour, zone-less on both sides
    is(save(P({ expires_at: "2026-12-20T10:00" }), P({ expires_at: "2026-12-20T11:00" }), ctx), "warn", ["expires_at:warn"], tz);
    is(save(P({ expires_at: "2026-12-20T11:00" }), P({ expires_at: "2026-12-20T10:00" }), ctx), "none", [], tz);
    return JSON.stringify(save(a, b, ctx));
  }));
  assert.equal(new Set(answers).size, 1, "one answer in every zone");
});

// ----- R9: long lists -----
test("R9: two lists of 20000 entries are compared with Sets (fast), the output keeps the order of the list", () => {
  const big = Array.from({ length: 20000 }, (_, i) => `me/r${i}`);
  const t0 = performance.now();
  const r = is(save({ ...FULL, repos: big }, { ...FULL, repos: ["zz/new2", ...big.slice().reverse(), "aa/new1"] }), "warn", ["repos:warn"]);
  const ms = performance.now() - t0;
  assert.equal(text(r), "Repositories added: zz/new2, aa/new1");
  assert.ok(ms < 2000, `took ${Math.round(ms)} ms`);
  is(save({ ...FULL, repos: big }, { ...FULL, repos: big.slice().reverse() }), "none", []);
  // doubles count once
  is(save({ ...FULL, repos: ["me/a", "me/a"] }, { ...FULL, repos: ["me/a"] }), "none", []);
  // a hostile pattern (many stars) is not tried as a regular expression: it just counts as new
  const stars = "a*".repeat(40) + "b";
  const t1 = performance.now();
  is(save({ ...FULL, repos: [stars] }, { ...FULL, repos: [stars, "a".repeat(190) + "/c"] }), "warn", ["repos:warn"]);
  assert.ok(performance.now() - t1 < 1000);
});

// ----- R10: the reset really lists what the stored settings were holding back -----
test("R10 connection.reset: the items are the save items of 'stored -> server default', each with its text", () => {
  const stored = { tier: "read-write", repos: ["*"], write_branches: ["*"], api_rules: ["* /*"], extra_tokens: ["a"], token_choice: "reserve", full_app: "5 -*", workflow_writes: ["me/a"] };
  const r = is(assessChange("connection.reset", stored, null, { tiers, defaultTier: "read-write" }), "danger",
    ["reset:warn", "repos:danger", "write_branches:danger", "api_rules:danger", "extra_tokens:warn", "token_choice:warn"]);
  assert.match(text(r, 0), /^Reset: its stored settings are removed and it gets the server default \(level read-write\)/);
  assert.match(text(r, 1), /^Repo list emptied \(it was \*\)/);
  assert.match(text(r, 2), /^Write-branch list emptied \(it was \*\)/);
  assert.equal(text(r, 3), "Raw REST / GraphQL calls no longer limited (API rules empty)");
  assert.equal(text(r, 4), "May use EVERY extra token (other accounts' tokens too)");
  assert.match(text(r, 5), /^GitHub identity no longer pinned \(reserve -> auto\)/);
  // every item of the reset after the first is exactly the save item
  const viaSave = assessChange("connection.save", stored, { tier: "read-write" }, { tiers });
  assert.deepEqual(r.items.slice(1), viaSave.items);
  assert.ok(r.items.length > 1 && r.items.every((i) => i.text && i.why));
  // row 94 again, now with the repo item's text and field asserted
  const r94 = assessChange("connection.reset", B, undefined, { tiers, defaultTier: "read-only" });
  const repo = r94.items.find((i) => i.field === "repos");
  assert.deepEqual(repo, { field: "repos", text: "Can READ every repository the server reaches (repo list empty)", why: "An empty repo list means no repository limit.", level: "warn" });
  assert.deepEqual(r94.items.slice(1), assessChange("connection.save", B, { tier: "read-only" }, { tiers }).items);
});

// ---------- re-review gaOA01 2026-12-16 (handoff/agents/gaOA01/2026-12-16-phase2-rereview.md), items 1 - 6 ----------
// Same method as above: the enforcement code is asked first, then assessChange.
const stored = (p) => normalizeProfile(normalizeProfile(p)); // what a save stores, as the next call reads it (profileFor)

test("RR1 expires_at: a stored text that is no date blocks every call; clearing it is a revival -> danger; keeping it blocked is calm", () => {
  const bad = { ...FULL, expires_at: "soon" };
  assert.equal(normalizeProfile(bad).expires_at, "soon", "normalizeProfile keeps the text");
  assert.equal(checkCall(normalizeProfile(bad), "get_me", {}, AT).code, "connection_expired", "checkCall: NaN > now is false");
  assert.ok(opens(bad, { ...FULL, expires_at: null }, "get_me", {}));
  const r = is(save(bad, { ...FULL, expires_at: null }, NOW), "danger", ["expires_at:danger"]);
  assert.equal(text(r), 'Blocked connection works again: its stored end date "soon" was not a date, so every call was refused; now it never expires');
  is(save(bad, { ...FULL, expires_at: "" }), "danger", ["expires_at:danger"], "the form sends an empty value; no ctx.now");
  is(save(bad, { ...FULL }), "danger", ["expires_at:danger"], "key missing");
  // an unrelated save from the form (the date field shows empty) is the same revival, next to the other item
  is(save(P({ expires_at: "soon" }), P({ expires_at: null, calls_per_minute: 5 }), NOW), "danger", ["expires_at:danger"]);
  // a real later date revives it too
  assert.ok(opens(bad, { ...FULL, expires_at: "2026-12-20T00:00:00Z" }, "get_me", {}));
  const r2 = is(save(bad, { ...FULL, expires_at: "2026-12-20T00:00:00Z" }, NOW), "danger", ["expires_at:danger"]);
  assert.match(text(r2), /; new end date 2026-12-20T00:00:00Z$/);
  // still blocked: the same text (the server answers 400 for it, the stored state stays), or a date already past
  is(save(bad, bad, NOW), "none", []);
  assert.ok(!opens(bad, { ...FULL, expires_at: "2026-12-01T00:00:00Z" }, "get_me", {}));
  is(save(bad, { ...FULL, expires_at: "2026-12-01T00:00:00Z" }, NOW), "none", []);
  // the other way cannot be saved (400), so nothing is said; a blocked row that only gets wider settings gets the closing note
  is(save({ ...FULL, expires_at: null }, bad, NOW), "none", []);
  is(save({ tier: "read-write", repos: ["me/a"], expires_at: "soon" }, { tier: "read-write", repos: [], expires_at: "soon" }, NOW), "danger", ["repos:danger", "enabled:info"]);
  // reset removes the text as well
  const rs = assessChange("connection.reset", { tier: "read-only", expires_at: "soon" }, null, { tiers, defaultTier: "read-only" });
  is(rs, "danger", ["reset:warn", "expires_at:danger"]);
});

test("RR2 extra_tokens: a repeated mode word is stored as one word and READ BACK as the mode ('all, all' = all)", () => {
  const from = { ...RW, extra_tokens: ["a", "all"] }; // a token a and a token named all
  const to = { ...RW, extra_tokens: "all, all" };
  assert.deepEqual(normalizeProfile(to).extra_tokens, ["all"], "what the save stores");
  assert.equal(stored(to).extra_tokens, "all", "what the next call reads");
  assert.equal(extraTokensHeader(stored(from)), "a,all");
  assert.equal(extraTokensHeader(stored(to)), "*", "the runner gets every extra token");
  const r = is(save(from, to), "warn", ["extra_tokens:warn"]);
  assert.equal(text(r), "May use EVERY extra token (other accounts' tokens too)");
  is(save({ ...RW, extra_tokens: "none" }, { ...RW, extra_tokens: ["on", "on"] }), "warn", ["extra_tokens:warn"], "on, on = all");
  is(save({ tier: "read-only", extra_tokens: ["a"] }, { tier: "read-only", extra_tokens: "yes yes" }), "warn", ["extra_tokens:warn"]);
  // the same value by another spelling, and the narrowing direction
  is(save({ ...RW, extra_tokens: "all" }, to), "none", []);
  for (const v of ["none, none", "off off", "no,no"]) {
    assert.equal(extraTokensHeader(stored({ ...RW, extra_tokens: v })), "-", v);
    is(save({ ...RW, extra_tokens: "all" }, { ...RW, extra_tokens: v }), "none", [], v);
    is(save({ ...RW, extra_tokens: "none" }, { ...RW, extra_tokens: v }), "none", [], v);
  }
  // "default, default" reads back as default: on a writing level that is every token again
  assert.equal(extraTokensHeader(stored({ ...RW, extra_tokens: "default default" })), "*");
  is(save({ ...RW, extra_tokens: "none" }, { ...RW, extra_tokens: "default default" }), "warn", ["extra_tokens:warn"]);
  // every spelling: the header of the value read back decides whether "all" is reached
  for (const v of ["all all", "on,on", "yes yes", "a a", "all a", "none none", "default default", "a, b, a", "off off"]) {
    const h = extraTokensHeader(stored({ ...RW, extra_tokens: v }));
    const res = save({ ...RW, extra_tokens: "none" }, { ...RW, extra_tokens: v });
    assert.equal(res.items.some((i) => /^May use EVERY extra token/.test(i.text)), h === "*", v + " -> " + h);
    assert.equal(res.level === "none", h === "-", v + " -> " + h);
  }
});

test("RR3 deny_paths: more than 200 stored entries (doubles count) make the runner refuse every write; dropping doubles lifts that -> warn", () => {
  const many = Array.from({ length: 201 }, () => ".github/**");
  const a = { ...FULL, deny_paths: many }, b = { ...FULL, deny_paths: [".github/**"] };
  assert.equal(normalizeProfile(a).deny_paths.length, 201, "the stored list keeps doubles");
  const seen = (p) => parseDenyPaths(denyPathsHeader(normalizeProfile(p)));
  assert.deepEqual(seen(a), [DENY_ALL], "runner: over the limit = unreadable = deny all");
  assert.ok(deniedBy(seen(a), "README.md"), "every write is refused");
  assert.deepEqual(seen(b), [".github/**"]);
  assert.equal(deniedBy(seen(b), "README.md"), null, "README.md can be written again");
  const r = is(save(a, b), "warn", ["deny_paths:warn"]);
  assert.match(text(r), /^Protected paths: the list is back under the runner's limit \(200 entries, 500 characters each\), so the runner no longer refuses every write$/);
  is(save({ tier: "read-only", deny_paths: many }, { tier: "read-only", deny_paths: [".github/**"] }), "info", ["deny_paths:info"]);
  // exactly 200 is under the limit; 201 distinct entries cut to 200 also lifts it (and names the removed one)
  assert.deepEqual(seen({ ...FULL, deny_paths: many.slice(0, 200) }).length, 200);
  is(save({ ...FULL, deny_paths: many.slice(0, 200) }, b), "none", []);
  const distinct = Array.from({ length: 201 }, (_, i) => `d${i}/**`);
  is(save({ ...FULL, deny_paths: distinct }, { ...FULL, deny_paths: distinct.slice(0, 200) }), "warn", ["deny_paths:warn", "deny_paths:warn"]);
  // one entry over 500 characters does the same
  const long = "x".repeat(501);
  assert.deepEqual(seen({ ...FULL, deny_paths: [long] }), [DENY_ALL]);
  is(save({ ...FULL, deny_paths: [long, "a"] }, { ...FULL, deny_paths: ["x".repeat(500), "a"] }), "warn", ["deny_paths:warn", "deny_paths:warn"]);
  // the other way stops writes: info only
  assert.ok(deniedBy(seen(a), "README.md") && !deniedBy(seen(b), "README.md"));
  const back = calm(save(b, a));
  assert.deepEqual(sig(back), ["deny_paths:info"]);
  assert.match(text(back), /the runner will refuse every write of this connection$/);
  is(save(a, a), "none", []);
  // typed as text, counted like the stored list
  is(save({ ...FULL, deny_paths: many.join(",") }, b), "warn", ["deny_paths:warn"]);
});

test("RR4 repos order: App commands get the first 200 distinct owners; a reorder that changes them -> warn while App commands can run", () => {
  const owners = Array.from({ length: 201 }, (_, i) => `o${i}/r`); // o0 .. o200
  const moved = [owners[200], ...owners.slice(0, 200)]; // the same set, o200 first
  assert.deepEqual([...new Set(moved)].sort(), [...new Set(owners)].sort(), "the same repositories");
  const oa = ownersOfRepos(normalizeProfile({ repos: owners }).repos), ob = ownersOfRepos(normalizeProfile({ repos: moved }).repos);
  assert.equal(oa.length, 200);
  assert.ok(!accountVisible(oa, "o200") && accountVisible(ob, "o200"), "full-app.js: the account o200 becomes visible");
  assert.ok(accountVisible(oa, "o199") && !accountVisible(ob, "o199"), "and o199 drops out");
  const on = { ...FULL, full_app: "3" };
  const r = is(save({ ...on, repos: owners }, { ...on, repos: moved }, { fullAppOn: true }), "warn", ["repos:warn"]);
  assert.equal(text(r), "App commands: installations of o200 become visible and usable");
  is(save({ ...on, repos: owners }, { ...on, repos: moved }), "warn", ["repos:warn"], "server switch unknown: not taken as off");
  // not asked while App commands cannot run: server switch off, or no level on the connection
  is(save({ ...on, repos: owners }, { ...on, repos: moved }, { fullAppOn: false }), "none", []);
  is(save({ ...FULL, repos: owners }, { ...FULL, repos: moved }, { fullAppOn: true }), "none", []);
  // a reorder inside the first 200, a reorder of a short list, and dropping owners: the owner set only shrinks or stays
  const inside = [owners[5], ...owners.slice(0, 5), ...owners.slice(6)];
  assert.deepEqual([...ownersOfRepos(inside)].sort(), [...oa].sort());
  is(save({ ...on, repos: owners }, { ...on, repos: inside }, { fullAppOn: true }), "none", []);
  is(save({ ...on, repos: ["a/x", "b/y"] }, { ...on, repos: ["b/y", "a/x"] }, { fullAppOn: true }), "none", []);
  is(save({ ...on, repos: owners }, { ...on, repos: owners.slice(0, 150) }, { fullAppOn: true }), "none", []);
  // a removed entry lets the 201st owner in
  const cut = owners.filter((_, i) => i !== 3);
  assert.ok(accountVisible(ownersOfRepos(cut), "o200"));
  const rc = is(save({ ...on, repos: owners }, { ...on, repos: cut }, { fullAppOn: true }), "warn", ["repos:warn"]);
  assert.match(text(rc), /^App commands: installations of o200 become visible/);
  // an owner can be new although the repository entry is covered: "*a" covers me/a, the owner pattern *a does not match me
  assert.ok(!accountVisible(ownersOfRepos(["*a"]), "me") && accountVisible(ownersOfRepos(["me/a"]), "me"));
  is(save({ ...on, repos: ["*a"] }, { ...on, repos: ["me/a"] }, { fullAppOn: true }), "warn", ["repos:warn"]);
  is(save({ ...on, repos: ["me/a"] }, { ...on, repos: ["ME/a"] }, { fullAppOn: true }), "none", [], "owners are compared without case");
  // an added repository names its owner once, in the item that was there before
  const add = is(save({ ...on, repos: ["me/a"] }, { ...on, repos: ["me/a", "you/b"] }, { fullAppOn: true }), "warn", ["repos:warn"]);
  assert.equal(text(add), "Repositories added: you/b");
});

test("RR5 expires_at, legacy spelling without a zone: the Worker's (UTC) reading in every zone, inside a skipped hour too", () => {
  // 2026-03-08 02:30 does not exist in New York (clocks jump from 02:00 to 03:00)
  const gap = "Mar 08 2026 02:30";
  const workerMs = inZone("UTC", () => Date.parse(gap));
  assert.equal(workerMs, Date.UTC(2026, 2, 8, 2, 30), "what the Worker (UTC) makes of it");
  const ctx = { now: "2026-03-08T03:00:00Z" }; // half an hour after the Worker's end of that connection
  inZone("UTC", () => assert.equal(checkCall(normalizeProfile({ ...FULL, expires_at: gap }), "get_me", {}, Date.parse(ctx.now)).code, "connection_expired"));
  const answers = ["America/New_York", "America/Los_Angeles", "Australia/Lord_Howe", "Asia/Kolkata", "UTC"].map((tz) => inZone(tz, () => {
    if (tz === "America/New_York") assert.notEqual(new Date(2026, 2, 8, 2, 30).getHours(), 2, "the hour is really skipped in this zone");
    // the same moment written with and without a zone is one date: nothing to say
    is(save(P({ expires_at: gap }), P({ expires_at: "2026-03-08T02:30:00Z" }), ctx), "none", [], tz);
    is(save(P({ expires_at: "2026-03-08T02:30:00Z" }), P({ expires_at: gap }), ctx), "none", [], tz);
    // it is expired for the Worker, so a later date is a revival; the local reading (03:30) would have missed it
    const r = is(save(P({ expires_at: gap }), P({ expires_at: "2026-03-09T00:00:00Z" }), ctx), "warn", ["expires_at:warn"], tz);
    assert.equal(text(r), "Expired connection works again until 2026-03-09T00:00:00Z", tz);
    // and 45 minutes later is "later", one minute earlier is not
    is(save(P({ expires_at: gap }), P({ expires_at: "2026-03-08T03:15:00Z" }), { now: "2026-03-08T01:00:00Z" }), "warn", ["expires_at:warn"], tz);
    is(save(P({ expires_at: gap }), P({ expires_at: "2026-03-08T02:29:00Z" }), { now: "2026-03-08T01:00:00Z" }), "none", [], tz);
    // more legacy spellings, each against the Worker's own Date.parse
    for (const s of [gap, "Mar 08 2026 02:30:15", "8 March 2026 02:30", "2026/03/08 02:30", "Sun, 08 Mar 2026 02:30:00", "Nov 01 2026 01:30", "Dec 16 2026", "Dec 16 2026 10:00 pm", "March 8, 2026"]) {
      const w = inZone("UTC", () => Date.parse(s));
      assert.ok(Number.isFinite(w), s);
      is(save(P({ expires_at: s }), P({ expires_at: new Date(w).toISOString() }), ctx), "none", [], tz + " " + s);
      const later = save(P({ expires_at: s }), P({ expires_at: new Date(w + 60000).toISOString() }), { now: 0 });
      assert.deepEqual(sig(later), ["expires_at:warn"], tz + " " + s);
    }
    // a spelling that names its zone keeps it
    for (const s of ["Mar 08 2026 02:30 EST", "Mar 08 2026 02:30 GMT+0100", "Sun, 08 Mar 2026 02:30:00 GMT", "Mar 08 2026 02:30 +0530", "Sun Mar 08 2026 02:30:00 GMT-0500 (Eastern Standard Time)"]) {
      is(save(P({ expires_at: s }), P({ expires_at: new Date(Date.parse(s)).toISOString() }), ctx), "none", [], tz + " " + s);
    }
    // ctx.now in a legacy spelling is read the same way
    is(save(P({ expires_at: gap }), P({ expires_at: "2026-03-09T00:00:00Z" }), { now: "Mar 08 2026 03:00" }), "warn", ["expires_at:warn"], tz);
    return JSON.stringify(save(P({ expires_at: gap }), P({ expires_at: "2026-03-09T00:00:00Z" }), ctx));
  }));
  assert.equal(new Set(answers).size, 1, "one answer in every zone");
});

test("RR6 workflow_writes: a lost exclusion too long to test counts as a possible overlap -> danger (never silent), quickly", () => {
  // the lost exclusion is a literal over the 200-character bound; no regular expression is run on it, so there is
  // no proof that it cannot meet the new inclusion me/a* (it cannot, but only a proof may keep the answer quiet)
  const longRepo = "me/" + "b".repeat(250);
  const t0 = performance.now();
  is(wfSave(["me/*", "!" + longRepo], ["me/a*"]), "danger", ["workflow_writes:danger"]);
  is(wfSave(["me/*", "!me/" + "a".repeat(250)], ["me/a*"]), "danger", ["workflow_writes:danger"], "this one really meets it");
  // a new inclusion over the bound is never taken as covered either
  is(wfSave(["me/*", "!me/pr*"], ["me/" + "a".repeat(250)]), "danger", ["workflow_writes:danger"]);
  assert.ok(performance.now() - t0 < 1000);
  // within the bound the proof still works, both ways round
  is(wfSave(["me/*", "!me/" + "b".repeat(150)], ["me/a*"]), "none", []);
  is(wfSave(["me/*", "!me/pr*"], ["me/" + "a".repeat(150)]), "none", []);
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
    // re-review items 1 - 5
    ["connection.save", P({ expires_at: "soon", extra_tokens: ["a", "all"], deny_paths: Array.from({ length: 201 }, () => "x") }), P({ expires_at: null, extra_tokens: "all, all", deny_paths: ["x"] }), { tiers, now: "Mar 08 2026 03:00" }],
    ["connection.save", { tier: "full", full_app: "3", repos: ["*a"], expires_at: "Mar 08 2026 02:30" }, { tier: "full", full_app: "3", repos: ["me/a"], expires_at: "2026-03-09T00:00:00Z" }, { tiers, now: "2026-03-08T03:00:00Z", fullAppOn: true }],
    // review R1 - R7
    ["connection.save", { tier: "full", repos: ["*"], write_branches: ["*/*"], api_rules: ["* /*"] }, { tier: "full", repos: [], write_branches: ["*"], api_rules: ["* *"] }, { tiers }],
    ["connection.save", P({ extra_tokens: "all", deny_tools: ["a", "b"], workflow_writes: "me/*" }), P({ extra_tokens: "a", deny_tools: "a\nb", workflow_writes: "Me/A" }), { tiers }],
    ["connection.save", P({ full_app: "5 -*", token_choice: "user", expires_at: "2026-12-16T00:00:00" }), P({ full_app: "5", token_choice: "reserve", expires_at: "2026-12-16T08:00:00.000Z" }), { tiers, now: "2026-12-16T02:00:00Z" }],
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
