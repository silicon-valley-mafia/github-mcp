import { policyDigests } from './policy-digest.js';
// Private comparison store. No access to Worker bindings, KV or alarms.
// Slice UTF-8 bytes, not JS characters. Decode once, after joining the blobs.
export const PART_BYTES = 256 * 1024;
// Match the maximum KV value. Bound the allocation as well as the hash.
const MAX_BYTES = 25 * 1024 * 1024;
async function sha256(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export class PolicyBookCore {
  #storage;
  constructor({ storage }) {
    this.#storage = storage;
    storage.sql.exec('CREATE TABLE IF NOT EXISTS book_stats (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS book_seed (id INTEGER PRIMARY KEY CHECK(id=1), seeded_at TEXT NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS book_head (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, digest TEXT NOT NULL, size INTEGER NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS book_parts (seq INTEGER PRIMARY KEY, body BLOB NOT NULL)');
  }
  #head() {
    return this.#storage.sql.exec('SELECT version,digest,size FROM book_head WHERE id=1').toArray()[0]
      ?? { version: 0, digest: null, size: 0 };
  }
  async read() {
    // Capture one synchronous snapshot before the asynchronous integrity check.
    const { version, digest, size } = this.#head();
    if (!version) return { version, digest, text: null };
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const { body } of this.#storage.sql.exec('SELECT body FROM book_parts ORDER BY seq').toArray()) {
      bytes.set(new Uint8Array(body), offset);
      offset += body.byteLength;
    }
    if (offset !== size || await sha256(bytes) !== digest) throw new Error('Invalid policy snapshot');
    return { version, digest, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  }
  #stats() {
    const row = this.#storage.sql.exec('SELECT body FROM book_stats WHERE id=1').toArray()[0];
    return row ? JSON.parse(row.body) : {followed:0,gap:0,would_conflict:0,seed_equal:null,bases:[]};
  }
  #saveStats(stats) {
    this.#storage.sql.exec('INSERT OR REPLACE INTO book_stats VALUES (1,?)',JSON.stringify(stats));
  }
  async observe(baseDigest, text, kind, readKV) {
    if (typeof kind !== 'string' || (baseDigest !== null && !/^[a-f0-9]{64}$/.test(baseDigest))) throw new Error('Invalid observation');
    const applied = await this.#write(baseDigest,text,false,'observe');
    if (applied.committed) return {followed:true};
    // Never replay the late payload. Repair from KV only if the Book has not
    // advanced while the read was outstanding. Failure leaves the gap visible.
    const fresh = await readKV();
    if (this.#head().version !== applied.version) return {followed:false,reseeded:false};
    const result = await this.seed(fresh);
    return {followed:false,reseeded:result.changed};
  }
  status() {
    const {version:revision,digest} = this.#head();
    const last_seed_at = this.#storage.sql.exec('SELECT seeded_at FROM book_seed WHERE id=1').toArray()[0]?.seeded_at ?? null;
    const {followed,gap,would_conflict,seed_equal} = this.#stats();
    return {mode:'kv',revision,digest,last_seed_at,counters:{followed,gap,would_conflict,seed_equal}};
  }
  async digests(knownIds = []) {
    // Capture metadata and parts in the same synchronous turn.
    const status = this.status();
    const {text} = await this.read();
    const {connections} = await policyDigests(text ?? '{"connections":{}}',knownIds);
    if (Object.keys(connections).some(id => !/^[a-f0-9]{16}$/.test(id))) throw new Error('Invalid connection ID');
    return {...status,connections};
  }
  async seed(text, cron = false) {
    // Validate without regenerating the document. Never replace a good copy
    // with an absent or malformed KV response. No row hashing on cron.
    if (typeof text !== 'string') throw new TypeError('Expected profiles text');
    let rows;
    try { rows = JSON.parse(text).connections; } catch { throw new Error('Invalid profiles document'); }
    if (!rows || typeof rows !== 'object' || Array.isArray(rows) ||
        Object.keys(rows).some(id => !/^[a-f0-9]{16}$/.test(id))) throw new Error('Invalid profiles document');
    return this.#write(this.#head().digest, text, true, cron ? 'cron' : null);
  }
  async commit(baseDigest, text, onCommit) {
    return this.#write(baseDigest, text, false, null, onCommit);
  }
  async #write(baseDigest, text, seed, operation = null, onCommit) {
    if (typeof text !== 'string' || /[\uD800-\uDFFF]/u.test(text)) throw new TypeError('Expected well-formed policy text');
    if (text.length > MAX_BYTES) throw new RangeError('Policy exceeds 25 MiB');
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > MAX_BYTES) throw new RangeError('Policy exceeds 25 MiB');
    const digest = await sha256(bytes);
    // Never trust a head read before hashing: another RPC may have won.
    const { sql } = this.#storage;
    return this.#storage.transactionSync(() => {
      const head = this.#head();
      if (operation === 'observe') {
        const stats = this.#stats();
        if (head.digest === baseDigest) stats.followed++;
        else {
          stats.gap++;
          // Reusing a recently consumed base suggests overlapping writers;
          // missing or reordered observations alone are not proof of a race.
          if (stats.bases.includes(baseDigest)) stats.would_conflict++;
        }
        stats.bases = [baseDigest,...stats.bases].slice(0,32);
        this.#saveStats(stats);
      }
      if (operation === 'cron') {
        const stats = this.#stats();
        const equal = head.digest === digest;
        if (stats.seed_equal !== equal) {
          stats.seed_equal = equal;
          this.#saveStats(stats);
        }
      }
      if (seed && digest === head.digest) return {...this.status(),changed:false};
      if (seed && baseDigest !== head.digest) throw new Error('Concurrent seed');
      if (baseDigest !== head.digest) return { committed: false, version: head.version, digest: head.digest };
      const version = head.version + 1;
      if (!Number.isSafeInteger(version)) throw new RangeError('Policy version exhausted');
      sql.exec('DELETE FROM book_parts');
      for (let i = 0; i < bytes.length; i += PART_BYTES) {
        sql.exec('INSERT INTO book_parts VALUES (?,?)', i / PART_BYTES, bytes.slice(i, i + PART_BYTES).buffer);
      }
      sql.exec('INSERT OR REPLACE INTO book_head VALUES (1,?,?,?)', version, digest, bytes.length);
      if (seed) {
        sql.exec('INSERT OR REPLACE INTO book_seed VALUES (1,?)',new Date().toISOString());
        return {...this.status(),changed:true};
      }
      // Local callback only, never supplied by an RPC caller. Failure rolls back both records.
      if (onCommit) onCommit({version,digest});
      return { committed: true, version, digest };
    });
  }
}
