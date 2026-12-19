// Local only. No transport, acknowledgement or projection in this layer.
// Row 8 receipt: .mcp-receipts/v1/<stream>/<first>-<last>.json contains
// {stream, first, last, sha256, paths}; publish it atomically with the target files.
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { journalAvailable, openJournalConnection } from './journal-store.mjs';

const fail = (code, message) => Object.assign(new Error(message), {code});
const requireArg = ok => { if (!ok) throw fail('JOURNAL_ARGUMENT','invalid journal batch argument'); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function limit(env, key, fallback) {
  const raw=env[key]; if(raw===undefined)return fallback;
  const n=(typeof raw==='number' || typeof raw==='string' && /^\d+$/.test(raw)) ? Number(raw) : NaN;
  if(!Number.isInteger(n) || n<1 || n>4096)
    throw fail('JOURNAL_ARGUMENT',`${key} must be a decimal integer from 1 to 4096`);
  return n;
}
const validSink = sink => typeof sink==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(sink);
function destination(d) {
  if (d?.kind==='file') {
    requireArg(typeof d.path==='string' && !d.path.includes('\0') && path.isAbsolute(d.path));
    return {kind:'file',path:path.resolve(d.path)};
  }
  requireArg(d?.kind==='github' && Number.isSafeInteger(d.repo_id) && d.repo_id>0 &&
    typeof d.full_name==='string' && /^[a-z0-9-]{1,39}\/[\w.-]{1,100}$/i.test(d.full_name) &&
    !['.','..'].includes(d.full_name.split('/')[1]) &&
    typeof d.branch==='string' && d.branch.length>0 && d.branch!=='@' && !d.branch.startsWith('-') &&
    !/[\x00-\x20\x7f~^:?*\\[]|\.\.|@\{/.test(d.branch) && !d.branch.endsWith('.') &&
    d.branch.split('/').every(p=>p && !p.startsWith('.') && !p.endsWith('.lock')));
  return {kind:'github',repo_id:d.repo_id,full_name:d.full_name,branch:d.branch};
}
// Canonicalize parsed JSON, not the caller's live object. Arrays retain order;
// every object's keys (including numeric-looking keys) are sorted recursively.
function canonical(v) {
  if (v===null || typeof v!=='object') return JSON.stringify(v);
  if (Array.isArray(v)) return '['+v.map(canonical).join(',')+']';
  return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
}
const streamInfo = r => ({id:r.id,sink:r.sink,active:!!r.active,last_seq:r.last_seq,
  destination:r.destination===null ? null : JSON.parse(r.destination),...(r.real_path ? {realPath:r.real_path} : {})});
// The resolved root of a file destination, recorded once at binding (row 9 follow-up bindFileRoot).
function resolvedRoot(config) {
  if (config?.kind!=='file' || config.realPath===undefined) return null;
  const p=config.realPath;
  requireArg(typeof p==='string' && !p.includes('\0') && path.isAbsolute(p) && path.resolve(p)===p);
  return p;
}
const timestamp = now => {
  const ms=now();
  requireArg(Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime())); return ms;
};

// bind() is an explicit configuration change, not a side effect of append().
// A producer keeps its stream ID; after rotation a stale append refuses, while
// the old stream remains readable and sealable. v1 streams have destination:null
// and can only be drained through the v1 API: nobody can infer their destination.
export function openJournalBatch({dir,name,log,env=process.env,now=Date.now}={}) {
  if (!journalAvailable().ok) return openJournalConnection({dir,name,log});
  const events=limit(env,'MCP_UPLOAD_BATCH_EVENTS',128), bytesLimit=1024*limit(env,'MCP_UPLOAD_BATCH_KIB',256);
  const {stmt,run,tx,close}=openJournalConnection({dir,name,log});
  const lookup = id => {
    const r=stmt('SELECT * FROM streams WHERE id=?').get(id);
    if (!r || r.destination===null) throw fail('JOURNAL_STATE','unknown or unbound stream');
    return r;
  };
  function read(id) {
    const r=stmt(`SELECT b.*,s.destination,s.real_path FROM batches b JOIN streams s ON s.id=b.stream_id
      WHERE b.id=? AND s.destination IS NOT NULL`).get(id);
    if (!r) return null;
    const bytes=Buffer.from(r.jsonl);
    if (hash(bytes)!==r.sha256) throw fail('JOURNAL_CORRUPT','sealed batch checksum mismatch');
    return {id:r.id,stream:r.stream_id,sink:r.sink,first:r.first_seq,last:r.last_seq,
      sealed_ms:r.sealed_ms,sha256:r.sha256,state:r.state,
      destination:{...JSON.parse(r.destination),...(r.real_path ? {realPath:r.real_path} : {})},bytes};
  }
  const batchRow = id => {
    const r=stmt(`SELECT b.id,b.stream_id,b.state,b.receipt,b.first_seq,b.last_seq,b.sha256,s.frontier_seq
      FROM batches b JOIN streams s ON s.id=b.stream_id WHERE b.id=? AND s.destination IS NOT NULL`).get(id);
    if (!r) throw fail('JOURNAL_STATE','unknown batch');
    return r;
  };
  // The sealed prefix ends at the newest batch or, after pruning, at the acknowledged frontier.
  const sealedThrough = s => Math.max(s.frontier_seq,
    stmt('SELECT last_seq FROM batches WHERE stream_id=? ORDER BY first_seq DESC LIMIT 1').get(s.id)?.last_seq ?? 0);
  return {
    bind(sink,config) {
      requireArg(validSink(sink));
      const d=destination(config), encoded=JSON.stringify(d), real=resolvedRoot(config);
      return tx(()=>{
        const old=stmt('SELECT * FROM streams WHERE sink=? AND active=1').get(sink);
        if (old) {
          const prior=JSON.parse(old.destination);
          // A file root that now resolves elsewhere is another destination, even under the same path.
          if (prior.kind===d.kind && (d.kind==='file' ? prior.path===d.path &&
              (real===null || old.real_path===null || old.real_path===real) :
              prior.repo_id===d.repo_id && prior.branch===d.branch)) {
            if (real!==null && old.real_path===null) stmt('UPDATE streams SET real_path=? WHERE id=?').run(real,old.id);
            // A rename of the same GitHub repository is display metadata, not a reroute.
            if (old.destination!==encoded) stmt('UPDATE streams SET destination=? WHERE id=?').run(encoded,old.id);
            return old.id;
          }
          stmt('UPDATE streams SET active=0 WHERE id=?').run(old.id);
        }
        const id=randomBytes(16).toString('hex');
        stmt('INSERT INTO streams(id,sink,destination,active,real_path) VALUES(?,?,?,1,?)').run(id,sink,encoded,real);
        return id;
      });
    },
    streams: sink=>run(()=>{requireArg(validSink(sink));return stmt('SELECT * FROM streams WHERE sink=? ORDER BY rowid').all(sink).map(streamInfo);}),
    append(id,kind,value) {
      requireArg(typeof kind==='string' && kind.length>0);
      const body=JSON.stringify(value), at=timestamp(now); requireArg(typeof body==='string');
      try { return tx(()=>{
        const s=lookup(id); if (!s.active) throw fail('JOURNAL_STATE','destination changed; bind the producer explicitly');
        const n=s.last_seq+1; requireArg(Number.isSafeInteger(n));
        stmt('UPDATE streams SET last_seq=? WHERE id=?').run(n,id);
        stmt('INSERT INTO records(sink,kind,body,created_ms,stream_id,stream_seq) VALUES(?,?,?,?,?,?)')
          .run(s.sink,kind,body,at,id,n);
        return n;
      }); } catch(e) {
        // Preserve row 4's capacity contract, without relabelling other constraints or I/O errors.
        const cause=e.cause, rc=cause?.errcode & 255;
        if(e.code==='JOURNAL_IO' && (rc===13 || cause?.code==='ENOSPC' ||
          (rc===19 && cause?.message==='journal_full')))
          throw fail('journal_full','journal capacity exhausted; no record evicted');
        throw e;
      }
    },
    seal(id) {
      return tx(()=>{
        const s=lookup(id), parts=[]; let first,last,size=0;
        const prior=sealedThrough(s);
        if(prior>s.last_seq)throw fail('JOURNAL_CORRUPT','sealed range exceeds stream sequence');
        // Seek past the sealed prefix via the unique (stream_id,stream_seq) index.
        const rows=stmt(`SELECT stream_seq,batch_id,kind,created_ms,body FROM records WHERE stream_id=?
          AND stream_seq>? ORDER BY stream_seq LIMIT ?`);
        for (const r of rows.iterate(id,prior,events)) {
          const seq=r.stream_seq;
          if(r.batch_id!==null || seq!==(last??prior)+1 || seq>s.last_seq)
            throw fail('JOURNAL_CORRUPT','gap or overlapping membership in stream');
          const line=Buffer.from(canonical({stream:id,seq,sink:s.sink,kind:r.kind,
            at:new Date(r.created_ms).toISOString(),body:JSON.parse(r.body)})+'\n');
          if (parts.length && size+line.length>bytesLimit) break;
          first??=seq; last=seq; parts.push(line); size+=line.length;
          if (size>=bytesLimit) break;
        }
        if (!parts.length) {
          if(prior!==s.last_seq)throw fail('JOURNAL_CORRUPT','missing unsealed records');
          return null;
        }
        const batchId=`${id}/${first}-${last}`, bytes=Buffer.concat(parts,size);
        stmt(`INSERT INTO batches(id,sink,stream_id,sealed_ms,first_seq,last_seq,sha256,state,jsonl)
          VALUES(?,?,?,?,?,?,?,'sealed',?)`).run(batchId,s.sink,id,timestamp(now),first,last,hash(bytes),bytes);
        const n=stmt('UPDATE records SET batch_id=? WHERE stream_id=? AND batch_id IS NULL AND stream_seq BETWEEN ? AND ?')
          .run(batchId,id,first,last).changes;
        if (n!==parts.length) throw fail('JOURNAL_CORRUPT','batch membership mismatch');
        return read(batchId);
      });
    },
    read: id=>run(()=>read(id)),
    pending: id=>run(()=>{lookup(id);return stmt("SELECT id FROM batches WHERE stream_id=? AND state!='acked' ORDER BY first_seq")
      .all(id).map(r=>r.id);}),
    // Row 10 lifecycle: sealed -> uploaded (publication proven) -> acked -> pruned.
    bound: ()=>run(()=>stmt('SELECT * FROM streams WHERE destination IS NOT NULL ORDER BY rowid').all().map(streamInfo)),
    markUploaded(id,receipt) {
      const value=receipt==null ? undefined : JSON.stringify(receipt); requireArg(typeof value==='string');
      return tx(()=>{
        const b=batchRow(id);
        if (b.state==='sealed') stmt("UPDATE batches SET state='uploaded',receipt=? WHERE id=?").run(value,id);
        else if (b.receipt!==value) throw fail('JOURNAL_STATE','conflicting upload receipt');
      });
    },
    // Acknowledge strictly in order and move the frontier in the same transaction.
    ack: id=>tx(()=>{
      const b=batchRow(id);
      if (b.state==='acked') return;
      if (b.state!=='uploaded') throw fail('JOURNAL_STATE','cannot acknowledge before upload');
      if (b.first_seq!==b.frontier_seq+1) throw fail('JOURNAL_STATE','earlier batch is not acknowledged');
      stmt("UPDATE batches SET state='acked' WHERE id=?").run(id);
      stmt('UPDATE streams SET frontier_seq=?,frontier_sha=? WHERE id=?').run(b.last_seq,b.sha256,b.stream_id);
    }),
    // Only acknowledged batches at or below the stored frontier; their records cascade.
    prune: id=>tx(()=>{
      const s=lookup(id);
      const n=stmt("DELETE FROM batches WHERE stream_id=? AND state='acked' AND last_seq<=?").run(id,s.frontier_seq).changes;
      if (n) stmt('PRAGMA incremental_vacuum').all();
      return n;
    }),
    status: id=>run(()=>{
      const s=lookup(id);
      const c=stmt(`SELECT count(*) FILTER(WHERE state='sealed') AS sealed,count(*) FILTER(WHERE state='uploaded') AS uploaded,
        count(*) FILTER(WHERE state='acked') AS acked FROM batches WHERE stream_id=?`).get(id);
      // What the next seal would take: `full` estimates the wire size (body + envelope) against the
      // row 7 limits; seal() itself still cuts exactly. oldest_ms is the first waiting record's time.
      const through=sealedThrough(s);
      const w=stmt(`SELECT count(*) AS n,min(created_ms) AS oldest,
        coalesce(sum(length(CAST(body AS BLOB))+length(CAST(kind AS BLOB))),0) AS bytes
        FROM records WHERE stream_id=? AND stream_seq>?`).get(id,through);
      return {...streamInfo(s),unsealed:s.last_seq-through,...c,frontier:{seq:s.frontier_seq,sha256:s.frontier_sha},
        oldest_ms:w.oldest,full:w.n>=events || w.bytes+w.n*(112+s.sink.length)>=bytesLimit};
    }),
    // The drain keeps its single-drainer claim next to the journal file.
    dir:path.resolve(dir),
    close,
  };
}

// Additive audit producer API. A reservation and its terminal row never
// coexist in committed capacity. SQLite statement failures are isolated;
// a lost transaction or failed COMMIT still rejects every uncommitted row.
export function openAuditRows({dir,now=Date.now}) {
  const db=openJournalConnection({dir});
  const {stmt,tx,close}=db;
  const charge=12*1024;
  try {
    if(db.settings.synchronous!==2 || db.settings.journal_mode!=='wal')throw Error('audit requires WAL/FULL');
    tx(()=>stmt(`CREATE TABLE IF NOT EXISTS pc_audit_intents(id TEXT PRIMARY KEY,stream TEXT NOT NULL REFERENCES streams(id),
      body TEXT NOT NULL,charge INTEGER NOT NULL)`).run());
  } catch(e) { close(); throw e; }
  function apply({id,kind,body,target}) {
    requireArg(typeof body==='string' && Buffer.byteLength(body)+128<=charge);
    if(kind==='intent') {
      requireArg(id && stmt(`SELECT 1 FROM streams WHERE id=? AND sink='audit' AND active=1 AND destination IS NOT NULL`).get(target));
      if(!stmt(`UPDATE writer_capacity SET used_records=used_records+1,used_bytes=used_bytes+?
        WHERE sink='audit' AND used_records<max_records AND used_bytes+?<=max_bytes`).run(charge,charge).changes)
        throw fail('journal_full','journal capacity exhausted');
      stmt('INSERT INTO pc_audit_intents(id,stream,body,charge) VALUES(?,?,?,?)').run(id,target,body,charge);
      return;
    }
    requireArg(kind==='outcome' || (kind==='outcome_unknown' && id));
    if(id) {
      const row=stmt('DELETE FROM pc_audit_intents WHERE id=? AND stream=? RETURNING charge').get(id,target);
      if(!row)throw fail('JOURNAL_STATE','missing audit intent');
      stmt(`UPDATE writer_capacity SET used_records=used_records-1,used_bytes=used_bytes-? WHERE sink='audit'`).run(row.charge);
    }
    // Only an already reserved outcome can finish on a rotated stream.
    const s=stmt(`UPDATE streams SET last_seq=last_seq+1 WHERE id=? AND sink='audit' AND destination IS NOT NULL
      AND (active=1 OR ?=1) RETURNING last_seq`).get(target,id?1:0);
    if(!s)throw fail('JOURNAL_STATE','audit stream unavailable');
    stmt(`INSERT INTO records(sink,kind,body,created_ms,stream_id,stream_seq) VALUES('audit',?,?,?,?,?)`)
      .run(kind,body,timestamp(now),target,s.last_seq);
    return s.last_seq;
  }
  function commit(rows,admit=()=>{}) {
    return tx(()=>{
      let admitted=0;
      return rows.map(row=>{
        stmt('SAVEPOINT audit_row').run();
        try {
          const admission=row.kind==='intent'||!row.id;
          if(admission)admit(admitted+1);
          apply(row);
          stmt('RELEASE audit_row').run();
          if(admission)admitted++;
          return null;
        } catch(e) {
          // If SQLite aborted the entire transaction, ROLLBACK TO throws:
          // propagate to tx rather than reporting any false successes.
          stmt('ROLLBACK TO audit_row').run();
          stmt('RELEASE audit_row').run();
          return e;
        }
      });
    });
  }
  // Lazy schema: ordinary audit writers never create inbox tables. The watermark
  // survives pruning. Only mappings for unacknowledged remote records are needed.
  function inboxTables() {
    stmt(`CREATE TABLE IF NOT EXISTS pc_inbox_sources(source TEXT PRIMARY KEY,taken INTEGER NOT NULL,
      released INTEGER NOT NULL,first INTEGER,last INTEGER,proof TEXT)`).run();
    stmt(`CREATE TABLE IF NOT EXISTS pc_inbox_map(source TEXT,seq INTEGER,event_id TEXT NOT NULL,
      digest TEXT NOT NULL,target TEXT NOT NULL,local_seq INTEGER NOT NULL,
      PRIMARY KEY(source,seq), UNIQUE(source,event_id))`).run();
  }
  function retire(source,through) {
    stmt('DELETE FROM pc_inbox_map WHERE source=? AND seq<=?').run(source,through);
    stmt(`UPDATE pc_inbox_sources SET released=?,taken=max(taken,?),first=NULL,last=NULL,proof=NULL
      WHERE source=? AND released<?`).run(through,through,source,through);
  }
  function ingest({source,first,last,hash,rows},target,admit) {
    return tx(()=>{
      inboxTables();
      stmt('INSERT OR IGNORE INTO pc_inbox_sources(source,taken,released) VALUES(?,?,?)').run(source,first-1,first-1);
      const state=stmt('SELECT * FROM pc_inbox_sources WHERE source=?').get(source);
      requireArg(first>state.released && last===first+rows.length-1);
      retire(source,first-1);
      let added=0;
      for(const [i,row] of rows.entries()) {
        requireArg(row.seq===first+i);
        if(row.seq<=state.taken) {
          const prior=stmt('SELECT * FROM pc_inbox_map WHERE source=? AND seq=?').get(source,row.seq);
          requireArg(prior?.event_id===row.id && prior.digest===row.digest);
          continue;
        }
        admit(++added);
        // Not an intent settlement. An outer id would consume an unrelated reservation.
        const seq=apply({kind:'outcome',target,body:row.body});
        stmt('INSERT INTO pc_inbox_map VALUES(?,?,?,?,?,?)').run(source,row.seq,row.id,row.digest,target,seq);
      }
      stmt('UPDATE pc_inbox_sources SET taken=max(taken,?),first=?,last=?,proof=? WHERE source=?')
        .run(last,first,last,hash,source);
      return {source,first,last,hash,added};
    });
  }
  function mapped({source,first,last,hash}) {
    const state=stmt('SELECT * FROM pc_inbox_sources WHERE source=?').get(source);
    requireArg(state?.first===first && state.last===last && state.proof===hash && state.released===first-1);
    const rows=stmt('SELECT target,local_seq FROM pc_inbox_map WHERE source=? AND seq BETWEEN ? AND ?').all(source,first,last);
    requireArg(rows.length===last-first+1);
    return rows;
  }
  return {close,commit,charge,ingest,mapped,
    released:(source,through)=>tx(()=>{inboxTables();retire(source,through);}),
    backlog:()=>stmt(`SELECT used_records AS n FROM writer_capacity WHERE sink='audit'`).get().n,
    pending:()=>stmt('SELECT * FROM pc_audit_intents ORDER BY rowid LIMIT 64').all(),
    intent:id=>stmt('SELECT * FROM pc_audit_intents WHERE id=?').get(id)};
}

// Never hold a spool transaction while a tool runs. Only this separate
// connection owns the process-lifetime write lock; the OS releases it on exit.
export function claimAuditWriter(dir) {
  const owner=openJournalConnection({dir,name:'audit-owner.sqlite3'});
  try { owner.run(()=>owner.stmt('BEGIN IMMEDIATE').run()); }
  catch(e) { owner.close(); throw e; }
  return owner.close;
}
