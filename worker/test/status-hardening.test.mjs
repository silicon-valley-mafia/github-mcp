import test from 'node:test';
import assert from 'node:assert/strict';
import { saveRunnerStatus } from '../src/extra-tokens.js';
import { saveConnectStatus } from '../src/connect.js';
import { cronOperation } from '../src/cron-state.js';

function sink() {
  const puts = [];
  return { puts, async put(key, value) { puts.push(JSON.parse(value)); } };
}

test('no KV reads; identical content never refreshes at; changed status waits a minute', async () => {
  const raw = sink();
  const send = (ms, reason) => saveRunnerStatus({ STATE: new Proxy(raw, {}), __rawState: raw },
    { tokens: [{ name: 'friend', reason }] }, () => new Date(ms));
  await Promise.all([send(0, 'a'), send(0, 'a')]);
  assert.equal(raw.puts.length, 1);
  assert.equal((await send(59999, 'b')).deferred, true);
  await send(60000, 'a');
  assert.equal(raw.puts.length, 1);
  await send(60000, 'b');
  await send(120000, 'b');
  assert.deepEqual(raw.puts.map(d => d.tokens[0].reason), ['a', 'b']);
});

test('guard shares the write reservation and confirmed digest across Worker instances', async () => {
  const map = new Map();
  const state = { storage: { get: k => map.get(k), put: (k,v) => map.set(k,v) }, blockConcurrencyWhile: f => f() };
  const AUTH_GUARD = { idFromName: x => x, get: () => ({ fetch: (_, init) => cronOperation(state, JSON.parse(init.body)) }) };
  const a = sink(), b = sink();
  const send = (STATE, message) => saveRunnerStatus({ STATE, AUTH_GUARD }, { tokens: [], env_errors: [message] });
  await send(a, 'a');
  assert.equal((await send(b, 'b')).deferred, true);
  map.get('cron:token_status').at -= 60001;
  await send(b, 'a');
  assert.equal(b.puts.length, 0);
  await send(b, 'b');
  assert.equal(a.puts.length + b.puts.length, 2);
});

test('scrub runner text before length limits, including connect reasons', async () => {
  const STATE = sink();
  const text = cap => 'x'.repeat(cap - 12) + ' ghp_' + 'Z'.repeat(36);
  await saveRunnerStatus({ STATE }, { tokens: [{ name: 'friend', reason: text(200), warning: text(300) }], env_errors: [text(160)] });
  await saveConnectStatus({ STATE }, { installations: [{ id: '12345', account: 'friend', reason: text(200) }] });
  const [a,b] = STATE.puts;
  for (const [value, cap] of [[a.tokens[0].reason,200], [a.tokens[0].warning,300], [a.env_errors[0],160], [b.installations[0].reason,200]]) {
    assert.ok(value.startsWith('x'.repeat(cap - 12)) && value.length <= cap);
    assert.doesNotMatch(value, /ghp_/);
  }
});

test('connect status skips unchanged content and limits changed KV puts independently', async () => {
  const STATE = sink();
  const send = (ms, account) => saveConnectStatus({ STATE }, { installations: [{ id: 22, account }] }, () => new Date(ms));
  await send(0, 'Alice');
  await send(1, 'alice');
  assert.equal((await send(59999, 'bob')).deferred, true);
  assert.equal(STATE.puts.length, 1);
  await send(60000, 'bob');
  await send(120000, 'bob');
  assert.equal(STATE.puts.length, 2);
  assert.deepEqual(STATE.puts.map(x => x.installations[0].account), ['alice', 'bob']);
});

test('guard failure on claim or confirmation still saves each report exactly once', async () => {
  for (const fail of ['claim', 'confirm']) {
    const STATE = sink(), calls = [];
    const AUTH_GUARD = { idFromName: x => x, get: () => ({ async fetch(_, init) {
      const {op} = JSON.parse(init.body);
      calls.push(op);
      if (op.endsWith(fail)) throw Error('guard offline');
      return Response.json({decision:'write', stamp:123});
    } }) };
    const env = { STATE, AUTH_GUARD };
    assert.equal((await saveRunnerStatus(env, { tokens: [{name:'friend'}] })).saved, 1);
    assert.equal((await saveConnectStatus(env, { installations: [{id:22, account:'alice'}] })).saved, 1);
    assert.equal(STATE.puts.length, 2);
    assert.equal(STATE.puts[0].tokens[0].name, 'friend');
    assert.equal(STATE.puts[1].installations[0].account, 'alice');
    assert.deepEqual(calls.filter(op => op.endsWith(fail)), [`cron_token_${fail}`, `cron_connect_${fail}`]);
  }
});
