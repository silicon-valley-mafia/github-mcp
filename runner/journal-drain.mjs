// Row 10: drain, replay and GC for bound journal streams. Not wired into production:
// local.mjs loads this file only when MCP_JOURNAL_DRAIN_TEST=1.
//
// One batch at a time, per stream in sequence order:
//   seal -> publish (row 8 GitHub / row 9 file) -> markUploaded -> ack -> prune.
// Every step is a separate durable state, so a kill at any point replays safely: a
// sealed batch that is already on the destination comes back as already_published
// (the receipt proves it) and is acknowledged without a second append.
// A stream publishes only to the destination pinned in its own batches. An old stream
// (destination changed) keeps draining there until empty; it is never re-routed.
// The drain never evicts: prune removes acknowledged batches only, after the journal
// stored the frontier in the acknowledging transaction.
import {publishBatch as publishGithub} from './journal-github.mjs';
import {publishBatch as publishFile} from './journal-file.mjs';
import {makeSinkAuth} from './sink-auth.mjs';
import {openJournalBatch} from './journal-batch.mjs';

const realSleep = ms => new Promise(done => { setTimeout(done, ms); });
const selector = (sink, env) => String(env[`MCP_${sink === 'audit' ? 'AUDIT' : 'TAIL'}_UPLOAD_AUTH`] || '').trim();
const iso = ms => new Date(ms).toISOString();

export function openJournalDrain({journal, env = process.env, now = Date.now, sleep = realSleep, random = Math.random,
  log = () => {}, point = () => {}, fetchImpl, publishers = {}, baseMs = 1000, capMs = 300000, pollMs = 5000,
  lockTries = 6, lockDelayMs = 50, stopMs = 10000} = {}) {
  if (!journal) return null; // no node:sqlite: the journal layer already said so once
  const states = new Map(), clients = new Map();
  let current = null, timer = null, started = false, stopping = false, lockRetries = 0;
  const state = id => {
    if (!states.has(id)) states.set(id, {halted: null, failures: 0, next: 0, error: null, published: null});
    return states.get(id);
  };

  // busy_timeout is short by design. A locked journal is a reason to wait, never to drop.
  async function locked(fn) {
    for (let i = 0; ; i++) {
      try { return fn(); } catch (e) {
        if (e?.code !== 'JOURNAL_LOCKED' || i + 1 >= lockTries) throw e;
        lockRetries++;
        await sleep(lockDelayMs * (i + 1));
      }
    }
  }

  // The destination's own client, addressed by repository ID (row 8 R2). Never the
  // tool pool, never the name-addressed audit / tail upload clients.
  function client(s) {
    if (!clients.has(s.id)) {
      const d = s.destination;
      clients.set(s.id, makeSinkAuth({sink: s.sink, repo: d.full_name, repoId: d.repo_id, enabled: true, env, log,
        legacyGh: () => { throw Object.assign(Error('unpinned_client'), {code: 'unpinned_client'}); },
        ...(fetchImpl ? {fetchImpl} : {})}));
    }
    return clients.get(s.id);
  }
  async function publish(s, batch) {
    const kind = batch.destination?.kind;
    if (!['audit', 'tail'].includes(s.sink)) return {state: 'halted', code: 'unsupported_sink'};
    if (kind === 'file') return (publishers.file ?? publishFile)(batch);
    if (kind !== 'github') return {state: 'halted', code: 'dest_mismatch'};
    // Without a selector makeSinkAuth hands back the ordinary tool-pool client (row 8 R3).
    if (!selector(s.sink, env)) return {state: 'halted', code: 'unpinned_client'};
    return (publishers.github ?? publishGithub)(client(s).gh, batch);
  }
  function backoff(st, code, retryAfter) {
    st.failures++;
    st.error = code;
    const wait = Math.round(Math.min(capMs, baseMs * 2 ** Math.min(st.failures - 1, 30)) * (0.5 + random() / 2));
    const asked = Number.isSafeInteger(retryAfter) && retryAfter >= 0 ? Math.min(retryAfter, 3600) * 1000 : 0;
    st.next = now() + Math.max(wait, asked);
  }
  function halt(s, st, code) {
    st.halted = st.error = code;
    log(`journal drain: ${s.sink} stream ${s.id.slice(0, 8)} halted: ${code} (data kept)`);
  }

  // true = one batch left the journal; the caller may come straight back for the next.
  async function step(s) {
    const st = state(s.id);
    if (st.halted || now() < st.next) return false;
    const info = await locked(() => journal.status(s.id));
    if (!info.sealed && !info.uploaded && !info.unsealed) return false; // idle: nothing read further, nothing sent
    let [id] = await locked(() => journal.pending(s.id));
    if (!id) {
      const sealed = await locked(() => journal.seal(s.id));
      if (!sealed) return false;
      id = sealed.id;
      point('sealed', id);
    }
    const batch = await locked(() => journal.read(id));
    if (batch.state === 'sealed') {
      if (stopping) return false;
      const result = await publish(s, batch);
      if (result?.state === 'halted') { halt(s, st, String(result.code)); return false; }
      if (result?.state !== 'published' && result?.state !== 'already_published') {
        backoff(st, result?.state === 'retry' ? String(result.code) : 'bad_result', result?.retry_after);
        return false;
      }
      point('published', id);
      await locked(() => journal.markUploaded(id, {state: result.state, commit_sha: result.commit_sha ?? null}));
      point('uploaded', id);
      st.published = {batch: id, at: iso(now()), state: result.state, commit_sha: result.commit_sha ?? null};
    }
    // An uploaded batch needs no network: finish the local half (also after a restart).
    await locked(() => journal.ack(id));
    point('acked', id);
    await locked(() => journal.prune(s.id));
    point('pruned', id);
    st.failures = 0; st.error = null; st.next = 0;
    return true;
  }

  async function pass() {
    let progress = false;
    for (const s of await locked(() => journal.bound())) {
      if (stopping) break;
      try { progress = await step(s) || progress; } catch (e) {
        if (e?.code === 'JOURNAL_CLOSED') break;
        const st = state(s.id);
        if (e?.code === 'JOURNAL_LOCKED') backoff(st, 'journal_locked');
        else if (typeof e?.code === 'string' && e.code.startsWith('JOURNAL_')) halt(s, st, e.code.toLowerCase());
        else backoff(st, 'drain_error');
      }
    }
    return progress;
  }
  // Never two passes at once: writers are serialized per destination (row 9 requires it).
  function tick() {
    current ??= pass().catch(() => false).finally(() => { current = null; });
    return current;
  }
  function schedule(ms) {
    if (stopping) return;
    timer = setTimeout(async () => { timer = null; schedule(await tick() ? 0 : pollMs); }, ms);
    timer.unref?.();
  }

  return {
    tick,
    start() { if (!started && !stopping) { started = true; schedule(0); } },
    // Producer path with the same bounded lock retry. A refusal (journal_full, still locked
    // after the retries) rejects; an accepted record is never dropped afterwards.
    append: (stream, kind, value) => locked(() => journal.append(stream, kind, value)),
    resume(stream) { const st = state(stream); st.halted = st.error = null; st.failures = 0; st.next = 0; },
    // Safe point: an in-flight publish finishes together with its local acknowledgement,
    // or the wait ends after stopMs and the batch stays sealed for the next start.
    async stop() {
      stopping = true;
      clearTimeout(timer); timer = null;
      if (!current) return {clean: true};
      let t;
      const clean = await Promise.race([current.then(() => true),
        new Promise(done => { t = setTimeout(() => done(false), stopMs); })]);
      clearTimeout(t);
      return {clean};
    },
    status() {
      return {running: started && !stopping, lock_retries: lockRetries, streams: journal.bound().map(s => {
        const i = journal.status(s.id), st = state(s.id);
        return {stream: s.id, sink: s.sink, active: s.active, destination: s.destination, pending: i.unsealed,
          sealed: i.sealed, uploaded: i.uploaded, frontier: i.frontier, last_published: st.published,
          last_error: st.error, halted: !!st.halted, next_retry_at: st.next ? iso(st.next) : null};
      })};
    },
  };
}

// local.mjs, MCP_JOURNAL_DRAIN_TEST=1 only: replay whatever MCP_JOURNAL_DIR holds. No producer is wired.
export function startTestDrain({env = process.env, log = () => {}} = {}) {
  const dir = String(env.MCP_JOURNAL_DIR || '').trim();
  if (!dir) { log('journal drain (test switch): MCP_JOURNAL_DIR is not set; drain not started'); return null; }
  const journal = openJournalBatch({dir, env, log});
  const drain = openJournalDrain({journal, env, log});
  if (!drain) return null;
  process.once('exit', () => { try { journal.close(); } catch { /* already closed */ } });
  drain.start();
  log('journal drain (test switch): started');
  return {drain, journal};
}
