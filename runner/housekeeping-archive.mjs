import { checkRepo, commitChanges, gitBlobSha, sha256 } from './aggregator.mjs';
import { buildZip } from './folder-tools.mjs';

// Only the deployment chooses the sink. A client can require a particular configured sink, not redirect logs.
export async function archiveTarget(gh, args) {
  const target = String(process.env.HOUSEKEEPING_BACKUP_REPO || process.env.LOG_KEEP_REPO || '').trim();
  if (args.backup_repo && args.backup_repo !== target) throw new Error('Backup configuration mismatch; restart the runner');
  if (!target && args.archive_logs === true) throw new Error('archive_logs requires a private backup repository');
  if (!target || args.archive_logs === false) return null;
  const [owner, repo] = target.split('/');
  checkRepo(owner, repo);
  if (target !== `${owner}/${repo}`) throw new Error('Expected backup owner/repo');
  const { data } = await gh('GET', `/repos/${target}`);
  if (data?.private !== true || data.visibility && data.visibility !== 'private') throw new Error('Housekeeping requires a private backup repository');
  return { owner, repo, branch: data.default_branch || 'main' };
}

// Reject HTML errors and incomplete downloads. Keep the original ZIP bytes, never unpack job output.
function completeZip(b) {
  if (!Buffer.isBuffer(b) || b.length < 22 || b.readUInt32LE(0) !== 0x04034b50) return false;
  const end = b.lastIndexOf(Buffer.from('PK\x05\x06', 'binary'));
  if (end < 0 || end + 22 > b.length || end + 22 + b.readUInt16LE(end + 20) !== b.length) return false;
  const cd = b.readUInt32LE(end + 16);
  return cd + b.readUInt32LE(end + 12) === end && cd + 46 <= end && b.readUInt32LE(cd) === 0x02014b50;
}

async function persist(gh, sink, dir, entries, rows, commit) {
  const root = `/repos/${sink.owner}/${sink.repo}/contents`;
  const zip = buildZip(entries);
  if (zip.length >= 95000000) throw new Error('Oversize archive');
  let files;
  const result = await commit(gh, { ...sink, message: `Archive ${rows.length} Actions log records`, build: async head => {
    // Reallocate on every commitChanges retry, pinned to the new parent. Never overwrite another batch.
    const listing = await gh('GET', `${root}/${dir}?ref=${head}`, undefined, { allow: [404] });
    const names = listing.status === 404 ? [] : listing.data.map(x => x.name);
    let n = 1;
    for (const name of names) {
      const m = /^part-(\d+)\.(zip|jsonl)$/.exec(name);
      if (m) n = Math.max(n, Number(m[1]) + 1);
    }
    let stem;
    for (;;) {
      if (!Number.isSafeInteger(n)) throw new Error('Invalid archive sequence');
      stem = `${dir}/part-${String(n++).padStart(4, '0')}`;
      if (names.length < 1000) break;
      // Contents listings truncate at 1000 entries.
      const exists = async ext => (await gh('GET', `${root}/${stem}.${ext}?ref=${head}`, undefined, { allow: [404] })).status !== 404;
      if (!await exists('zip') && !await exists('jsonl')) break;
    }
    files = [{ path: `${stem}.zip`, bytes: zip }, { path: `${stem}.jsonl`, bytes: Buffer.from(rows.map(r => JSON.stringify(r)).join('\n') + '\n') }];
    return files;
  } });
  if (!result.commit || !files) throw new Error('Missing archive commit');
  for (const { path, bytes } of files) {
    const saved = await gh('GET', `${root}/${path}?ref=${result.commit}`, undefined, { raw: true, accept: 'application/vnd.github.raw+json' });
    if (gitBlobSha(saved) !== gitBlobSha(bytes) || sha256(saved) !== sha256(bytes)) throw new Error('Archive verification failed');
  }
}

// Yield only a verified group (or an explicit skip) before fetching more. This bounds memory and lets
// cleanup make progress even when downloading a whole max_deletes batch would exhaust the deadline.
export async function* archiveGroups(gh, sink, full, runs, deadline, out, { limit = 95000000, commit = commitChanges } = {}) {
  let entries = [], rows = [], pending = [], dir, size = 22;
  const limited = e => e.status === 429 || e.status === 403;
  const flush = async () => {
    const batch = pending;
    try {
      await persist(gh, sink, dir, entries, rows, commit);
      out.archived_logs += entries.length;
      out.expired_logs += rows.length - entries.length;
    } catch (e) {
      if (limited(e)) { out.stopped = 'Archive access or rate limit'; return []; }
      for (const item of batch) item.skip = true;
      out.errors.push(`Archive commit or verification failed for ${batch.length} runs`);
    }
    entries = []; rows = []; pending = []; size = 22;
    return batch;
  };
  for (const run of runs) {
    if (Date.now() >= deadline || out.stopped) return;
    const month = String(run.created_at).slice(0, 7);
    const next = `actions-logs/${full}/${month}`;
    const name = `${run.id}.zip`;
    let data, skip = false;
    try {
      data = await gh('GET', `/repos/${full}/actions/runs/${run.id}/logs`, undefined, { raw: true, maxRawBytes: limit - 1, signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
      if (!completeZip(data)) skip = true;
    } catch (e) {
      if (limited(e)) { out.stopped = 'Log access or rate limit'; return; }
      if (e.status !== 410) skip = true;
    }
    // buildZip stores incompressible payloads: local + central headers and two copies of the ASCII name.
    const cost = data ? data.length + 76 + 2 * name.length : 0;
    if (pending.length && (dir !== next || size + cost >= limit)) yield* await flush();
    if (out.stopped || Date.now() >= deadline) return;
    if (skip || cost + 22 >= limit || !/^\d{4}-\d{2}$/.test(month)) {
      if (pending.length) yield* await flush();
      if (out.stopped) return;
      out.errors.push(`Run ${run.id}: log download failed, invalid or oversized`);
      yield { run, skip: true };
      continue;
    }
    dir = next;
    pending.push({ run });
    if (data) entries.push({ name, data, unixMode: 0o100644 });
    rows.push({ run_id: run.id, run_attempt: run.run_attempt, ...(data ? { logs: name, bytes: data.length, sha256: sha256(data) } : { logs: 'expired' }) });
    size += cost;
    if (pending.length >= 12 || deadline - Date.now() < 15000) yield* await flush();
  }
  if (pending.length && !out.stopped && Date.now() < deadline) yield* await flush();
}
