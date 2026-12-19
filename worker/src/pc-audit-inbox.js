// One synchronous SQL store per PC. No transport, timers, KV or Worker bindings.
export const INBOX_DEFAULTS = Object.freeze({records:4000, bytes:8388608, softRecords:750, softBytes:6291456});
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
  limits.softRecords = Math.min(limits.records,limits.softRecords);
  limits.softBytes = Math.min(limits.bytes,limits.softBytes);
  return Object.freeze(limits);
}

// Accept the audit projection, never a request. Rebuild from scalar fields:
// never serialize an input object, nested arguments or a custom toJSON.
const fields = ['at','conn','tool','effect','decision','code','repo','branch','path','trace'];
const sensitive = /gh[pousr]_|github_pat_|bearer\s|basic\s|authorization:|(?:token|secret|password|api[_-]?key)\s*[:=]|-----BEGIN |eyJ[\w-]+\.[\w-]+\./i;
export function projectInboxEvent(event) {
  if (!keys(event,['id','at','body','n','at_least']) || !hex(event.id) || !iso(event.at) ||
      (event.n !== undefined && (!nat(event.n) || !event.n)) ||
      (event.at_least !== undefined && typeof event.at_least !== 'boolean') ||
      !keys(event.body,fields)) return fail('bad_record');
  const body = {};
  for (const k of fields) {
    const v = event.body[k];
    if (v === undefined) continue;
    if (typeof v !== 'string' || sensitive.test(v) || /[\u0000-\u001f]/.test(v)) return fail('bad_record');
    body[k] = v;
  }
  if (body.at !== event.at || !/^[0-9a-f]{16}$/.test(body.conn || '') ||
      !['deny','rate','refuse','offline','unknown'].includes(body.decision) || !body.code ||
      (body.trace !== undefined && !hex(body.trace)))
    return fail('bad_record');
  const text = JSON.stringify(body);
  return size(text) > 2048 ? fail('too_large') :
    {id:event.id,at:event.at,body,n:event.n ?? 1,at_least:event.at_least ?? false};
}

const levelOf = daily => daily < 2000 ? 1 : daily < 4000 ? 2 : 3;
function group(e,level) {
  const body = {...e.body};
  const anonymous = body.conn === '0000000000000000' && ['bad_key','missing_key','unmapped'].includes(body.code);
  if (level > 1) {
    delete body.repo; delete body.branch; delete body.path; delete body.effect;
  }
  if (level === 3 && !anonymous) delete body.tool;
  const {at,trace,...key} = body;
  const window = Math.floor(Date.parse(at) / (anonymous ? 3600000 : [0,60000,600000,3600000][level]));
  return {key:JSON.stringify([level,window,key]),text:JSON.stringify(body)};
}
function checkGaps(m) {
  const reasons = JSON.parse(m.reasons);
  if (!keys(reasons,['inbox_full','unrecordable','archive_failed','day_limit'])) throw Error();
  let total = 0;
  for (const r of Object.values(reasons)) {
    if (!keys(r,['count','first_at','last_at']) || !nat(r.count) || !r.count ||
        !iso(r.first_at) || !iso(r.last_at)) throw Error();
    total += r.count;
  }
  if (total !== m.gap_count) throw Error();
  return reasons;
}

function proof(r) {
  return keys(r,['first','last','sha256']) && nat(r.first) && r.first > 0 &&
    nat(r.last) && r.last >= r.first && typeof r.sha256 === 'string' && /^[a-f0-9]{64}$/.test(r.sha256)
    ? JSON.stringify({first:r.first,last:r.last,sha256:r.sha256}) : null;
}

export class PcAuditInboxStore {
  #storage; #limits; #now; #ready = false;
  #open = new Map();
  #recent = new Map();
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
          const m = this.#meta(true);
          if (m.schema === 1) this.#upgrade(m);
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
        this.#upgrade(this.#meta(true));
      });
      this.#ready = true;
    } catch { /* Do not repair or reset an existing stream. */ }
  }
  #day() { return new Date(this.#now()).toISOString().slice(0,10); }
  #sql(q,...args) { return this.#storage.sql.exec(q,...args).toArray(); }
  #upgrade(m) {
    // Keep every original body byte, id, receipt and frontier. Sparse counters
    // avoid rewriting the queue and make a repeat a single primary-key write.
    const reasons = m.gap_count ? {[m.gap_code]:{count:m.gap_count,
      first_at:m.gap_first_at,last_at:m.gap_last_at}} : {};
    this.#sql("ALTER TABLE meta ADD COLUMN reasons TEXT NOT NULL DEFAULT '{}'");
    this.#sql('ALTER TABLE meta ADD COLUMN sealed_batch TEXT');
    this.#sql(`CREATE TABLE folds(seq INTEGER PRIMARY KEY REFERENCES records(seq) ON DELETE CASCADE,
      n INTEGER NOT NULL,last_at TEXT NOT NULL,level INTEGER NOT NULL,at_least INTEGER NOT NULL)`);
    this.#sql('UPDATE meta SET schema=2,reasons=? WHERE k=1',JSON.stringify(reasons));
  }
  #meta(upgrading=false) {
    const [m] = this.#sql('SELECT * FROM meta WHERE k=1');
    if (!m || !(m.schema === 2 || (upgrading && m.schema === 1)) || !hex(m.stream) ||
        ![m.rows,m.bytes,m.next_seq,m.released_through,m.day_admitted,m.gap_count].every(nat) ||
        m.next_seq !== m.released_through + m.rows + 1 || m.rows > INBOX_DEFAULTS.records+1 ||
        m.bytes > INBOX_DEFAULTS.bytes || !!m.rows !== !!m.bytes ||
        !iso(m.day+'T00:00:00.000Z') ||
        (m.gap_count ? (!iso(m.gap_first_at) || !iso(m.gap_last_at) || !nat(m.checkpoint) ||
          !['inbox_full','day_limit','unrecordable','archive_failed'].includes(m.gap_code)) :
          [m.gap_first_at,m.gap_last_at,m.gap_code,m.checkpoint].some(x => x !== null)) ||
        (m.released_through ? (!m.last_receipt || !proof(JSON.parse(m.last_receipt)) ||
          JSON.parse(m.last_receipt).last !== m.released_through) : m.last_receipt !== null)) throw Error();
    if (m.schema === 2) m.byReason = checkGaps(m);
    return m;
  }
  #run(fn) {
    if (!this.#ready) return fail('unavailable');
    try { return fn(); } catch { return fail('unavailable'); }
  }
  #gap(m,code,at,n) {
    const r = m.byReason[code] ??= {count:0,first_at:at};
    r.count += n; r.last_at = at;
    if (!nat(m.gap_count+n)) throw Error();
    this.#sql(`UPDATE meta SET gap_count=?,gap_first_at=COALESCE(gap_first_at,?),
      gap_last_at=?,gap_code=COALESCE(gap_code,?),checkpoint=?,reasons=? WHERE k=1`,
      m.gap_count+n,at,at,code,this.#now(),JSON.stringify(m.byReason));
  }
  // Count missing events, not transport attempts. Never accepts arbitrary detail.
  archiveGap(n=1) {
    if (!nat(n) || !n) return fail('bad_record');
    return this.#run(()=>this.#storage.transactionSync(()=>{
      this.#gap(this.#meta(),'archive_failed',new Date(this.#now()).toISOString(),n);
      return {ok:true};
    }));
  }
  submit(event) {
    return this.#run(() => {
      const e = projectInboxEvent(event);
      let opened, folded;
      const result = this.#storage.transactionSync(() => {
        const m = this.#meta(), stream = m.stream;
        if (e.code) {
          this.#gap(m,'unrecordable',new Date(this.#now()).toISOString(),nat(event?.n) && event.n || 1);
          return e;
        }
        const recent = this.#recent.get(e.id);
        if (recent > m.released_through) return {ok:true,stream,seq:recent,duplicate:true};
        const [existing] = this.#sql('SELECT seq FROM records WHERE id=?',e.id);
        if (existing) return {ok:true,stream,seq:existing.seq,duplicate:true};
        const day = this.#day(), daily = day === m.day ? m.day_admitted : 0;
        const level = levelOf(daily), {key,text} = group(e,level);
        const prior = this.#open.get(key);
        const merge = prior && prior.seq > m.released_through && nat(prior.n+e.n);
        const gap = m.gap_count ? JSON.stringify({decision:'gap',code:m.gap_code,count:m.gap_count,
          first_at:m.gap_first_at,last_at:m.gap_last_at,at_least:true,reasons:m.byReason}) : '';
        const bytes = m.bytes + size(gap) + size(text);
        if (!merge && (m.rows >= this.#limits.records || bytes > this.#limits.bytes)) {
          this.#gap(m,'inbox_full',e.at,e.n);
          return fail('inbox_full');
        }
        let seq = m.next_seq;
        if (merge) seq = prior.seq;
        else {
          if (gap) this.#sql('INSERT INTO records VALUES (?,?,?,?)',seq++,uuid(),m.gap_last_at,gap);
          if (!nat(seq+1)) throw Error();
          this.#sql('INSERT INTO records VALUES (?,?,?,?)',seq,e.id,e.at,text);
          this.#sql(`UPDATE meta SET next_seq=?,rows=?,bytes=?,day=?,day_admitted=?,
            gap_count=0,gap_first_at=NULL,gap_last_at=NULL,gap_code=NULL,checkpoint=NULL,reasons='{}' WHERE k=1`,
            seq+1,m.rows+(gap ? 2 : 1),bytes,day,daily+1);
        }
        folded = merge;
        opened = {key,seq,n:merge ? prior.n+e.n : e.n,
          last:merge && prior.last>e.at ? prior.last : e.at,least:e.at_least || !!(merge && prior.least)};
        if (merge || level!==1 || e.n!==1 || e.at_least)
          this.#sql(`INSERT INTO folds VALUES (?,?,?,?,?) ON CONFLICT(seq) DO UPDATE SET
            n=excluded.n,last_at=excluded.last_at,at_least=excluded.at_least`,
            seq,opened.n,opened.last,level,Number(opened.least));
        return {ok:true,stream,seq,duplicate:false};
      });
      if (opened) {
        this.#open.set(opened.key,opened);
        if (folded) this.#recent.set(e.id,opened.seq);
        if (this.#recent.size > 256) this.#recent.delete(this.#recent.keys().next().value);
      }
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
      const closed = new Set();
      for (const r of this.#sql(`SELECT r.*,f.n,f.last_at,f.level,f.at_least FROM records r
        LEFT JOIN folds f ON f.seq=r.seq WHERE r.seq>? ORDER BY r.seq LIMIT ?`,after,Math.min(limit,128))) {
        const body = JSON.parse(r.body);
        if (body.decision!=='gap') Object.assign(body,{n:r.n ?? 1,last_at:r.last_at ?? r.at,
          level:r.level ?? 1,at_least:!!r.at_least});
        const record = {seq:r.seq,id:r.id,at:r.at,body};
        bytes += size(JSON.stringify(record)) + (records.length ? 1 : 0);
        if (bytes > 262144) break;
        records.push(record);
        closed.add(r.seq);
      }
      for (const [k,v] of this.#open) if (closed.has(v.seq)) this.#open.delete(k);
      return {stream:m.stream,records,released_through:m.released_through,
        more:(records.at(-1)?.seq ?? Math.max(after,m.released_through)) < m.next_seq-1};
    });
  }
  // Only the alarm engine can supply the exact seal to the release transaction.
  archiveSeal() { return this.#meta().sealed_batch; }
  openGroups() { return this.#open.size; }
  abandonSeal(expected) {
    return this.#run(()=>this.#storage.transactionSync(()=>{
      if (!expected || this.archiveSeal()!==expected) return fail('stale_seal');
      this.#sql('UPDATE meta SET sealed_batch=NULL WHERE k=1');
      return {ok:true};
    }));
  }
  seal(batch) {
    const m=this.#meta();
    if (m.sealed_batch || batch.stream!==m.stream || batch.first!==m.released_through+1 ||
        batch.last>=m.next_seq || batch.last<batch.first) throw Error();
    this.#sql('UPDATE meta SET sealed_batch=? WHERE k=1',JSON.stringify(batch));
  }
  release(options = {}, seal = null) {
    if (!plain(options)) return fail('bad_receipt');
    const {stream,through,receipt} = options;
    const result = this.#run(() => this.#storage.transactionSync(() => {
      const m = this.#meta();
      if (stream !== m.stream) return fail('wrong_stream');
      if (!nat(through) || !through || through < m.released_through || through >= m.next_seq) return fail('bad_range');
      const text = proof(receipt);
      if (!text || receipt.last !== through) return fail('bad_receipt');
      if (through === m.released_through) return text === m.last_receipt ?
        {ok:true,released:0,released_through:through} : fail('bad_receipt');
      if (m.sealed_batch!==seal) return fail('archive_pending');
      if (seal) {
        const batch=JSON.parse(seal);
        if (batch.stream!==stream || batch.first!==receipt.first || batch.last!==through ||
            batch.sha256!==receipt.sha256) return fail('bad_receipt');
      }
      if (receipt.first !== m.released_through+1) return fail('bad_receipt');
      const released = through-m.released_through;
      const [a] = this.#sql('SELECT COUNT(*) AS n,SUM(length(CAST(body AS BLOB))) AS bytes FROM records WHERE seq<=?',through);
      if (a.n !== released || a.bytes > m.bytes || (released === m.rows && a.bytes !== m.bytes)) throw Error();
      this.#sql('DELETE FROM folds WHERE seq<=?',through);
      this.#sql('DELETE FROM records WHERE seq<=?',through);
      this.#sql('UPDATE meta SET rows=rows-?,bytes=bytes-?,released_through=?,last_receipt=?,sealed_batch=NULL WHERE k=1',
        released,a.bytes,through,text);
      return {ok:true,released,released_through:through};
    }));
    if (result.ok) for (const [k,v] of this.#open) if (v.seq<=through) this.#open.delete(k);
    return result;
  }
  status() {
    return this.#run(() => {
      const m = this.#meta(), day = this.#day();
      const [first] = this.#sql('SELECT at FROM records ORDER BY seq LIMIT 1');
      return {stream:m.stream,rows:m.rows,bytes:m.bytes,oldest_at:first?.at ?? null,
        next_seq:m.next_seq,released_through:m.released_through,day,
        day_admitted:m.day === day ? m.day_admitted : 0,level:levelOf(m.day === day ? m.day_admitted : 0),
        archive_due:m.rows>=this.#limits.softRecords || m.bytes>=this.#limits.softBytes,
        gap_count:m.gap_count,gaps:m.byReason};
    });
  }
}
