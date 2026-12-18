// Rows 10 + hardening B: drain, replay and GC for bound journal streams. Not wired into
// production: local.mjs loads this file only when MCP_JOURNAL_DRAIN_TEST=1.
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
// One drainer per journal: an exclusive claim file next to the journal. A second
// drainer reports drain_locked and does nothing until the first is gone.
// Sealing policy: a batch is cut when it is full (row 7 limits), when its oldest
// record has waited MCP_UPLOAD_BATCH_MIN_AGE_S, or on a clean stop.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {publishBatch as publishGithub} from './journal-github.mjs';
import {publishBatch as publishFile, bindFileRoot} from './journal-file.mjs';
import {makeSinkAuth} from './sink-auth.mjs';
import {openJournalBatch} from './journal-batch.mjs';

const realSleep = ms => new Promise(done => { setTimeout(done, ms); });
const selector = (sink, env) => String(env[`MCP_${sink === 'audit' ? 'AUDIT' : 'TAIL'}_UPLOAD_AUTH`] || '').trim();
const iso = ms => new Date(ms).toISOString();
const born = Math.floor(performance.timeOrigin);
function minAgeMs(env) {
  const raw = env.MCP_UPLOAD_BATCH_MIN_AGE_S;
  if (raw === undefined) return 30000;
  const n = (typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw))) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > 86400)
    throw Object.assign(Error('MCP_UPLOAD_BATCH_MIN_AGE_S must be a decimal integer from 0 to 86400'), {code: 'JOURNAL_ARGUMENT'});
  return n * 1000;
}

// Publish a uniquely named claim BEFORE looking for others (the rule of journal-file's root
// lock): of simultaneous claimants at most one sees no other live claim. A claim is stale when
// its process is gone, or it is this PID from an earlier process start. An unknown live PID
// (also a reused one) blocks. Returns the release function, or null when another drainer lives.
const claims = new Set();
process.once('exit', () => { for (const release of claims) release(); });
function claimDrain(dir) {
  const name = `.drain-claim-${process.pid}-${born}-${randomUUID()}`, file = path.join(dir, name);
  const drop = p => { try { fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
  fs.closeSync(fs.openSync(file, 'wx', 0o600));
  try {
    for (const other of fs.readdirSync(dir)) {
      if (other === name || !other.startsWith('.drain-claim-')) continue;
      const m = /^\.drain-claim-(\d+)-(\d+)-[a-f0-9-]+$/.exec(other);
      let live = true;
      if (m && Number(m[1]) === process.pid) live = Number(m[2]) >= born;
      else if (m) { try { process.kill(Number(m[1]), 0); } catch (e) { live = e.code !== 'ESRCH'; } }
      if (live) { drop(file); return null; }
      drop(path.join(dir, other));
    }
  } catch (e) { drop(file); throw e; }
  const release = () => { claims.delete(release); try { fs.unlinkSync(file); } catch { /* already gone */ } };
  claims.add(release);
  return release;
}

export function openJournalDrain({journal, env = process.env, now = Date.now, sleep = realSleep, random = Math.random,
  log = () => {}, point = () => {}, fetchImpl, publishers = {}, baseMs = 1000, capMs = 300000, pollMs = 5000,
  lockTries = 6, lockDelayMs = 50, stopMs = 10000} = {}) {
  if (!journal) return null; // no node:sqlite: the journal layer already said so once
  const waitMs = minAgeMs(env);
  const states = new Map(), clients = new Map();
  let current = null, timer = null, started = false, stopping = false, stopped = false, lockRetries = 0;
  let release = null, lockedOut = false;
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
  async function step(s, flush) {
    const st = state(s.id);
    const info = await locked(() => journal.status(s.id));
    // Acknowledged rows are garbage wherever they come from (also a kill between ack and prune).
    if (info.acked && now() >= st.next) { await locked(() => journal.prune(s.id)); point('pruned', null); }
    if (st.halted || now() < st.next) return false;
    if (!info.sealed && !info.uploaded) {
      // idle: nothing read further, nothing sent (an earlier journal_io / journal_locked is over)
      if (!info.unsealed) { st.failures = 0; st.error = null; st.next = 0; return false; }
      const age = now() - info.oldest_ms;
      // Not full and still young: wait, so a trickle becomes a few commits. A clock that went
      // backwards must not hold records for ever.
      if (!flush && !info.full && age >= 0 && age < waitMs) return false;
    }
    let [id] = await locked(() => journal.pending(s.id));
    if (!id) {
      const sealed = await locked(() => journal.seal(s.id));
      if (!sealed) return false;
      id = sealed.id;
      point('sealed', id);
    }
    const batch = await locked(() => journal.read(id));
    if (batch.state === 'sealed') {
      if (flush ? stopped : stopping) return false;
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

  function claimed() {
    if (release || !journal.dir) return true;
    release = claimDrain(journal.dir);
    lockedOut = !release;
    return !lockedOut;
  }
  function unclaim() { if (release) { release(); release = null; } }
  async function pass(flush = false) {
    if (!claimed()) return false;
    let progress = false;
    for (const s of await locked(() => journal.bound())) {
      if (flush ? stopped : stopping) break;
      try { progress = await step(s, flush) || progress; } catch (e) {
        if (e?.code === 'JOURNAL_CLOSED') break;
        const st = state(s.id);
        // A busy or full disk under mark / ack / prune passes: wait and repeat the same step.
        if (e?.code === 'JOURNAL_LOCKED') backoff(st, 'journal_locked');
        else if (e?.code === 'JOURNAL_IO') backoff(st, 'journal_io');
        else if (typeof e?.code === 'string' && e.code.startsWith('JOURNAL_')) halt(s, st, e.code.toLowerCase());
        else backoff(st, 'drain_error');
      }
    }
    return progress;
  }
  // Never two passes at once: writers are serialized per destination (row 9 requires it).
  function run(flush) {
    current = pass(flush).catch(() => false).finally(() => { current = null; if (stopped) unclaim(); });
    return current;
  }
  function tick() { return current ?? (stopping ? Promise.resolve(false) : run(false)); }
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
    // Bind through here: a file root is resolved once (journal-file bindFileRoot) and the
    // resolved path is stored with the stream, so a later redirect of the path is noticed.
    async bind(sink, config) {
      let d = config;
      if (d?.kind === 'file' && d.realPath === undefined && typeof d.path === 'string' && path.isAbsolute(d.path)) {
        fs.mkdirSync(d.path, {recursive: true, mode: 0o700});
        d = bindFileRoot(d.path);
      }
      return locked(() => journal.bind(sink, d));
    },
    // The next attempt builds a new client: a 401 / 403 pause of the old one is not kept.
    resume(stream) {
      const st = state(stream); st.halted = st.error = null; st.failures = 0; st.next = 0;
      clients.delete(stream);
    },
    // Safe point: an in-flight publish finishes together with its local acknowledgement, then
    // waiting records are sealed and sent once more (clean stop), all within stopMs. After
    // that the wait ends and a batch still on the wire stays sealed for the next start.
    async stop() {
      if (stopped) return {clean: !current};
      stopping = true;
      clearTimeout(timer); timer = null;
      let t;
      const timeout = new Promise(done => { t = setTimeout(() => done(false), stopMs); t.unref?.(); });
      const work = (async () => {
        if (current) await current;
        while (!stopped && await run(true));
        return true;
      })();
      const clean = await Promise.race([work, timeout]);
      clearTimeout(t);
      stopped = true;
      if (!current) unclaim();
      return {clean};
    },
    status() {
      return {running: started && !stopping, code: lockedOut ? 'drain_locked' : null, lock_retries: lockRetries,
        streams: journal.bound().map(s => {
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
  let journal, drain;
  try {
    journal = openJournalBatch({dir, env, log});
    drain = openJournalDrain({journal, env, log});
  } catch (e) {
    // A journal that cannot be opened must not stop the runner.
    try { journal?.close(); } catch { /* not open */ }
    log(`journal drain (test switch): not started (${String(e?.code || 'error')})`);
    return null;
  }
  if (!drain) return null;
  process.once('exit', () => { try { journal.close(); } catch { /* already closed */ } });
  drain.start();
  log('journal drain (test switch): started');
  return {drain, journal};
}
