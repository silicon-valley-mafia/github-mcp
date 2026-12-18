// Local only. No transport, acknowledgement or projection in this layer.
// Row 8 receipt: .mcp-receipts/v1/<stream>/<first>-<last>.json contains
// {stream, first, last, sha256, paths}; publish it atomically with the target files.
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { journalAvailable, openJournalConnection } from './journal-store.mjs';

const fail = (code, message) => Object.assign(new Error(message), {code});
const requireArg = ok => { if (!ok) throw fail('JOURNAL_ARGUMENT','invalid journal batch argument'); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function limit(raw, fallback, factor=1) {
  const n=raw===undefined ? fallback : Number(raw);
  requireArg(Number.isSafeInteger(n*factor) && Number.isSafeInteger(n) && n>0);
  return n*factor;
}
function destination(d) {
  if (d?.kind==='file') {
    requireArg(typeof d.path==='string' && !d.path.includes('\0') && path.isAbsolute(d.path));
    return {kind:'file',path:path.resolve(d.path)};
  }
  requireArg(d?.kind==='github' && Number.isSafeInteger(d.repo_id) && d.repo_id>0 &&
    typeof d.full_name==='string' && /^[\w.-]+\/[\w.-]+$/.test(d.full_name) &&
    typeof d.branch==='string' && d.branch.length>0 && !/[\x00-\x20\x7f]/.test(d.branch));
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
  destination:r.destination===null ? null : JSON.parse(r.destination)});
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
  const events=limit(env.MCP_UPLOAD_BATCH_EVENTS,128), bytesLimit=limit(env.MCP_UPLOAD_BATCH_KIB,256,1024);
  const {stmt,run,tx,close}=openJournalConnection({dir,name,log});
  const lookup = id => {
    const r=stmt('SELECT * FROM streams WHERE id=?').get(id);
    if (!r || r.destination===null) throw fail('JOURNAL_STATE','unknown or unbound stream');
    return r;
  };
  function read(id) {
    const r=stmt(`SELECT b.*,s.destination FROM batches b JOIN streams s ON s.id=b.stream_id
      WHERE b.id=? AND s.destination IS NOT NULL`).get(id);
    if (!r) return null;
    const bytes=Buffer.from(r.jsonl);
    if (hash(bytes)!==r.sha256) throw fail('JOURNAL_CORRUPT','sealed batch checksum mismatch');
    return {id:r.id,stream:r.stream_id,sink:r.sink,first:r.first_seq,last:r.last_seq,
      sealed_ms:r.sealed_ms,sha256:r.sha256,state:r.state,destination:JSON.parse(r.destination),bytes};
  }
  return {
    bind(sink,config) {
      requireArg(typeof sink==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(sink));
      const d=destination(config), encoded=JSON.stringify(d);
      return tx(()=>{
        const old=stmt('SELECT * FROM streams WHERE sink=? AND active=1').get(sink);
        if (old) {
          const prior=JSON.parse(old.destination);
          if (prior.kind===d.kind && (d.kind==='file' ? prior.path===d.path :
              prior.repo_id===d.repo_id && prior.branch===d.branch)) {
            // A rename of the same GitHub repository is display metadata, not a reroute.
            if (old.destination!==encoded) stmt('UPDATE streams SET destination=? WHERE id=?').run(encoded,old.id);
            return old.id;
          }
          stmt('UPDATE streams SET active=0 WHERE id=?').run(old.id);
        }
        const id=randomBytes(16).toString('hex');
        stmt('INSERT INTO streams(id,sink,destination,active) VALUES(?,?,?,1)').run(id,sink,encoded);
        return id;
      });
    },
    streams: sink=>run(()=>stmt('SELECT * FROM streams WHERE sink=? ORDER BY rowid').all(sink).map(streamInfo)),
    append(id,kind,value) {
      requireArg(typeof kind==='string' && kind.length>0);
      const body=JSON.stringify(value), at=timestamp(now); requireArg(typeof body==='string');
      return tx(()=>{
        const s=lookup(id); if (!s.active) throw fail('JOURNAL_STATE','destination changed; bind the producer explicitly');
        const n=s.last_seq+1; requireArg(Number.isSafeInteger(n));
        stmt('UPDATE streams SET last_seq=? WHERE id=?').run(n,id);
        stmt('INSERT INTO records(sink,kind,body,created_ms,stream_id,stream_seq) VALUES(?,?,?,?,?,?)')
          .run(s.sink,kind,body,at,id,n);
        return n;
      });
    },
    seal(id) {
      return tx(()=>{
        const s=lookup(id), parts=[]; let first,last,size=0;
        const rows=stmt(`SELECT stream_seq,kind,created_ms,body FROM records WHERE stream_id=?
          AND batch_id IS NULL ORDER BY stream_seq LIMIT ?`);
        for (const r of rows.iterate(id,events)) {
          const seq=r.stream_seq;
          const line=Buffer.from(canonical({stream:id,seq,sink:s.sink,kind:r.kind,
            at:new Date(r.created_ms).toISOString(),body:JSON.parse(r.body)})+'\n');
          if (parts.length && size+line.length>bytesLimit) break;
          if (parts.length && seq!==last+1) throw fail('JOURNAL_CORRUPT','gap in batch');
          first??=seq; last=seq; parts.push(line); size+=line.length;
          if (size>=bytesLimit) break;
        }
        if (!parts.length) return null;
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
    close,
  };
}
