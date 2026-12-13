// Agent review 2026-12-13 (TODO 376), batch G-D (Worker part): G15 - a backup restore during an emergency stop keeps
// the restored connections switched off (and on the stop's list), and every widening is reported.
import test from "node:test";
import assert from "node:assert/strict";
import { restoreState } from "../src/backups.js";

function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const A = "a".repeat(16), B = "b".repeat(16);

test("G15: restore during an emergency stop: connections stay off and resume will switch them on", async () => {
  const env = { STATE: kv({ profiles: { version: 1, seeded: "x", connections: { [A]: { tier: "full", enabled: false } }, paused: { at: "t", ids: [A] } } }) };
  const r = await restoreState(env, { from: "latest", parts: "profiles", profiles: { connections: { [A]: { tier: "full", enabled: true }, [B]: { tier: "read-write", enabled: true } } } }, {});
  const p = JSON.parse(env.STATE.m.get("profiles"));
  assert.equal(p.connections[A].enabled, false, "old code: switched back on during the stop");
  assert.equal(p.connections[B].enabled, false);
  assert.deepEqual(p.paused.ids.sort(), [A, B].sort(), "resume switches both on");
  assert.deepEqual(r.done.profiles.held_off_by_emergency_stop.sort(), [A, B].sort());
});

test("G15: widenings are listed (tier up, limits emptied); a narrowing is not; no stop = enabled as in the backup", async () => {
  const env = { STATE: kv({ profiles: { version: 1, seeded: "x", connections: {
    [A]: { tier: "read-only", repos: ["me/one"] },
    [B]: { tier: "full" },
  } } }) };
  const r = await restoreState(env, { from: "save:x", parts: "profiles", profiles: { connections: { [A]: { tier: "full" }, [B]: { tier: "read-only" } } } }, {});
  const w = r.done.profiles.widened;
  assert.ok(w && w[A], JSON.stringify(r.done));
  assert.ok(w[A].some((x) => /tier read-only -> full/.test(x)));
  assert.ok(w[A].some((x) => /repos emptied/.test(x)));
  assert.equal(w[B], undefined, "full -> read-only is a narrowing");
  assert.ok(r.problems.some((x) => /WIDENED 1 connection/.test(x)));
  const p = JSON.parse(env.STATE.m.get("profiles"));
  assert.equal(p.connections[A].enabled, true);
  assert.equal(r.done.profiles.held_off_by_emergency_stop, undefined);
});
