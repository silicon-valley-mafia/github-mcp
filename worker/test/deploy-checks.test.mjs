import test from 'node:test';
import assert from 'node:assert/strict';
import { removeAdmin } from '../../scripts/worker-inbox-secrets.mjs';
import { deployProfiles } from '../../scripts/deploy-profiles.mjs';

const pause = async () => {};
const name = 'ADMIN_MASTER_PASSWORD';
const present = JSON.stringify([{ name }]);
test('removal checks names again after a lost delete reply and transient list failure', async () => {
  const calls = [];
  await removeAdmin(args => {
    calls.push(args);
    if (calls.length === 1) return present;
    if (calls.length < 4) throw Error('offline');
    return JSON.stringify([{ name: name + '_OTHER' }]);
  }, pause);
  assert.deepEqual(calls.map(a => a[0]), ['list', 'delete', 'list', 'list']);
  assert.deepEqual(calls[1], ['delete', name]);
});
test('unknown or still present never counts as removed, even after successful delete', async () => {
  for (const list of ['invalid', '{}', '[{}]', present]) {
    await assert.rejects(removeAdmin(([op]) => op === 'list' ? list : '', pause), /not verified/);
  }
});

const config = { connections: {} };
const pending = { ok: true, accepted: true, publication_id: 'a'.repeat(64), published: false, publish_pending: true };
const done = { ...pending, published: true, publish_pending: false };
test('publication waits for the accepted revision and never replays config', async () => {
  const calls = [], output = [], summary = [];
  const replies = [pending, { ...done, publication_id: 'b'.repeat(64) }, done];
  await deployProfiles(config, async body => { calls.push(body); return replies.shift(); }, s => summary.push(s), s => output.push(s), pause);
  assert.deepEqual(calls.map(b => b.action), ['import_profiles', 'import_profiles_status', 'import_profiles_status']);
  assert.equal(calls[1].config, undefined);
  assert.equal(JSON.parse(output[0]).publish_pending, true);
  assert.equal(JSON.parse(output.at(-1)).published, true);
  assert.deepEqual(summary, []);
});
test('bounded unconfirmed publication warns in both Actions log and summary without leaking config', async () => {
  const output = [], summary = [];
  let calls = 0;
  await deployProfiles(config, async () => {
    if (++calls === 1) return { ...pending, warning: 'private-canary' };
    if (calls === 2) return pending;
    throw Error('private-canary');
  }, s => summary.push(s), s => output.push(s), pause);
  assert.equal(calls, 5);
  assert.match(output.at(-1), /^::warning::/);
  assert.match(summary[0], /PENDING.*compare/);
  assert.doesNotMatch([...output, ...summary].join(''), /private-canary/);
  await assert.rejects(deployProfiles(config, async () => ({ ok: false })), /not confirmed/);
});
