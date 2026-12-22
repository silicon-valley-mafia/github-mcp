import assert from 'node:assert/strict';
import { policyDigests } from '../src/policy-digest.js';

const legacy = '1111111111111111', odd = '2222222222222222', inherited = '3333333333333333';
export const enabledLegacy = '4444444444444444';
export function proofDocument() {
  return { version: 1, seeded: 'fixture', connections: {
    [enabledLegacy]: { repos: ' a/b , c/d ', enabled: true, extra: { old: 1 }, tier: 'read-write' },
    [legacy]: { enabled: false, repos: ' a/b , c/d ', tier: 'read-only' },
    [odd]: { future: { z: ['雪', '},"'], a: 2 }, label: 'old', enabled: false }
  }, history: { [legacy]: [{ at: '2026-01-01T00:00:00.000Z', reason: 'fixture', stored: true, profile: { tier: 'full' } }] } };
}
export function stamp(value) {
  assert.equal(new Date(value).toISOString(), value);
  return value;
}
// Start after setup. Pin the complete serialized write, not just the final
// map value. Only clock fields and fresh OAuth identities are dynamic.
export function tracePolicy(env, initial) {
  const state = env.STATE, before = JSON.stringify(initial);
  state.m.set('profiles', before);
  const { get, put, delete: del } = state, ops = [], writes = [];
  for (const [name, fn] of Object.entries({get, put, delete:del})) {
    state[name] = function(key, ...args) {
      if (key === 'profiles') {
        ops.push(name);
        if (name === 'put') writes.push(args[0]);
      }
      return fn.call(this, key, ...args);
    };
  }
  return async (targets, edit) => {
    Object.assign(state, {get, put, delete:del});
    // Book: writer read, commit recovery, final live-byte check, exactly one put.
    assert.deepEqual(ops, env.fixtureBook ? ['get','get','get','put'] : ['get','put']);
    const after = state.m.get('profiles');
    if (env.fixtureBook) {
      const head = await env.fixtureBook.read();
      assert.equal(head.version,2);
      assert.equal(head.text,after);
      assert.equal((await env.fixtureBook.status()).publish_pending,false);
    }
    assert.deepEqual(writes, [after]);
    const expected = JSON.parse(before), actual = JSON.parse(after);
    edit(expected, actual);
    expected.updated_at = stamp(actual.updated_at);
    assert.equal(after, JSON.stringify(expected));
    const a = await policyDigests(before,[inherited]), b = await policyDigests(after,[inherited]);
    assert.equal(initial.connections[enabledLegacy].enabled, true);
    if (!targets.includes(enabledLegacy)) assert.deepEqual(b.connections[enabledLegacy], a.connections[enabledLegacy]);
    for (const id of new Set([...Object.keys(a.connections), ...Object.keys(b.connections)])) {
      if (!targets.includes(id)) assert.deepEqual(b.connections[id], a.connections[id], id);
    }
    assert.deepEqual(b.connections[inherited], {stored:false,sha256:null});
  };
}
export function ended(d, conn) {
  delete d.connections[conn]; delete d.oauth[conn];
}
