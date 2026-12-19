// One synchronous SQL store per PC. No transport, timers, KV or Worker bindings.
export const INBOX_DEFAULTS = Object.freeze({records:1000, bytes:2097152, daily:1000});
const encoder = new TextEncoder();
const size = text => encoder.encode(text).length;
const hex = s => typeof s === 'string' && /^[a-f0-9]{32}$/.test(s);
const uuid = () => crypto.randomUUID().replaceAll('-', '');
const nat = n => Number.isSafeInteger(n) && n >= 0;
const iso = s => typeof s === 'string' && s.length === 24 &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const fail = code => ({ok:false, code});
const plain = o => !!o && Object.getPrototypeOf(o) === Object.prototype;
const keys = (o, allowed) => plain(o) && Object.keys(o).every(k => allowed.includes(k));

export function inboxLimits(options = {}) {
  const limits = {...INBOX_DEFAULTS};
  if (!keys(options, Object.keys(limits))) throw new RangeError('Invalid inbox settings');
  for (const [k,v] of Object.entries(options)) {
    // Leave room for a maximum-sized event plus a gap even at the minimum.
    if (!nat(v) || v < (k === 'bytes' ? 4096 : 1) || v > limits[k])
      throw new RangeError('Invalid inbox limit');
    limits[k] = v;
  }
  return Object.freeze(limits);
}

// Accept the audit projection, never a request. Rebuild from scalar fields:
// never serialize an input object, nested arguments or a custom toJSON.
const fields = ['at','conn','tool','effect','decision','code','repo','branch','path','trace'];
const sensitive = /gh[pousr]_|github_pat_|bearer\s|basic\s|authorization:|(?:token|secret|password|api[_-]?key)\s*[:=]|-----BEGIN |eyJ[\w-]+\.[\w-]+\./i;
function project(event) {
  if (!keys(event,['id','at','body']) || !hex(event.id) || !iso(event.at) ||
      !keys(event.body,fields)) return fail('bad_record');
  const body = {};
  for (const k of fields) {
    const v = event.body[k];
    if (v === undefined) continue;
    if (typeof v !== 'string' || sensitive.test(v) || /[\u0000-\u001f]/.test(v)) return fail('bad_record');
    body[k] = v;
  }
  if (body.at !== event.at || !/^[0-9a-f]{16}$/.test(body.conn || '') ||
      !['deny','rate'].includes(body.decision) || !body.code ||
      body.code.toLowerCase() === 'pc_offline' || (body.trace !== undefined && !hex(body.trace)))
    return fail('bad_record');
  const text = JSON.stringify(body);
  return size(text) > 2048 ? fail('too_large') : {id:event.id, at:event.at, text};
}

function proof(r) {
  return keys(r,['first','last','sha256']) && nat(r.first) && r.first > 0 &&
    nat(r.last) && r.last >= r.first && typeof r.sha256 === 'string' && /^[a-f0-9]{64}$/.test(r.sha256)
    ? JSON.stringify({first:r.first,last:r.last,sha256:r.sha256}) : null;
}

export class PcAuditInboxStore {
  #storage; #limits; #now; #ready = false;
  // Only increments since the last durable checkpoint. One live owner per store.
  #extra = 0;
  #last;
  constructor(storage, settings = {}, now = Date.now) {
    this.#storage = storage;
    this.#limits = inboxLimits(settings);
    this.#now = now;
    try {
      storage.transactionSync(() => {
        const tables = this.#sql("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('meta','records')");
        if (tables.length) {
          if (tables.length !== 2) throw Error();
          // Occupancy is committed with each change. Only seek the two
          // integer-key endpoints on wake; never read the waiting bodies.
          const m = this.#meta();
          const [first] = this.#sql('SELECT seq FROM records ORDER BY seq LIMIT 1');
          const [last] = this.#sql('SELECT seq FROM records ORDER BY seq DESC LIMIT 1');
          if (m.rows ? first?.seq !== m.released_through+1 || last?.seq !== m.next_seq-1 : first) throw Error();
          return;
        }
        this.#sql(`CREATE TABLE meta(k INTEGER PRIMARY KEY CHECK(k=1), schema INTEGER NOT NULL,
          stream TEXT NOT NULL, next_seq INTEGER NOT NULL, released_through INTEGER NOT NULL,
          rows INTEGER NOT NULL, bytes INTEGER NOT NULL, day TEXT NOT NULL, day_admitted INTEGER NOT NULL,
          gap_count INTEGER NOT NULL, gap_first_at TEXT, gap_last_at TEXT, gap_code TEXT,
          checkpoint INTEGER, last_receipt TEXT)`);
        this.#sql('CREATE TABLE records(seq INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,at TEXT NOT NULL,body TEXT NOT NULL)');
        this.#sql('INSERT INTO meta VALUES (1,1,?,1,0,0,0,?,0,0,NULL,NULL,NULL,NULL,NULL)',uuid(),this.#day());
      });
      this.#ready = true;
    } catch { /* Do not repair or reset an existing stream. */ }
  }
  #day() { return new Date(this.#now()).toISOString().slice(0,10); }
  #sql(q,...args) { return this.#storage.sql.exec(q,...args).toArray(); }
  #meta() {
    const [m] = this.#sql('SELECT * FROM meta WHERE k=1');
    if (!m || m.schema !== 1 || !hex(m.stream) ||
        ![m.rows,m.bytes,m.next_seq,m.released_through,m.day_admitted,m.gap_count].every(nat) ||
        m.next_seq !== m.released_through + m.rows + 1 || m.rows > INBOX_DEFAULTS.records+1 ||
        m.bytes > INBOX_DEFAULTS.bytes || !!m.rows !== !!m.bytes || m.day_admitted > INBOX_DEFAULTS.daily ||
        !iso(m.day+'T00:00:00.000Z') ||
        (m.gap_count ? (!iso(m.gap_first_at) || !iso(m.gap_last_at) || !nat(m.checkpoint) ||
          !['inbox_full','day_limit','unrecordable'].includes(m.gap_code)) :
          [m.gap_first_at,m.gap_last_at,m.gap_code,m.checkpoint].some(x => x !== null)) ||
        (m.released_through ? (!m.last_receipt || !proof(JSON.parse(m.last_receipt)) ||
          JSON.parse(m.last_receipt).last !== m.released_through) : m.last_receipt !== null)) throw Error();
    return m;
  }
  #run(fn) {
    if (!this.#ready) return fail('unavailable');
    try { return fn(); } catch { return fail('unavailable'); }
  }
  submit(event) {
    return this.#run(() => {
      const e = project(event);
      let extra = this.#extra, last = this.#last;
      const result = this.#storage.transactionSync(() => {
        const m = this.#meta(), stream = m.stream;
        const [existing] = e.code ? [] : this.#sql('SELECT seq FROM records WHERE id=?',e.id);
        if (existing) return {ok:true,stream,seq:existing.seq,duplicate:true};
        const day = this.#day(), daily = day === m.day ? m.day_admitted : 0;
        const gap = m.gap_count ? JSON.stringify({decision:'gap',code:m.gap_code,
          count:m.gap_count+extra,first_at:m.gap_first_at,last_at:last ?? m.gap_last_at,at_least:true}) : '';
        const bytes = m.bytes + size(gap) + (e.code ? 0 : size(e.text));
        const code = e.code ? 'unrecordable' : daily >= this.#limits.daily ? 'day_limit' :
          m.rows >= this.#limits.records || bytes > this.#limits.bytes ? 'inbox_full' : null;
        if (code) {
          const now = this.#now();
          // Never retain any part of a rejected projection, even its timestamp.
          const when = e.code ? new Date(now).toISOString() : e.at;
          if (!gap || now-m.checkpoint >= 60000) {
            this.#sql(`UPDATE meta SET gap_count=?,gap_first_at=COALESCE(gap_first_at,?),
              gap_last_at=?,gap_code=COALESCE(gap_code,?),checkpoint=?,day=?,day_admitted=? WHERE k=1`,
              m.gap_count+extra+1,when,when,code,now,day,daily);
            extra = 0; last = undefined;
          } else { extra++; last = when; }
          return fail(e.code || code);
        }
        let seq = m.next_seq;
        if (gap) this.#sql('INSERT INTO records VALUES (?,?,?,?)',seq++,uuid(),last ?? m.gap_last_at,gap);
        if (!nat(seq+1)) throw Error();
        this.#sql('INSERT INTO records VALUES (?,?,?,?)',seq,e.id,e.at,e.text);
        this.#sql(`UPDATE meta SET next_seq=?,rows=?,bytes=?,day=?,day_admitted=?,
          gap_count=0,gap_first_at=NULL,gap_last_at=NULL,gap_code=NULL,checkpoint=NULL WHERE k=1`,
          seq+1,m.rows+(gap ? 2 : 1),bytes,day,daily+1);
        extra = 0; last = undefined;
        return {ok:true,stream,seq,duplicate:false};
      });
      // Do not lose in-memory counts if either insert or the commit failed.
      this.#extra = extra; this.#last = last;
      return result;
    });
  }
  peek(options = {}) {
    if (!plain(options)) return fail('bad_range');
    const {after=0,limit=128} = options;
    return this.#run(() => {
      const m = this.#meta();
      if (!nat(after) || !nat(limit) || !limit) return fail('bad_range');
      const records = [];
      let bytes = 2; // JSON array, including envelopes, commas and brackets.
      for (const r of this.#sql('SELECT * FROM records WHERE seq>? ORDER BY seq LIMIT ?',after,Math.min(limit,128))) {
        const record = {...r,body:JSON.parse(r.body)};
        bytes += size(JSON.stringify(record)) + (records.length ? 1 : 0);
        if (bytes > 262144) break;
        records.push(record);
      }
      return {stream:m.stream,records,released_through:m.released_through,
        more:(records.at(-1)?.seq ?? Math.max(after,m.released_through)) < m.next_seq-1};
    });
  }
  release(options = {}) {
    if (!plain(options)) return fail('bad_receipt');
    const {stream,through,receipt} = options;
    return this.#run(() => this.#storage.transactionSync(() => {
      const m = this.#meta();
      if (stream !== m.stream) return fail('wrong_stream');
      if (!nat(through) || !through || through < m.released_through || through >= m.next_seq) return fail('bad_range');
      const text = proof(receipt);
      if (!text || receipt.last !== through) return fail('bad_receipt');
      if (through === m.released_through) return text === m.last_receipt ?
        {ok:true,released:0,released_through:through} : fail('bad_receipt');
      if (receipt.first !== m.released_through+1) return fail('bad_receipt');
      const released = through-m.released_through;
      const [a] = this.#sql('SELECT COUNT(*) AS n,SUM(length(CAST(body AS BLOB))) AS bytes FROM records WHERE seq<=?',through);
      if (a.n !== released || a.bytes > m.bytes || (released === m.rows && a.bytes !== m.bytes)) throw Error();
      this.#sql('DELETE FROM records WHERE seq<=?',through);
      this.#sql('UPDATE meta SET rows=rows-?,bytes=bytes-?,released_through=?,last_receipt=? WHERE k=1',
        released,a.bytes,through,text);
      return {ok:true,released,released_through:through};
    }));
  }
  status() {
    return this.#run(() => {
      const m = this.#meta(), day = this.#day();
      const [first] = this.#sql('SELECT at FROM records ORDER BY seq LIMIT 1');
      return {stream:m.stream,rows:m.rows,bytes:m.bytes,oldest_at:first?.at ?? null,
        next_seq:m.next_seq,released_through:m.released_through,day,
        day_admitted:m.day === day ? m.day_admitted : 0,gap_count:m.gap_count+this.#extra};
    });
  }
}
