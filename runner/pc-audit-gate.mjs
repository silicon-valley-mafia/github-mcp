// Local-only. No request or response body crosses the storage boundary.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {effectOf} from '../worker/src/profiles.js';
import {cleanEvent} from './audit.mjs';
import {ownSecrets,PATTERNS} from './redact.mjs';
import {journalAvailable,openJournalConnection} from './journal-store.mjs';
import {openJournalWriter} from './journal-writer.mjs';
import {openJournalBatch} from './journal-batch.mjs';
import {openJournalDrain} from './journal-drain.mjs';

const KiB=1024, MiB=KiB*KiB, maxGroup=256*KiB;
// More than the fully escaped cleanEvent field limits plus writer metadata.
const slot=12*KiB;
function setting(value,def) {
  if(value===undefined || value==='')return def;
  if(!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)))throw Error('invalid journal setting');
  return Number(value);
}
export function requireAuditEngine() {
  if(!journalAvailable().ok)throw Error('MCP_AUDIT_DURABLE=1 requires built-in node:sqlite (Node 22.13+); no RAM fallback');
}
export async function startLocalAudit({env,sink,auditClient,secrets,log}) {
  const {dataDir}=await import('./paths.mjs');
  const {auditSettings}=await import('./audit.mjs');
  const dir=env.MCP_JOURNAL_DIR?.trim() || path.join(dataDir(env),'journal');
  let destination;
  if(sink.mode==='file') {
    fs.mkdirSync(sink.dir,{recursive:true,mode:0o700});
    destination=(await import('./journal-file.mjs')).bindFileRoot(sink.dir);
  } else if(sink.mode==='repo' && env.MCP_AUDIT_UPLOAD_AUTH?.trim()) {
    const full_name=env.AUDIT_LOG_REPO.trim(),branch=auditSettings(env).branch;
    const spool=openJournalBatch({dir,env});
    let prior;
    try { prior=spool.streams('audit').find(s=>s.active && s.destination?.full_name===full_name)?.destination; }
    finally { spool.close(); }
    // First bind only. Restarts do not require connectivity or follow a reused name.
    if(prior)destination={...prior,branch:branch||prior.branch};
    else {
      const info=await auditClient.runUpload(()=>auditClient.gh('GET',`/repos/${full_name}`));
      if(info.data?.private!==true)throw Error('private audit destination required');
      destination={kind:'github',full_name,repo_id:info.data.id,branch:branch||info.data.default_branch};
    }
  } else throw Error('missing durable audit destination');
  return openAuditGate({dir,destination,env,secrets,log});
}
export function openAuditGate({dir,destination,env=process.env,secrets=()=>[],log=()=>{},point,autoStart=true}={}) {
  requireAuditEngine();
  const delay=setting(env.MCP_JOURNAL_GROUP_MS,5);
  const cap=setting(env.MCP_JOURNAL_MAX_MIB,256)*MiB, reserve=setting(env.MCP_JOURNAL_RESERVE_MIB,16)*MiB;
  const floor=setting(env.MCP_JOURNAL_MIN_FREE_MIB,64)*MiB;
  if(delay>60000 || !dir || ![cap,reserve,floor].every(Number.isSafeInteger))throw Error('invalid audit journal configuration');
  // OS releases this separate SQLite writer lock on process death. Never
  // reconcile a sibling's live intents or hold the spool lock across a call.
  const owner=openJournalConnection({dir,name:'audit-owner.sqlite3'});
  let db,journal,stream,drain,closed=false;
  let group=[],bytes=0,timer,syncs=0,calls=0;
  const samples=[];
  function close() {
    if(closed)return;
    flush(); closed=true;
    try { db?.close(); } finally { try { journal?.close(); } finally { owner.close(); } }
  }
  function clean(event) {
    const values=[...new Set([...ownSecrets(env,secrets),...secrets()])].filter(v=>typeof v==='string' && v);
    function scrub(v) {
      if(typeof v!=='string')return v;
      for(const s of values)v=v.split(s).join('[redacted]');
      for(const [,re] of PATTERNS)v=v.replace(new RegExp(re.source,re.flags),'[secret]');
      return v;
    }
    return cleanEvent(Object.fromEntries(Object.entries(event).map(([k,v])=>[k,scrub(v)])));
  }
  function room(n) {
    const used=fs.readdirSync(dir).reduce((sum,f)=>sum+(fs.lstatSync(path.join(dir,f),{throwIfNoEntry:false})?.size||0),0);
    const {bavail,bsize}=fs.statfsSync(dir);
    const headroom=reserve+n*64*KiB;
    if(used+headroom>cap || bavail*bsize<floor+headroom)throw Error('journal_full');
  }
  // batch.append owns its transaction. Use the store's exported tx/stmt API
  // to allocate the same stream sequences AND retire reservations atomically.
  function apply({id,kind,body,target=stream}) {
    const {stmt}=db;
    if(kind==='intent') {
      if(!stmt(`UPDATE writer_capacity SET used_records=used_records+1,used_bytes=used_bytes+?
        WHERE sink='audit' AND used_records<max_records AND used_bytes+?<=max_bytes`).run(slot,slot).changes)
        throw Error('journal_full');
      stmt('INSERT INTO pc_audit_intents(id,stream,body,charge) VALUES(?,?,?,?)').run(id,target,body,slot);
      return;
    }
    if(id) {
      const row=stmt('DELETE FROM pc_audit_intents WHERE id=? AND stream=? RETURNING charge').get(id,target);
      if(!row)throw Error('missing intent');
      stmt(`UPDATE writer_capacity SET used_records=used_records-1,used_bytes=used_bytes-? WHERE sink='audit'`).run(row.charge);
    }
    const s=stmt(`UPDATE streams SET last_seq=last_seq+1 WHERE id=? AND sink='audit' AND destination IS NOT NULL
      AND (active=1 OR ?=1) RETURNING last_seq`).get(target,id?1:0);
    if(!s)throw Error('audit stream unavailable');
    stmt(`INSERT INTO records(sink,kind,body,created_ms,stream_id,stream_seq) VALUES('audit',?,?,?,?,?)`)
      .run(kind,body,Date.now(),target,s.last_seq);
  }
  function flush() {
    clearTimeout(timer); timer=null;
    if(!group.length)return;
    const rows=group; group=[]; bytes=0;
    try {
      db.tx(()=>{
        if(!rows[0].id || rows[0].kind==='intent')room(rows.length);
        for(const row of rows)apply(row);
      });
      syncs++;
      for(const row of rows) {
        samples.push(performance.now()-row.start); if(samples.length>2048)samples.shift();
        row.resolve();
      }
    } catch(e) { for(const row of rows)row.reject(e); }
  }
  function commit(kind,id,event) {
    return new Promise((resolve,reject)=>{
      if(closed)throw Error('audit closed');
      const body=JSON.stringify(event), size=Buffer.byteLength(body)+128;
      if(size>slot)throw Error('oversize audit record');
      // Do not let a new admission refusal roll back an admitted outcome.
      const reserved=kind==='outcome' && !!id;
      if(group.length && (bytes+size>maxGroup || group[0].reserved!==reserved))flush();
      group.push({kind,id,body,reserved,resolve,reject,start:performance.now()}); bytes+=size;
      if(!delay || group.length===64 || bytes>=maxGroup)flush();
      else timer??=setTimeout(flush,delay);
    });
  }
  try {
    owner.run(()=>owner.stmt('BEGIN IMMEDIATE').run());
    openJournalWriter({dir}).close(); // install or retain row 4 quota triggers
    db=openJournalConnection({dir}); journal=openJournalBatch({dir,env});
    if(db.settings.synchronous!==2 || db.settings.journal_mode!=='wal')throw Error('audit requires WAL/FULL');
    db.tx(()=>db.stmt(`CREATE TABLE IF NOT EXISTS pc_audit_intents(id TEXT PRIMARY KEY,stream TEXT NOT NULL REFERENCES streams(id),
      body TEXT NOT NULL,charge INTEGER NOT NULL)`).run());
    // Reconcile on the original stream, even if the configured sink changed.
    for(;;) {
      const pending=db.stmt('SELECT * FROM pc_audit_intents ORDER BY rowid LIMIT 64').all();
      if(!pending.length)break;
      db.tx(()=>{for(const r of pending) {
        const {tool,conn,time}=JSON.parse(r.body);
        apply({id:r.id,target:r.stream,kind:'outcome_unknown',body:JSON.stringify(cleanEvent({at:time,tool,conn,
          decision:'allow',outcome:'error',code:'outcome_unknown'}))});
      }});
    }
    stream=journal.bind('audit',destination);
    drain=openJournalDrain({journal,env,log});
    if(autoStart)drain.start();
  } catch(e) { close(); throw e; }
  function stats() {
    const sorted=samples.slice().sort((a,b)=>a-b), p=q=>sorted[Math.ceil(q*sorted.length)-1]??0;
    const backlog=db.stmt(`SELECT used_records AS n FROM writer_capacity WHERE sink='audit'`).get().n;
    return {enabled:true,sink:destination.kind==='file'?'file':'repo',backlog,buffered:group.length,calls,syncs,
      syncs_per_call:calls?syncs/calls:0,ack_ms:{p50:p(.5),p95:p(.95),p99:p(.99)}};
  }
  async function run(msg,event,execute) {
    calls++;
    const initial=clean(event);
    if(!initial)throw Error('AUDIT_INVALID');
    const id=effectOf(msg.params.name,msg.params.arguments??{})==='read'?null:randomUUID();
    if(id) {
      try { await commit('intent',id,{id,tool:initial.tool,conn:initial.conn,time:initial.at,kind:'intent'}); }
      catch { throw Error('AUDIT_STORAGE_FULL'); }
      await point?.('intent');
    }
    let reply,terminal,failure;
    try { reply=await execute(e=>{terminal=e;},initial); } catch(e) { failure=e; }
    await point?.('effect');
    try {
      const outcome=clean({...initial,...terminal,outcome:failure?'error':terminal?.outcome??'error'});
      await commit('outcome',id,outcome);
    } catch { throw Error(id?'OUTCOME_UNKNOWN':'AUDIT_STORAGE_FULL'); }
    await point?.('outcome');
    if(failure)throw failure;
    return reply;
  }
  return {enabled:true,run,stats,flush:async()=>{flush();await drain.tick();},
    async stop(){flush();await drain.stop();close();}};
}
