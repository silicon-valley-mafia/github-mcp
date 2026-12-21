// Agent review 2026-12-13 (TODO 376), batch G-C: G17 (profiles parsed once per stored value on the call path) and
// G13 (Reset keeps a live OAuth sign-in listed). G26 is in runner/test/review-gc.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadProfiles, loadProfilesForCall, _resetProfilesMemo, saveProfiles } from "../src/profiles.js";
import { resetRow, OAUTH_LABEL } from "../src/oauth.js";

function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
  return {
    m, gets: 0,
    async get(k, t) { this.gets++; const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
  };
}
const profiles = (enabled = true) => ({ version: 1, seeded: "x", connections: { abc: { tier: "full", enabled } }, history: { abc: [{ at: "t", profile: { tier: "read-only" } }] } });

test("G17: unchanged profiles are parsed once; a change is seen on the very next call; history is left out", async () => {
  _resetProfilesMemo();
  const env = { STATE: kv({ profiles: profiles() }) };
  const realParse = JSON.parse;
  let parses = 0;
  JSON.parse = (...a) => { parses++; return realParse(...a); };
  try {
    const a = await loadProfilesForCall(env);
    const b = await loadProfilesForCall(env);
    assert.equal(a, b, "same parsed object while the stored value is unchanged");
    assert.equal(parses, 1, "parsed once for two calls");
    assert.equal(a.history, undefined, "history is not kept on the call path");
    assert.equal(a.connections.abc.enabled, true);
    assert.equal(env.STATE.gets, 2, "still read on every call (an emergency stop applies at once)");
    await saveProfiles(env, profiles(false)); // e.g. an emergency stop
    const c = await loadProfilesForCall(env);
    assert.equal(c.connections.abc.enabled, false);
    assert.equal(parses, 2, "one more parse for the new value");
  } finally { JSON.parse = realParse; }
});

test("G17: another KV namespace or a missing value never gets the memo; loadProfiles stays a fresh copy", async () => {
  _resetProfilesMemo();
  const e1 = { STATE: kv({ profiles: profiles() }) };
  const e2 = { STATE: kv({ profiles: profiles(false) }) };
  assert.equal((await loadProfilesForCall(e1)).connections.abc.enabled, true);
  assert.equal((await loadProfilesForCall(e2)).connections.abc.enabled, false);
  assert.deepEqual(await loadProfilesForCall({ STATE: kv() }), { version: 1, connections: {} });
  assert.deepEqual(await loadProfilesForCall({}), { version: 1, connections: {} });
  const x = await loadProfiles(e1), y = await loadProfiles(e1);
  assert.notEqual(x, y, "writers keep getting their own copy");
  assert.ok(x.history, "writers still see the history");
  const src = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  // #550: require the actual caller ID so missing rows cannot hit the memo.
  assert.match(src, /async function connectionProfile[\s\S]{0,600}const id = await keyId\(key\);\s+let data = await loadProfilesForCall\(env, id\);/);
});

test("G13: Reset on a live OAuth sign-in keeps its row (default tier, label); ended or non-OAuth rows are deleted", async () => {
  const data = {
    connections: {
      live: { tier: "full", label: `${OAUTH_LABEL}Claude` },
      ended: { tier: "full", label: `${OAUTH_LABEL}Old` },
      key: { tier: "full", label: "my laptop" },
      oldrow: { tier: "read-write", label: `${OAUTH_LABEL}Before index` },
    },
    oauth: { live: { g: "g1", name: "Claude" }, ended: { g: "g2", name: "Old" } },
  };
  const env = { STATE: kv({ "oauth_grant:g1": { conn: "live" } }) };
  const r = await resetRow(env, data, "live");
  assert.equal(r.tier, "read-only");
  assert.equal(r.label, `${OAUTH_LABEL}Claude`);
  assert.equal(r.enabled, true);
  assert.equal((await resetRow({ ...env, DEFAULT_TIER: "read-write" }, data, "live")).tier, "read-write");
  assert.equal(await resetRow(env, data, "ended"), null, "sign-in ended: row deleted as before");
  assert.equal(await resetRow(env, data, "key"), null, "MCP_KEY rows: deleted = default, as before");
  assert.equal((await resetRow(env, data, "oldrow")).label, `${OAUTH_LABEL}Before index`, "unindexed OAuth row kept (the sweep removes it if dead)");
  const src = fs.readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.match(src, /if \(b\.reset\) \{\s*const keep = await resetRow\(env, data, b\.id\);[\s\S]{0,200}if \(keep\) \{ data\.connections\[b\.id\] = keep;/);
});
