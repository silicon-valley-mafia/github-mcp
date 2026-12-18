// Optional row 4 producer; no production caller. Row 3 owns initialization, sealing and pruning.
import fs from 'node:fs';
import path from 'node:path';
import { journalAvailable, openJournal } from './journal-store.mjs';
const SQLite = journalAvailable().ok ? (await import('node:sqlite')).DatabaseSync : null;
const KiB = 1024, MiB = KiB * KiB;
// Both sinks together: 12 MiB charged, plus the sealed JSONL copy. Even if every
// charged byte is in a kind that JSON escapes sixfold, both copies cost <= 84 MiB.
// Leave space for envelopes, indexes and page slack; bound single-record batches too.
// Existing files retain their stored policy. Receipts supplied to the store are separate.
const defaults = Object.fromEntries(['audit','tail'].map(s => [s, {maxBytes: 6*MiB, maxRecords: 8192}]));
const err = (code, message, cause) => Object.assign(new Error(message, {cause}), {code});
const full = () => err('journal_full', 'journal capacity exhausted; no record evicted');
function integer(n, lo, hi) {
  if (!Number.isSafeInteger(n) || n < lo || n > hi) throw err('journal_config', 'invalid journal limit');
  return n;
}
function classify(e) {
  if (e.code?.startsWith('journal_')) return e;
  if ((e.errcode & 255) === 13 || e.code === 'ENOSPC') return full();
  if ([5,6].includes(e.errcode & 255) || /database (?:table |schema )?is locked/i.test(e.message))
    return err('journal_busy', 'journal writer busy; retry the unacknowledged group', e);
  return err('journal_io', 'journal write failed; no success acknowledged', e);
}
// UTF-8 bytes of the stored text (including JSON escaping) + a fixed metadata charge. The
// DB/WAL/SHM are shared; physical admission is separate from this per-sink logical measure.
const charge = (p) => `32+length(CAST(${p}sink AS BLOB))+length(CAST(${p}kind AS BLOB))+length(CAST(${p}body AS BLOB))`;
function configure(db, limits) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='writer_capacity'").get();
  const caps = Object.entries(limits ?? defaults);
  if (!caps.length || caps.length > 16) throw err('journal_config', 'configure 1 to 16 sinks');
  for (const [s,v] of caps) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(s) || !v) throw err('journal_config','invalid sink');
    integer(v.maxBytes, 1, 256*MiB); integer(v.maxRecords, 1, 1000000);
  }
  if (!exists) {
    db.exec('CREATE TABLE writer_capacity(sink TEXT PRIMARY KEY NOT NULL,max_bytes INTEGER NOT NULL,max_records INTEGER NOT NULL,used_bytes INTEGER NOT NULL DEFAULT 0,used_records INTEGER NOT NULL DEFAULT 0)');
    const add = db.prepare('INSERT INTO writer_capacity(sink,max_bytes,max_records) VALUES(?,?,?)');
    for (const [s,v] of caps) add.run(s,v.maxBytes,v.maxRecords);
    const seed = db.prepare('UPDATE writer_capacity SET used_bytes=?,used_records=? WHERE sink=?');
    for (const r of db.prepare(`SELECT sink,sum(${charge('')}) AS bytes,count(*) AS n FROM records GROUP BY sink`).all())
      if (!seed.run(r.bytes,r.n,r.sink).changes) throw err('journal_config', 'existing sink has no quota');
    db.exec(`CREATE TRIGGER writer_admit BEFORE INSERT ON records BEGIN
      SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM writer_capacity WHERE sink=NEW.sink AND used_records<max_records AND used_bytes+(${charge('NEW.')})<=max_bytes) THEN RAISE(ABORT,'journal_full') END; END;
      CREATE TRIGGER writer_charge AFTER INSERT ON records BEGIN UPDATE writer_capacity SET used_records=used_records+1,used_bytes=used_bytes+(${charge('NEW.')}) WHERE sink=NEW.sink; END;
      CREATE TRIGGER writer_release AFTER DELETE ON records BEGIN UPDATE writer_capacity SET used_records=used_records-1,used_bytes=used_bytes-(${charge('OLD.')}) WHERE sink=OLD.sink; END;`);
  }
  const policy = new Map(db.prepare('SELECT * FROM writer_capacity').all().map(r => [r.sink,r]));
  if (limits && (caps.length !== policy.size || caps.some(([s,v]) =>
    policy.get(s)?.max_bytes !== v.maxBytes || policy.get(s)?.max_records !== v.maxRecords)))
    throw err('journal_config','sink limits differ from the policy already stored in this file');
  return policy;
}

export function openJournalWriter({dir, name='spool.sqlite3', log, groupSize=64, groupMs=5, groupBytes=256*KiB,
  limits, walHighWaterBytes=8*MiB} = {}) {
  if (!SQLite) return openJournal({dir,name,log}); // row 3: one clear warning, no file, null
  integer(groupSize,1,4096); integer(groupMs,0,60000); integer(groupBytes,1,4*MiB); integer(walHighWaterBytes,64*KiB,16*MiB);
  // Store-open checks retain their JOURNAL_* codes; writer operations report lower-case journal_*.
  const store = openJournal({dir,name,log});
  const file = path.resolve(dir,name);
  let db, policy, put, usage, applyPageLimit;
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE'); // bounded busy handler spans processes; quota and INSERT share this lock
    try { const r=fn(); db.exec('COMMIT'); return r; }
    catch(e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  };
  try {
    db = new SQLite(file);
    db.exec('PRAGMA busy_timeout=750; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_spill=OFF');
    if (process.platform==='darwin') db.exec('PRAGMA fullfsync=ON');
    const pragma = k => Object.values(db.prepare(`PRAGMA ${k}`).get())[0];
    // Bound the main DB and leave room for a pinned WAL plus a whole transaction. With
    // cache_spill off, dirty pages are emitted at commit. Leave 16 MiB for shared overhead/headroom.
    const pages = Math.floor((256*MiB-16*MiB-walHighWaterBytes)/(2*pragma('page_size')+24));
    const setLimit = db.prepare(`PRAGMA max_page_count=${pages}`);
    // SQLite clamps this connection's ceiling to at least the current size. An oversize
    // store can open and reuse pages; inserts needing new pages still get SQLITE_FULL.
    applyPageLimit = () => { if (setLimit.get().max_page_count < pages) throw full(); };
    if (pragma('journal_mode')!=='wal' || pragma('synchronous')!==2 || pragma('foreign_keys')!==1 ||
      pragma('busy_timeout')!==750 || pragma('cache_spill')!==0 || (process.platform==='darwin' && pragma('fullfsync')!==1))
      throw err('journal_config','could not verify durable writer settings');
    policy=tx(()=>{
      // A store-only backlog may have no free pages for the initial quota table/index.
      // Install and seed it before clamping the connection, under the same write lock.
      const result=configure(db,limits); applyPageLimit(); return result;
    });
    put=db.prepare('INSERT INTO records(sink,kind,body,created_ms) VALUES(?,?,?,?)');
    usage=db.prepare('SELECT * FROM writer_capacity ORDER BY sink');
  } catch(e) { try { db?.close(); } catch {} throw classify(e); }
  finally { store.close(); }
  let queue=[], queuedBytes=0, timer=null, closed=false, commits=0;
  const walSize=()=>fs.statSync(file+'-wal',{throwIfNoEntry:false})?.size ?? 0;
  function flush() {
    if (!queue.length) return;
    clearTimeout(timer); timer=null;
    const group=queue; queue=[]; queuedBytes=0;
    try {
      if (walSize()>walHighWaterBytes) db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      const results=tx(()=>{
        // Recheck under the write lock: another process may have advanced the WAL meanwhile.
        applyPageLimit(); // ratchet back down after another connection prunes an oversize file
        const free=fs.statfsSync(path.dirname(file));
        if (walSize()>walHighWaterBytes || free.bavail*free.bsize < 64*MiB) throw full();
        return group.map(r=>{
          try { return put.run(r.sink,r.kind,r.body,r.at).lastInsertRowid; }
          catch(e) { // RAISE(ABORT) cancels this insert only; an I/O/COMMIT failure rejects the entire group.
            if ((e.errcode & 255)===19 && e.message==='journal_full') return null;
            throw e;
          }
        });
      });
      if (results.some(id=>id!==null)) commits++;
      group.forEach((r,i)=>results[i]===null ? r.reject(full()) : r.resolve(results[i])); // AFTER successful COMMIT
    } catch(e) { const failure=classify(e); for(const r of group) r.reject(failure); }
  }
  return {
    append(sink,kind,value) { return new Promise((resolve,reject)=>{
      if (closed) throw err('journal_closed','journal writer is closed');
      if (!policy.has(sink) || typeof kind!=='string' || !kind) throw err('journal_argument','unknown sink or invalid kind');
      const body=JSON.stringify(value); // capture now, not a mutable reference to the caller's object
      if (typeof body!=='string') throw err('journal_argument','expected a JSON value');
      if (closed) throw err('journal_closed','journal writer is closed');
      const bytes=32+Buffer.byteLength(sink)+Buffer.byteLength(kind)+Buffer.byteLength(body);
      if (bytes>policy.get(sink).max_bytes) throw full();
      if (queue.length && queuedBytes+bytes>groupBytes) flush();
      queue.push({sink,kind,body,at:Date.now(),resolve,reject}); queuedBytes+=bytes;
      if (!groupMs || queue.length>=groupSize || queuedBytes>=groupBytes) flush();
      else if (!timer) timer=setTimeout(flush,groupMs); // referenced: an outstanding acknowledgement keeps Node alive
    }); },
    flush,
    stats() {
      if (closed) throw err('journal_closed','journal writer is closed');
      return {commits, queuedRecords:queue.length, queuedBytes, walBytes:walSize(), walHighWaterBytes,
      sinks:Object.fromEntries(usage.all().map(r=>[r.sink,{usedBytes:r.used_bytes,maxBytes:r.max_bytes,usedRecords:r.used_records,maxRecords:r.max_records}]))}; },
    close() { if (!closed) { closed=true; flush(); db.close(); } },
  };
}
