// Private, unseeded document store. No access to Worker bindings, KV or alarms.
// Slice UTF-8 bytes, not JS characters. Decode once, after joining the blobs.
export const PART_BYTES = 256 * 1024;
async function sha256(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export class PolicyBookCore {
  #storage;
  constructor({ storage }) {
    this.#storage = storage;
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
  async commit(baseDigest, text) {
    if (typeof text !== 'string' || /[\uD800-\uDFFF]/u.test(text)) throw new TypeError('Expected well-formed policy text');
    const bytes = new TextEncoder().encode(text);
    const digest = await sha256(bytes);
    // Never trust a head read before hashing: another RPC may have won.
    const { sql } = this.#storage;
    return this.#storage.transactionSync(() => {
      const head = this.#head();
      if (baseDigest !== head.digest) return { committed: false, version: head.version, digest: head.digest };
      const version = head.version + 1;
      if (!Number.isSafeInteger(version)) throw new RangeError('Policy version exhausted');
      sql.exec('DELETE FROM book_parts');
      for (let i = 0; i < bytes.length; i += PART_BYTES) {
        sql.exec('INSERT INTO book_parts VALUES (?,?)', i / PART_BYTES, bytes.slice(i, i + PART_BYTES).buffer);
      }
      sql.exec('INSERT OR REPLACE INTO book_head VALUES (1,?,?,?)', version, digest, bytes.length);
      return { committed: true, version, digest };
    });
  }
}
