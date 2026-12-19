// Local-only. No request or response body crosses the storage boundary.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {effectOf} from '../worker/src/profiles.js';
import {cleanEvent} from './audit.mjs';
import {ownSecrets,PATTERNS} from './redact.mjs';
import {journalAvailable} from './journal-store.mjs';
import {openJournalWriter} from './journal-writer.mjs';
import {openJournalBatch,openAuditRows,claimAuditWriter} from './journal-batch.mjs';
import {openJournalDrain} from './journal-drain.mjs';
import {preparePage} from './pc-inbox.mjs';

const KiB=1024, MiB=KiB*KiB, maxGroup=256*KiB;
const boot=randomUUID();
function setting(value,def) {
  if(value===undefined || value==='')return def;
  if(!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)))throw Error('invalid journal setting');
  return Number(value);
}
export function requireAuditEngine() {
  if(!journalAvailable().ok)throw Error('MCP_AUDIT_DURABLE=1 requires built-in node:sqlite (Node 22.13+); no RAM fallback');
}
// Only explicitly constructed diagnostics may reach the local startup log.
class Startup extends Error {}
export function auditStartupMessage(e) {
  return e instanceof Startup ? `MCP_AUDIT_DURABLE: ${e.message}` :
    'MCP_AUDIT_DURABLE: check storage, AUDIT_SINK and repo upload authentication';
}
function acquire(dir) {
  const file=path.join(dir,'audit-owner.json');
  let release;
  try { release=claimAuditWriter(dir); }
  catch(e) {
    if(e.code!=='JOURNAL_LOCKED')throw e;
    let pid='unknown',run='unknown';
    try {
      if(fs.lstatSync(file).isFile()) {
        const info=JSON.parse(fs.readFileSync(file,'utf8'));
        if(Number.isSafeInteger(info.pid) && info.pid>0 && /^[a-f0-9-]{36}$/.test(info.boot)) {
          pid=info.pid; run=info.boot;
        }
      }
    } catch { /* the lock, not the advisory file, is authoritative */ }
    throw new Startup(`journal folder ${JSON.stringify(path.resolve(dir))} already owned (pid=${pid}, boot=${run}); choose a separate MCP_JOURNAL_DIR`);
  }
  const temp=file+'.'+randomUUID();
  try {
    fs.writeFileSync(temp,JSON.stringify({pid:process.pid,boot}),{flag:'wx',mode:0o600});
    fs.renameSync(temp,file);
  } catch(e) { release(); throw e; }
  return ()=>{
    try { fs.unlinkSync(file); } catch { /* diagnostic only */ }
    release();
  };
}
export async function startLocalAudit({env,sink,auditClient,secrets,log=()=>{},fetchImpl,autoStart=true}) {
  requireAuditEngine();
  const {dataDir}=await import('./paths.mjs');
  const {auditSettings}=await import('./audit.mjs');
  const dir=env.MCP_JOURNAL_DIR?.trim() || path.join(dataDir(env),'journal');
  let destination;
  if(sink.mode==='file') {
    fs.mkdirSync(sink.dir,{recursive:true,mode:0o700});
    destination=(await import('./journal-file.mjs')).bindFileRoot(sink.dir);
  } else if(sink.mode==='repo') {
    if(!['token','app','main'].includes(env.MCP_AUDIT_UPLOAD_AUTH?.trim().toLowerCase()))
      throw new Startup('AUDIT_SINK=repo requires MCP_AUDIT_UPLOAD_AUTH=token, app or main');
    const full_name=env.AUDIT_LOG_REPO?.trim(),branch=auditSettings(env).branch;
    if(!full_name)throw new Startup('set AUDIT_LOG_REPO to a private owner/repo');
    const spool=openJournalBatch({dir,env});
    let prior;
    try { prior=spool.streams('audit').find(s=>s.active)?.destination; }
    finally { spool.close(); }
    let info;
    try { info=await auditClient.runUpload(()=>auditClient.gh('GET',`/repos/${full_name}`)); }
    catch(e) {
      // Offline restarts can only continue the original verified binding.
      const transient=['sink_request_failed','rate_limited'].includes(e.code) || e.status>=500;
      if(!transient || prior?.kind!=='github' || prior.full_name.toLowerCase()!==full_name.toLowerCase() ||
          (branch && prior.branch!==branch))
        throw new Startup('cannot verify private AUDIT_LOG_REPO; check repository access and MCP_AUDIT_UPLOAD_AUTH');
      destination=prior;
      log('MCP_AUDIT_DURABLE: repository lookup unavailable; keeping the pinned repository ID and branch');
    }
    if(!destination) {
      const data=info?.data;
      if(data?.private!==true || !Number.isSafeInteger(data.id) || data.id<1)
        throw new Startup('AUDIT_LOG_REPO must be private and have a verified repository ID');
      destination={kind:'github',full_name,repo_id:data.id,
        branch:branch || (prior?.repo_id===data.id ? prior.branch : data.default_branch)};
    }
  } else throw new Startup('AUDIT_SINK=off is incompatible; set AUDIT_SINK=file or repo');
  return openAuditGate({dir,destination,env,secrets,log,fetchImpl,autoStart});
}
export function openAuditGate({dir,destination,env=process.env,secrets=()=>[],log=()=>{},point,autoStart=true,fetchImpl}={}) {
  requireAuditEngine();
  const delay=setting(env.MCP_JOURNAL_GROUP_MS,5);
  const cap=setting(env.MCP_JOURNAL_MAX_MIB,256)*MiB, reserve=setting(env.MCP_JOURNAL_RESERVE_MIB,16)*MiB;
  const floor=setting(env.MCP_JOURNAL_MIN_FREE_MIB,64)*MiB;
  if(delay>60000 || !dir || ![cap,reserve,floor].every(Number.isSafeInteger))throw Error('invalid audit journal configuration');
  const release=acquire(dir);
  let store,journal,stream,drain,closed=false,retryTimer;
  let group=[],bytes=0,timer,syncs=0,calls=0;
  const samples=[],unknown=new Set();
  function close() {
    if(closed)return;
    flush(); closed=true;
    clearTimeout(retryTimer);
    try { store?.close(); } finally { try { journal?.close(); } finally { release(); } }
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
  function capacity() {
    const used=fs.readdirSync(dir).reduce((sum,f)=>sum+(fs.lstatSync(path.join(dir,f),{throwIfNoEntry:false})?.size||0),0);
    const {bavail,bsize}=fs.statfsSync(dir);
    return n=>{
      const headroom=reserve+n*64*KiB;
      if(used+headroom>cap || bavail*bsize<floor+headroom)throw Error('journal_full');
    };
  }
  function settlement(r) {
    const {tool,conn,time}=JSON.parse(r.body);
    return {id:r.id,target:r.stream,kind:'outcome_unknown',body:JSON.stringify(cleanEvent({at:time,tool,conn,
      decision:'allow',outcome:'error',code:'outcome_unknown'}))};
  }
  // Only retry failed terminal writes. Other admitted effects may still be
  // running. Do not release capacity until the replacement row commits.
  function scheduleRecovery() {
    if(closed || retryTimer || !unknown.size)return;
    retryTimer=setTimeout(()=>{
      retryTimer=null;
      const ids=[];
      for(const id of unknown) { ids.push(id); if(ids.length===64)break; }
      try {
        const rows=[];
        for(const id of ids) {
          const r=store.intent(id);
          if(r)rows.push(settlement(r)); else unknown.delete(id);
        }
        if(rows.length) {
          const errors=store.commit(rows); syncs++;
          rows.forEach((row,i)=>{if(!errors[i])unknown.delete(row.id);});
        }
      } catch { /* retain the persisted reservation and retry */ }
      for(const id of ids)if(unknown.delete(id))unknown.add(id);
      scheduleRecovery();
    },1000);
    retryTimer.unref();
  }
  function flush() {
    clearTimeout(timer); timer=null;
    if(!group.length)return;
    const rows=group; group=[]; bytes=0;
    try {
      const errors=store.commit(rows,rows[0].reserved?undefined:capacity());
      syncs++;
      rows.forEach((row,i)=>{
        if(errors[i])return row.reject(errors[i]);
        samples.push(performance.now()-row.start); if(samples.length>2048)samples.shift();
        row.resolve();
      });
    } catch(e) { for(const row of rows)row.reject(e); }
  }
  function commit(kind,id,event) {
    return new Promise((resolve,reject)=>{
      if(closed)throw Error('audit closed');
      const body=JSON.stringify(event), size=Buffer.byteLength(body)+128;
      if(size>store.charge)throw Error('oversize audit record');
      const reserved=kind==='outcome' && !!id;
      if(group.length && (bytes+size>maxGroup || group[0].reserved!==reserved))flush();
      group.push({kind,id,body,target:stream,reserved,resolve,reject,start:performance.now()}); bytes+=size;
      if(!delay || group.length===64 || bytes>=maxGroup)flush();
      else timer??=setTimeout(flush,delay);
    });
  }
  try {
    openJournalWriter({dir}).close();
    store=openAuditRows({dir}); journal=openJournalBatch({dir,env});
    for(;;) {
      const pending=store.pending();
      if(!pending.length)break;
      const failure=store.commit(pending.map(settlement)).find(Boolean);
      if(failure)throw failure;
    }
    const prior=journal.streams('audit').find(s=>s.active)?.destination;
    stream=journal.bind('audit',destination);
    if(prior?.kind==='github' && destination.kind==='github' && prior.repo_id!==destination.repo_id)
      log(`MCP_AUDIT_DURABLE: repository ID changed ${prior.repo_id} -> ${destination.repo_id}; new stream, old backlog stays pinned`);
    drain=openJournalDrain({journal,env,log,fetchImpl});
    if(autoStart)drain.start();
  } catch(e) { close(); throw e; }
  function stats() {
    const sorted=samples.slice().sort((a,b)=>a-b), p=q=>sorted[Math.ceil(q*sorted.length)-1]??0;
    const backlog=store.backlog();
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
    } catch {
      if(id) { unknown.add(id); scheduleRecovery(); }
      throw Error(id?'OUTCOME_UNKNOWN':'AUDIT_STORAGE_FULL');
    }
    await point?.('outcome');
    if(failure)throw failure;
    return reply;
  }
  return {enabled:true,run,stats,flush:async()=>{flush();await drain.tick();},
    ingestInbox(page) {
      const prepared=preparePage(page,clean);
      flush();
      return store.ingest(prepared,stream,capacity());
    },
    inboxPublished(proof) {
      const high=new Map();
      for(const {target,local_seq} of store.mapped(proof))
        high.set(target,Math.max(high.get(target)||0,local_seq));
      return high.size>0 && [...high].every(([id,seq])=>journal.status(id).frontier.seq>=seq);
    },
    inboxReleased:(source,through)=>store.released(source,through),
    async stop(){flush();try {await drain.stop();} finally {close();}}};
}
