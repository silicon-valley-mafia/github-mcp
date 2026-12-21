// CI check for the workerd probe: node worker/test-workerd/check.mjs http://127.0.0.1:8799
// Asserts that read() and command() of the real TimedShadow work over RPC in workerd, that state persists in the
// object's SQLite storage between requests (a replay in a second request returns the stored receipt), and that the
// object has no HTTP surface (404) and no other RPC method.
import assert from "node:assert/strict";

const base = process.argv[2] || "http://127.0.0.1:8799";
// every request has its own deadline, and the whole check has one (a hang can never eat the CI job)
const overall = setTimeout(() => { console.error("workerd check: overall timeout (120 s)"); process.exit(1); }, 120000);
overall.unref();
const run = async (name) => {
  const r = await fetch(`${base}/run?name=${name}`, { signal: AbortSignal.timeout(20000) });
  assert.equal(r.status, 200);
  return r.json();
};

const quotaProbe=await (await fetch(base+'/quota-redirect',{signal:AbortSignal.timeout(10000)})).json();
assert.equal(quotaProbe.rejected,true);
assert.equal(quotaProbe.outcome,'failed');
assert.equal(quotaProbe.analyticsRejected,true);
assert.ok(quotaProbe.modes.length>=3 && quotaProbe.modes.every(m=>m==='manual'));
const a = await run("probe-a");
console.log(JSON.stringify(a));
assert.equal(a.read.shadow_only, true, "read over RPC"); assert.equal(a.read.available, false, "fresh object: never a grant");
// step 3c: seed over RPC, then the seeded row reads as available, generation 1, no grant
assert.equal(a.seed.ok, true, "seed over RPC: " + JSON.stringify(a.seed));
assert.deepEqual(a.seed.counts, { seeded: 2 });
assert.equal(a.readSeeded.available, true); assert.equal(a.readSeeded.row.generation, 1); assert.equal(a.readSeeded.grant, null);
assert.equal(a.enable.ok, true, "command over RPC"); assert.equal(a.enable.shadow_only, true);
assert.deepEqual(a.replay.receipt, a.enable.receipt, "same request id -> same stored receipt");
assert.equal(a.replay.events, 0, "a replay writes nothing");
assert.equal(a.bad.ok, false, "stale epoch refused");
assert.equal(a.readAfter.shadow_only, true);
assert.equal(a.fetchStatus, 404, "no HTTP surface");
assert.equal(a.noOtherRpc, "refused", "RPC surface = read + command");

// a second request to the SAME object: the first command's receipt was persisted in the object's SQLite storage
const b = await run("probe-a");
assert.deepEqual(b.enable.receipt, a.enable.receipt, "receipt persisted across requests");
assert.equal(b.enable.events, 0, "replay writes nothing");
assert.equal(b.seed.ok, true); assert.deepEqual(b.seed.counts, { in_sync: 2 }, "a newer snapshot with the same content is in sync");
// a different object starts fresh
const c = await run("probe-c");
assert.equal(c.enable.ok, true);
console.log("workerd TimedShadow RPC check: OK");

const policy = await (await fetch(base+'/book',{signal:AbortSignal.timeout(20000)})).json();
assert.equal(policy.seeded.changed,true);
assert.equal(policy.replay.changed,false);
assert.equal(policy.status.mode,'kv');
assert.equal(policy.status.revision,1);
assert.ok(Date.parse(policy.status.last_seed_at));
assert.equal(policy.proof.digest,policy.seeded.digest);
assert.equal(policy.proof.connections.aaaaaaaaaaaaaaaa.stored,true);
assert.equal(policy.proof.connections.bbbbbbbbbbbbbbbb.stored,false);
assert.equal(policy.same,true);
assert.equal(policy.stale.committed,false);
assert.equal(policy.accepted.version,2);
assert.equal(policy.observation.followed,true);
assert.equal(policy.checked.changed,false);
assert.deepEqual(policy.checked.counters,{followed:1,gap:0,would_conflict:0,seed_equal:true});
assert.doesNotMatch(JSON.stringify(policy),/local-marker/);
console.log('workerd PolicyBook seed/read/status/digests/commit: OK');
