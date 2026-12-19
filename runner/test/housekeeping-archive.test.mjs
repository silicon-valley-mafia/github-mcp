import test from 'node:test';
import assert from 'node:assert/strict';
import { makeExtraTools } from '../extra-tools.mjs';
import { buildZip } from '../folder-tools.mjs';
import { sha256 } from '../aggregator.mjs';

process.env.ALLOWED_OWNERS = 'me';
process.env.HOUSEKEEPING_BACKUP_REPO = 'me/store';
const zip = buildZip([{ name: 'job.txt', data: Buffer.from('ok'), unixMode: 0o100644 }]);
const args = { owner: 'me', repo: 'src', confirm: 'me/src', keep_latest: 0, dry_run: false };
function fake({ failures = {}, limit, corrupt, publicRepo, changed, rejectCommit } = {}) {
  const events = [], files = new Map(), rows = [];
  const runs = [3, 2, 1].map(id => ({ id, run_attempt: 1, status: 'completed', created_at: '2026-12-01T00:00:00Z' }));
  const gh = async (method, url) => {
    if (url.includes('/runs?')) return { data: { workflow_runs: runs, total_count: 3 } };
    if (url === '/repos/me/store') return { data: { private: !publicRepo } };
    const id = Number(url.match(/runs\/(\d+)/)?.[1]);
    if (method === 'DELETE') { events.push(`delete ${id}`); return { status: 204 }; }
    if (url.endsWith('/logs')) {
      if (failures[id]) throw Object.assign(new Error('download'), { status: failures[id] });
      return zip;
    }
    if (id) return { data: { ...runs.find(r => r.id === id), run_attempt: changed ? 2 : 1 } };
    const [path, ref] = url.split('/contents/')[1].split('?ref=');
    if (ref === 'base') return { data: [...files.keys()].map(p => ({ name: p.split('/').pop() })) };
    assert.equal(ref, 'saved');
    events.push('verify');
    return corrupt ? Buffer.from('wrong') : files.get(path);
  };
  const commit = async (_, { build }) => {
    if (rejectCommit) throw new Error('failed');
    for (const { path, bytes } of await build('base')) {
      assert.match(path, /^actions-logs\/me\/src\/2026-12\/part-\d{4}\.(zip|jsonl)$/);
      assert.ok(!files.has(path));
      files.set(path, bytes);
      if (path.endsWith('.jsonl')) rows.push(...bytes.toString().trim().split('\n').map(s => JSON.parse(s)));
      else assert.ok(bytes.length < (limit || 95000000));
    }
    events.push('commit');
    return { commit: 'saved' };
  };
  const tools = makeExtraTools({ gh, sleep: async () => {}, archiveOptions: { limit, commit } });
  return { clean: opts => tools.actions_cleanup({ ...args, ...opts }), events, rows, files };
}

test('commit and verify both files before deleting; only 410 counts as expired', async () => {
  const f = fake({ failures: { 2: 410, 1: 404 } });
  const result = await f.clean();
  assert.deepEqual(f.events, ['commit', 'verify', 'verify', 'delete 3', 'delete 2']);
  assert.equal(f.rows[0].sha256, sha256(zip));
  assert.equal(f.rows[0].bytes, zip.length);
  assert.equal(f.rows[1].logs, 'expired');
  assert.equal(result.errors.length, 1);
});
test('size includes ZIP headers and strict boundary; no overwrite', async () => {
  const f = fake({ limit: 22 + 2 * (zip.length + 86) });
  assert.equal((await f.clean()).deleted_runs, 3);
  assert.equal(f.files.size, 6);
});
test('commit, read-back, oversize or changed attempt failures prevent deletion', async () => {
  for (const options of [{ rejectCommit: true }, { corrupt: true }, { limit: 50 }, { changed: true }]) {
    const f = fake(options);
    assert.equal((await f.clean()).deleted_runs, 0);
    assert.ok(!f.events.some(s => s.startsWith('delete')));
  }
});
test('public sink refused; dry run has no side effects', async () => {
  const f = fake({ publicRepo: true });
  await f.clean({ dry_run: true });
  await assert.rejects(f.clean(), /private/);
  assert.deepEqual(f.events, []);
});
test('rate limits stop and delete budget returns resumable cursor', async () => {
  const f = fake({ failures: { 3: 429 } });
  assert.ok((await f.clean()).stopped);
  assert.deepEqual(f.events, []);
  const batch = await fake().clean({ max_deletes: 1 });
  assert.equal(batch.below_run_id, 3);
  assert.equal(batch.deleted_runs, 1);
  assert.equal(batch.done, false);
});
