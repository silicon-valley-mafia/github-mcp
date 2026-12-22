// Timed access step 3a: classic -> model translation + parity fixtures (plan sections 2 and 6).
// Classic decision (profiles.js profileFor / checkCall / filterTools) vs the translated model baseline (admit) must
// agree for every policy-pins scenario; values classic would read as "no expiry" only by accident are uncomparable.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { normalizeProfile, profileFor, checkCall, filterTools, TIERS, DEFAULT_TIER, parseIdleDays, parseTokenChoice } from "../src/profiles.js";
import { OAUTH_LABEL } from "../src/oauth.js";
import { CLASSIC_OWNED, emptyState, loadState, admit, applyTimed } from "../src/timed-access.js";
import { CLASSIC_FIELDS, COPIED_FIELDS, translateExpiry, translateRow, translateEdit } from "../src/timed-classic.js";

const ID = "aaaaaaaaaaaaaaaa", ID2 = "bbbbbbbbbbbbbbbb";
const T0 = Date.parse("2026-12-16T09:00:00.000Z");
const EXP = "2027-01-01T00:00:00Z", EXP_MS = Date.parse(EXP);
const RESTRICTED = {
  tier: "read-write", label: "Ana", repos: ["team/docs", "team/site"], write_branches: ["dev"], deny_paths: ["secret/**"],
  deny_tools: ["delete_*"], expires_at: EXP, calls_per_minute: 30, workflow_writes: "on, !me/prod", extra_tokens: "none",
  token_choice: "user", token_access: ["main"], full_app: { max_risk: 3, allow: ["perm:issues"], deny: ["delete-*"] },
  copy_needs_workflows: true, oauth_idle_days: 7, listing: "compact",
};
const deepFreeze = (o) => { if (o && typeof o === "object") { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };
const TOOLS = ["get_file_contents", "create_or_update_file", "delete_file", "delete_repository", "list_issues", "github_api", "gh_run", "full_app"];
const CALLS = [
  ["get_file_contents", { owner: "team", repo: "docs", path: "a.md" }],
  ["get_file_contents", { owner: "other", repo: "x", path: "a.md" }],
  ["create_or_update_file", { owner: "team", repo: "docs", path: "a.md", branch: "dev", content: "x", message: "m" }],
  ["create_or_update_file", { owner: "team", repo: "docs", path: "secret/k", branch: "dev", content: "x", message: "m" }],
  ["create_or_update_file", { owner: "team", repo: "docs", path: "a.md", branch: "main", content: "x", message: "m" }],
  ["delete_file", { owner: "team", repo: "docs", path: "a.md", branch: "dev", message: "m" }],
  ["delete_repository", { owner: "team", repo: "docs" }],
  ["github_api", { method: "GET", path: "/repos/team/docs" }],
  ["github_api", { method: "DELETE", path: "/repos/team/docs" }],
];
const verdict = (r) => ({ ok: r.ok, code: r.code, effect: r.effect });
const sansLabel = (p) => { const { label, expires_at, ...rest } = p; return { ...rest, expires_ms: expires_at ? Date.parse(expires_at) : null }; };

// the model baseline for one translated row (through the model's own loader: a translated row must load cleanly)
function modelBaseline(row, default_tier, id = ID) {
  const st = emptyState({ default_tier });
  st.rows[id] = row;
  const L = loadState(st);
  assert.equal(L.ok, true, JSON.stringify(L));
  const a = admit(st, id, T0);
  assert.equal(a.available, true);
  assert.equal(a.elevated, false);
  return { st, profile: a.profile };
}
// classic vs model: same permission view (label is not copied; expiry compared as an instant), same verdicts and
// tool lists at several instants around the expiry
// modelAt: a model state (re-admitted at EVERY instant) or a fixed profile
function assertParity(classicProfile, modelAt, label) {
  const at = (now) => {
    if (!modelAt || !modelAt.rows) return modelAt;
    const a = admit(modelAt, ID, now);
    assert.equal(a.available, true, label); assert.equal(a.elevated, false, label);
    return a.profile;
  };
  assert.deepEqual(sansLabel(at(T0)), sansLabel(classicProfile), label + ": permission view");
  const times = [T0, EXP_MS - 1, EXP_MS, EXP_MS + 1];
  for (const now of times) {
    const modelProfile = at(now);
    for (const [tool, args] of CALLS) {
      assert.deepEqual(verdict(checkCall(modelProfile, tool, args, now)), verdict(checkCall(classicProfile, tool, args, now)), `${label}: ${tool} ${JSON.stringify(args)} @${now}`);
    }
    const names = (p) => filterTools(p, TOOLS.map((name) => ({ name })), now).map((t) => t.name);
    assert.deepEqual(names(modelProfile), names(classicProfile), `${label}: tools/list @${now}`);
  }
}

test("3a schema: the translation's classic field list equals the model's CLASSIC_OWNED; only the label is not copied", () => {
  assert.deepEqual([...CLASSIC_FIELDS], [...CLASSIC_OWNED]);
  assert.deepEqual([...CLASSIC_FIELDS], Object.keys(normalizeProfile({})), "classic's own normalizer writes exactly these");
  assert.deepEqual(CLASSIC_FIELDS.filter((k) => !COPIED_FIELDS.includes(k)), ["label"]);
});

test("3a expiry: '' -> null, null stays null, a valid date keeps its instant, absent stays absent; wrong raw types are uncomparable", () => {
  assert.deepEqual(translateExpiry(""), { ok: true, kind: "none", value: null });
  assert.deepEqual(translateExpiry(null), { ok: true, kind: "none", value: null });
  assert.deepEqual(translateExpiry(undefined), { ok: true, kind: "absent" });
  assert.deepEqual(translateExpiry("x", { present: false }), { ok: true, kind: "absent" });
  for (const [v, iso] of [[EXP, "2027-01-01T00:00:00.000Z"], ["2027-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"], ["2027-01-01T01:00:00+01:00", "2027-01-01T00:00:00.000Z"]]) {
    const r = translateExpiry(v);
    assert.equal(r.kind, "at"); assert.equal(r.value, iso); assert.equal(Date.parse(r.value), Date.parse(v), "same instant");
  }
  for (const v of [false, 0, 1, -1, 5, true, NaN, Infinity, {}, { toString: () => EXP }, [EXP], []]) {
    assert.deepEqual(translateExpiry(v), { ok: false, uncomparable: true, field: "expires_at", reason: "bad_type" }, String(v));
  }
  for (const v of ["garbage", "2026-13-45", " ", "+999999-01-01T00:00:00Z"]) assert.equal(translateExpiry(v).reason, "bad_date", v);
});

// ---------- rows: every policy-pins scenario, classic decision vs translated baseline ----------
const ROWS = [
  ["restricted, dated row (classic save replaces the whole row)", normalizeProfile(RESTRICTED, "read-only"), "read-only"],
  ["inherited row, default read-only", undefined, "read-only"],
  ["inherited row, default full (env DEFAULT_TIER)", undefined, "full"],
  ["seeded existing key (classic one-time seed: full)", normalizeProfile({ tier: "full", label: "existing key (seeded)" }), "read-only"],
  ["stored row without a valid tier inherits the default", { repos: ["team/docs"], tier: "admin" }, "full"],
  ["stored row with no tier at all", { repos: ["team/docs"] }, "read-write"],
  ["stored unknown data (top-level grant + nested full_app member)", { ...normalizeProfile({ tier: "read-write" }), grant: { until: EXP, by: "server" }, full_app: { max_risk: 2, allow: [], deny: [], future_member: 1 } }, "read-only"],
  ["live OAuth row", normalizeProfile({ tier: "read-write", label: OAUTH_LABEL, oauth_idle_days: 0 }), "read-only"],
  ["stopped row (Stop: enabled false, everything else kept)", normalizeProfile({ ...RESTRICTED, enabled: false }), "read-only"],
  ["expiry '' (classic: never)", { ...normalizeProfile({ tier: "full" }), expires_at: "" }, "read-only"],
  ["expiry null", normalizeProfile({ tier: "full" }), "read-only"],
  ["expiry absent", { tier: "full" }, "read-only"],
  ["expiry non-canonical date", { tier: "full", expires_at: "2027-01-01T01:00:00+01:00" }, "read-only"],
  ["expiry exactly at the boundary instant", { tier: "full", expires_at: EXP }, "read-only"],
];

test("3a parity: for every policy-pins row scenario the classic decision equals the translated model baseline", () => {
  for (const [label, classicRow, def] of ROWS) {
    const data = deepFreeze({ connections: classicRow === undefined ? {} : { [ID]: structuredClone(classicRow) } });
    const classicProfile = profileFor(data, ID, { DEFAULT_TIER: def });
    const t = translateRow(data.connections[ID], ID, { default_tier: def });
    assert.equal(t.ok, true, label + " " + JSON.stringify(t));
    assert.equal(t.row.stored, classicRow !== undefined, label + ": stored vs inherited preserved");
    const { st } = modelBaseline(t.row, def);
    assertParity(classicProfile, st, label);
  }
});

test("3a rows: stored vs inherited and seed/default tier preserved; a default change moves inherited rows only", () => {
  const seeded = translateRow(normalizeProfile({ tier: "full", label: "existing key (seeded)" }), ID, { default_tier: "read-only" });
  assert.equal(seeded.row.raw_base.tier, "full");
  const notier = translateRow({ repos: ["a/b"] }, ID, { default_tier: "read-only" });
  assert.equal(own(notier.row.raw_base, "tier"), false, "no stored tier = keeps inheriting");
  const inh = translateRow(undefined, ID, { default_tier: "read-write" });
  assert.deepEqual([inh.row.stored, inh.row.raw_base], [false, null]);
  // the model then follows a default change exactly as classic profileFor does
  for (const [row, classic] of [[seeded.row, normalizeProfile({ tier: "full" })], [notier.row, { repos: ["a/b"] }], [inh.row, undefined]]) {
    const st = emptyState({ default_tier: "full" }); st.rows[ID] = row;
    assert.equal(admit(st, ID, T0).profile.tier, profileFor({ connections: classic ? { [ID]: classic } : {} }, ID, { DEFAULT_TIER: "full" }).tier);
  }
  // server-derived identity / revisions only
  for (const id of ["AAAAAAAAAAAAAAAA", "aaaa", "", 7, "__proto__"]) assert.equal(translateRow({}, id).code, "bad_id", String(id));
  for (const generation of [0, -1, 1.5, "1", NaN]) assert.equal(translateRow({}, ID, { generation }).code, "bad_revision");
  assert.equal(translateRow({}, ID, { generation: 4 }).row.generation, 4);
});

const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
test("3a rows: nothing but owned permission fields is copied - no label, opaque extensions, history, paused, OAuth or credential material", () => {
  const SENT = "SENTINEL-opaque-7f3a";
  const classic = deepFreeze({
    ...normalizeProfile({ ...RESTRICTED, label: "Ana " + SENT }), grant: { until: EXP, by: "server", note: SENT }, history: [{ profile: SENT }],
    paused: { at: EXP, ids: [ID] }, oauth: { refresh_token: "ghr_" + SENT, client_id: SENT }, token: "ghp_" + SENT,
    full_app: { max_risk: 3, allow: ["perm:issues"], deny: ["delete-*"], future_member: SENT },
  });
  const t = translateRow(classic, ID, { default_tier: "read-only" });
  assert.equal(t.ok, true);
  const text = JSON.stringify(t);
  assert.equal(text.includes("SENTINEL"), false, text);
  assert.equal(text.includes("ghp_") || text.includes("ghr_"), false);
  assert.deepEqual(Object.keys(t.row.raw_base), COPIED_FIELDS.filter((k) => k !== "label"));
  assert.equal(t.row.profile.label, "");
});

test("3a rows: a raw expires_at classic reads as 'never' only by accident (false / 0) or as expired (junk) is UNCOMPARABLE", () => {
  for (const v of [false, 0, true, 5, {}, [EXP], { toString: () => EXP }, "garbage", "2026-13-45"]) {
    const classicRow = { ...normalizeProfile({ tier: "full" }), expires_at: v };
    const t = translateRow(classicRow, ID, { default_tier: "read-only" });
    assert.equal(t.ok, false, String(v)); assert.equal(t.uncomparable, true); assert.equal(t.field, "expires_at");
    assert.equal(own(t, "row"), false, "no row is produced (never 'no expiry')");
  }
  // why: classic's own reading of these values differs from "a clean null"
  assert.equal(profileFor({ connections: { [ID]: { tier: "full", expires_at: false } } }, ID).expires_at, null, "classic: false = never (accident)");
  assert.equal(checkCall(profileFor({ connections: { [ID]: { tier: "full", expires_at: "garbage" } } }, ID), "list_issues", {}, T0).code, "connection_expired", "classic: junk = expired");
  assert.equal(translateRow(["x"], ID).uncomparable, true, "a non-object row");
});

test("3a expiry boundary: expires_at == now is expired on BOTH sides; 1 ms before is not", () => {
  const t = translateRow({ tier: "full", expires_at: EXP }, ID);
  const st = emptyState(); st.rows[ID] = t.row;
  for (const [now, code] of [[EXP_MS - 1, undefined], [EXP_MS, "connection_expired"], [EXP_MS + 1, "connection_expired"]]) {
    const classic = checkCall(profileFor({ connections: { [ID]: { tier: "full", expires_at: EXP } } }, ID), "list_issues", {}, now);
    const model = checkCall(admit(st, ID, now).profile, "list_issues", {}, now);
    assert.equal(classic.code, code); assert.equal(model.code, code);
  }
});

// ---------- edits ----------
const editAction = (edit, rid = "r-e") => ({ type: "permanent_edit", request_id: rid, id: ID, generation: 1, base_rev:1, edit });
function modelAfterEdit(classicRow, def, edit) {
  const t = translateRow(classicRow, ID, { default_tier: def });
  const st = emptyState({ default_tier: def }); st.rows[ID] = t.row;
  const r = applyTimed(st, editAction(edit), { now: T0 });
  assert.equal(r.receipt.ok, true, JSON.stringify(r.receipt));
  return r.state;
}
const SAVES = [
  ["restricted form save over a full row", normalizeProfile({ tier: "full" }), RESTRICTED],
  ["form save without a tier keeps the row's current tier (classic fallback)", normalizeProfile({ tier: "full", repos: ["a/b"] }), { repos: ["team/docs"], label: "x" }],
  ["form save without a tier on an inherited row", undefined, { repos: ["team/docs"] }],
  ["form save expires_at '' = never", normalizeProfile({ tier: "full", expires_at: EXP }), { tier: "full", expires_at: "" }],
  ["form save expires_at null", normalizeProfile({ tier: "full", expires_at: EXP }), { tier: "full", expires_at: null }],
  ["form save with a non-canonical date keeps the instant", normalizeProfile({ tier: "full" }), { tier: "full", expires_at: "2027-01-01T01:00:00+01:00" }],
  ["form save omitting fields resets them to defaults (whole replace)", normalizeProfile(RESTRICTED), { tier: "read-write" }],
  ["stop-style edit: enabled false, rest kept", normalizeProfile(RESTRICTED), { ...RESTRICTED, enabled: false }],
  ["save with client control fields and unknown data (ignored)", normalizeProfile({ tier: "read-only" }), { tier: "read-write", grant: { until: EXP }, paused: { at: EXP }, full_app: { max_risk: 2, allow: [], deny: [], future: 1 } }],
];

test("3a parity: a classic connection save (whole-profile replace) and its translated model edit give the same permission view", () => {
  for (const [label, row, profile] of SAVES) {
    for (const def of ["read-only", "full"]) {
      const data = { connections: row === undefined ? {} : { [ID]: structuredClone(row) } };
      const cur = profileFor(data, ID, { DEFAULT_TIER: def });
      const classicAfter = normalizeProfile(profile, cur.tier); // admin.js: data.connections[b.id] = normalizeProfile(p, profileFor(...).tier)
      const tr = translateEdit(deepFreeze(structuredClone(profile)), { current_tier: cur.tier });
      assert.equal(tr.ok, true, label + " " + JSON.stringify(tr));
      assert.equal(tr.edit.form, true);
      assert.equal(JSON.stringify(tr.edit).includes("future"), false, "no opaque nested member");
      assert.equal(own(tr.edit.fields, "label") || own(tr.edit.fields, "grant") || own(tr.edit.fields, "paused"), false);
      assertParity(classicAfter, modelAfterEdit(row, def, tr.edit), `${label} (default ${def})`);
    }
  }
});

test("3a partial edits: an omitted field stays omitted (never cleared); supplied fields translate like classic", () => {
  const p = translateEdit({ label: "renamed" }, { partial: true });
  assert.deepEqual(p.edit, { kind: "owned", fields: {} });
  const q = translateEdit({ repos: "team/a, team/b", expires_at: "" }, { partial: true });
  assert.deepEqual(q.edit.fields, { repos: ["team/a", "team/b"], expires_at: null });
  assert.equal(own(translateEdit({ repos: ["x/y"] }, { partial: true }).edit.fields, "expires_at"), false);
  assert.equal(own(translateEdit({ repos: ["x/y"], tier: undefined }, { partial: true }).edit.fields, "tier"), false);
  // the model applies it on top of the current row: every other field (expiry included) is kept
  const row = normalizeProfile(RESTRICTED);
  const afterSt = modelAfterEdit(row, "read-only", translateEdit({ repos: ["team/new"] }, { partial: true }).edit);
  const after = afterSt.rows[ID].profile;
  assertParity(normalizeProfile({ ...row, repos: ["team/new"] }), afterSt, "partial repos");
  assert.equal(Date.parse(after.expires_at), EXP_MS);
  // a whole-form save without a tier needs the server's current tier (never guessed)
  assert.equal(translateEdit({ repos: [] }).code, "current_tier_required");
});

test("3a edits: classic 400s stay refusals (same field, real classic validators); false / 0 / objects for expires_at are uncomparable", () => {
  for (const [profile, field] of [[{ tier: "admin" }, "tier"], [{ expires_at: "garbage" }, "expires_at"], [{ expires_at: "2026-13-45" }, "expires_at"],
    [{ oauth_idle_days: "soon" }, "oauth_idle_days"], [{ workflow_writes: "on, me/x" }, "workflow_writes"], [{ extra_tokens: ["BAD NAME!"] }, "extra_tokens"],
    [{ token_choice: "nope" }, "token_choice"], [{ token_access: ["main", "none"] }, "token_access"], [{ token_access: ["reserve"], token_choice: "user" }, "token_choice"],
    [{ full_app: { max_risk: 9 } }, "full_app"], [null, "profile"], [["x"], "profile"]]) {
    for (const partial of [false, true]) {
      const r = translateEdit(profile, { partial, current_tier: "read-only" });
      assert.deepEqual(r, { ok: false, classic_refused: true, field }, JSON.stringify(profile));
    }
  }
  assert.equal(parseIdleDays("soon"), undefined); assert.equal(parseTokenChoice("nope"), undefined); // the real validators refuse them
  // classic ACCEPTS these (false / 0 -> stored null = never; an object / number that Date.parse reads -> stored as is);
  // the translation refuses to call them "no expiry"
  for (const v of [false, 0, 5, true, { toString: () => EXP }, [EXP]]) {
    const r = translateEdit({ tier: "full", expires_at: v }, { current_tier: "full" });
    assert.equal(r.ok, false, String(v)); assert.equal(r.uncomparable, true); assert.equal(r.field, "expires_at");
  }
});

// ---------- step 3a fix (gaOA01 review of 075e84df) ----------
test("3a fix 1: a whole-form save on an inherited row STORES the row (tier pinned like classic); a later default change does not move it", () => {
  for (const [saved, def0, def1] of [[{ tier: "read-only" }, "read-only", "full"], [{ repos: ["team/docs"] }, "read-only", "full"], [{ tier: "full" }, "full", "read-only"], [{}, "read-write", "read-only"]]) {
    const label = JSON.stringify(saved) + ` ${def0}->${def1}`;
    // classic: the real save path stores normalizeProfile(p, current effective tier) - tier included
    const data = { connections: {} };
    const cur = profileFor(data, ID, { DEFAULT_TIER: def0 });
    data.connections[ID] = normalizeProfile(saved, cur.tier);
    assert.equal(data.connections[ID].tier, cur.tier, "classic stores the tier");
    const classicLater = profileFor(data, ID, { DEFAULT_TIER: def1 });
    assert.equal(classicLater.tier, saved.tier || def0, label + ": classic keeps the stored tier");
    // model
    const tr = translateEdit(saved, { current_tier: cur.tier });
    assert.equal(tr.edit.create_override, true);
    const st = modelAfterEdit(undefined, def0, tr.edit);
    assert.equal(st.rows[ID].stored, true, label + ": stored bit");
    assert.equal(st.rows[ID].raw_base.tier, cur.tier, label + ": tier pinned in the raw row");
    st.default_tier = def1; // the default changes later, without an edit
    assert.equal(loadState(st).ok, true);
    assert.equal(admit(st, ID, T0).profile.tier, classicLater.tier, label + ": later decision");
    assertParity(classicLater, st, label + " after the default change");
  }
  // a partial edit that changes nothing never creates an override: the row keeps inheriting
  const tp = translateEdit({ label: "x", tier: undefined }, { partial: true });
  assert.equal(own(tp.edit, "create_override"), false);
  const sp = modelAfterEdit(undefined, "read-only", tp.edit);
  assert.equal(sp.rows[ID].stored, false);
  sp.default_tier = "full";
  assert.equal(admit(sp, ID, T0).profile.tier, "full");
  assert.equal(profileFor({ connections: {} }, ID, { DEFAULT_TIER: "full" }).tier, "full");
});

test("3a fix 2: no raw expiry type ever throws - every non-string, non-null value is uncomparable on BOTH edit paths; classic order kept", () => {
  const BAD = [{ toString: "2027-01-01" }, { toString: () => EXP }, { valueOf: "x" }, Object.create(null), {}, [], [EXP], false, 0, 5, -1, true, NaN, Infinity, 10n, Symbol("x"), () => EXP];
  for (const v of BAD) {
    for (const partial of [false, true]) {
      let r;
      assert.doesNotThrow(() => { r = translateEdit({ tier: "full", expires_at: v }, { partial, current_tier: "full" }); }, String(typeof v));
      assert.deepEqual(r, { ok: false, uncomparable: true, field: "expires_at", reason: "bad_type" }, `${typeof v} partial=${partial}`);
    }
    assert.doesNotThrow(() => translateExpiry(v));
    assert.doesNotThrow(() => translateRow({ tier: "full", expires_at: v }, ID));
    assert.equal(translateRow({ tier: "full", expires_at: v }, ID).uncomparable, true);
  }
  // classic's order for genuine validation errors: an invalid tier is reported before the expiry
  assert.deepEqual(translateEdit({ tier: "admin", expires_at: { toString: "x" } }, { current_tier: "full" }), { ok: false, classic_refused: true, field: "tier" });
  assert.deepEqual(translateEdit({ tier: "full", expires_at: "garbage", oauth_idle_days: "soon" }, { current_tier: "full" }), { ok: false, classic_refused: true, field: "expires_at" });
  // another field classic's own parsers cannot even read -> uncomparable, never a throw
  for (const partial of [false, true]) {
    let r;
    assert.doesNotThrow(() => { r = translateEdit({ tier: "full", oauth_idle_days: { toString: "x" } }, { partial, current_tier: "full" }); });
    assert.equal(r.ok, false);
  }
});

test("3a purity: inputs never mutated; same input -> same output; no I/O; not imported by any Worker file", () => {
  const row = deepFreeze(structuredClone(normalizeProfile(RESTRICTED)));
  const a = translateRow(row, ID), b = translateRow(row, ID);
  assert.deepEqual(a, b);
  a.row.raw_base.repos.push("mutated"); assert.deepEqual(translateRow(row, ID), b, "outputs are independent copies");
  const prof = deepFreeze(structuredClone(RESTRICTED));
  assert.deepEqual(translateEdit(prof, { current_tier: "full" }), translateEdit(prof, { current_tier: "full" }));
  const src = fs.readFileSync(new URL("../src/timed-classic.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\bfetch\(|\benv\.|Date\.now\(|\.put\(|\.get\(|crypto\./);
  assert.doesNotMatch(src, /timed-access/, "must not import the model (its own not-wired test scans src)");
  const dir = new URL("../src/", import.meta.url);
  // step 3c: the shadow object (timed-shadow-do.js) imports it (its seed translates classic rows).
  // step 3e-2 (owner decision 2026-12-17): EXACTLY ONE more file may: timed-admin.js, the shadow-only admin preview,
  // which shows the translated row. No other Worker file names this module.
  const MAY_IMPORT = ["timed-shadow-do.js", "timed-admin.js"];
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".js") && f !== "timed-classic.js" && !MAY_IMPORT.includes(f)) assert.doesNotMatch(fs.readFileSync(new URL(f, dir), "utf8"), /timed-classic/, f);
  // ... and timed-admin.js takes only translateRow and the list of copied field names from it, by one static import
  const adminSrc = fs.readFileSync(new URL("timed-admin.js", dir), "utf8");
  assert.deepEqual(adminSrc.match(/^import .*timed-classic.*$/gm), ['import { translateRow, COPIED_FIELDS } from "./timed-classic.js"; // 3e-2: the ONE Worker-side importer besides the shadow object (pinned)']);
  assert.equal(adminSrc.split("timed-classic").length - 1, 1, "named once: that import");
  assert.ok(TIERS.includes(DEFAULT_TIER));
});
