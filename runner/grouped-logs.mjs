import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {cleanEvent,makeAuditAppend,auditSettings} from './audit.mjs';
import {requestSummary,takeInternalRequests,runInternal} from './call-context.mjs';
import {usageSettings,rollupUpdater} from './usage-rollup.mjs';
import {updateIndex} from './log-keeper.mjs';
import {dataDir} from './paths.mjs';

import {logConfig,logFields} from '../worker/src/admin-next/log-writes.js';
export function logEnv(env){
  const values={};
  for(const [k,[,def]] of Object.entries(logFields)){
    const raw=String(env[k]??'').trim();
    if(!raw)continue;
    const v=typeof def==='boolean'?({on:true,off:false})[raw]:Number(raw);
    try {logConfig({[k]:v});values[k]=v}catch{}
  }
  return logConfig(values);
}
const hash=s=>createHash('sha256').update(s).digest('hex');
const urgent=e=>!['allow','note'].includes(e.decision) || e.err==='refused' || e.err==='no_access' ||
  /critical|security|emergency|stop|revoke|denied|blocked|unauthorized/i.test([e.tool,e.area,e.effect,e.code].join(' '));

// Each journal has one supervisor. A restart in the same run reopens the
// directory. Never share credentials, append state or a ref across roles.
export function groupedLogs({env=process.env,clients,live,commit,rateSample,root=dataDir(env),now=Date.now,alert=()=>{},quarantine=()=>{},log=console.log}){
  const cfg=auditSettings(env),usage=usageSettings(env);
  let settings=logEnv(env),timer,legacy=!!env.AUDIT_FLUSH_MS && !env.LOG_FLUSH_SECONDS;
  let reset=0,restore;
  const normal=()=>legacy?cfg.flushMs:settings.LOG_FLUSH_SECONDS*1000;
  const cadence=()=>reset>now()?Math.max(normal(),Math.min(600000,Math.max(60000,4*normal()))):normal();
  function observe(headers){
    const remaining=headers?.get('x-ratelimit-remaining'),limit=Number(headers?.get('x-ratelimit-limit'));
    const until=Number(headers?.get('x-ratelimit-reset'))*1000;
    if(remaining==null || !(limit>0 && Number(remaining)*10<limit && until>now() && until>reset))return;
    reset=until;
    log(`Log writer below 10% remaining; interval ${cadence()/1000}s until ${new Date(reset).toISOString()}`);
    if(timer)start();
    clearTimeout(restore);
    restore=setTimeout(()=>{reset=0;if(timer)start();log('Log writer rate reset; restored interval')},reset-now());
    restore.unref();
  }
  function start(){
    clearInterval(timer);
    timer=setInterval(()=>flush(),cadence());
    timer.unref();
  }
  function configure(values){
    const previous=cadence();
    settings=logConfig(values);legacy=false;
    if(timer && previous!==cadence()){
      if(pending.size)flush();
      start();
    }
    if((!settings.LOG_BATCH && reset<=now()) || bytes>=settings.LOG_BATCH_KB*1024)flush();
  }
  const spec=String(env.AUDIT_LOG_REPO||'').trim();
  const enabled=/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(spec);
  const stats={written:0,dropped:0,failures:0,last_error:null,last_flush:null,batches:0,files:0,api_calls_saved:0,skipped:0};
  const pending=new Map(),chains={},branches=new Map(),tails=new Map();
  // Process-local evidence: after a restart require a fresh successful delivery.
  const deliveries=new Map();
  const destination=d=>d && JSON.stringify([d.repo.toLowerCase(),d.branch,d.id]);
  const scope=hash(JSON.stringify([env.GITHUB_RUN_ID,env.GITHUB_RUN_ATTEMPT,spec,env.LOG_KEEP_REPO,cfg.dir,cfg.branch,usage]));
  const dir=path.join(root,'log-journal',scope);
  let seq=0,bytes=0,count=0,closing=false,lastBeat;
  const started=now();
  const file=id=>path.join(dir,id+'.json');
  function sync(){
    if(process.platform==='win32')return;
    const fd=fs.openSync(dir,'r');
    try {fs.fsyncSync(fd)} finally {fs.closeSync(fd)}
  }
  function persist(row){
    const tmp=file(row.id)+'.'+randomUUID()+'.tmp';
    const fd=fs.openSync(tmp,'wx',0o600);
    try {fs.writeFileSync(fd,JSON.stringify(row));fs.fsyncSync(fd)} finally {fs.closeSync(fd)}
    fs.renameSync(tmp,file(row.id));sync();
  }
  function remember(row){
    const n=row.events?.length||0;
    pending.set(row.id,{id:row.id,role:row.role,n,size:row.size,urgent:row.urgent,isolated:row.isolated===true});
    count+=n;bytes+=row.size;
  }
  if(enabled || (env.LOG_KEEP_REPO && env.LOG_KEEP_REPO!=='off')){
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const st=fs.lstatSync(dir);
    if(!st.isDirectory() || (process.getuid && (st.uid!==process.getuid() || st.mode&0o077)))throw Error('Unsafe log journal');
    const invalid=[];
    for(const name of fs.readdirSync(dir).sort()){
      if(!/^\d+-[\da-f-]+\.json$/.test(name))continue;
      const source=path.join(dir,name),raw=fs.readFileSync(source,'utf8');
      let row;
      try{
        row=JSON.parse(raw);
        if(!row || row.id+'.json'!==name || !['audit','logs'].includes(row.role))throw Error('Invalid log record');
      }catch{
        fs.renameSync(source,source+'.quarantine-'+randomUUID());
        invalid.push(name.slice(0,-5));
        continue;
      }
      seq=Math.max(seq,Number(name.split('-')[0]));
      // The serialized bytes are authoritative, even if size is missing or stale.
      row.size=Buffer.byteLength(raw);
      remember(row);
    }
    if(invalid.length){
      sync();stats.failures+=invalid.length;stats.last_error='Invalid log journal records quarantined';
      Promise.resolve().then(()=>quarantine(invalid.length,invalid.slice(0,24))).catch(()=>log('Journal quarantine alert unavailable'));
    }
  }
  function enqueue(row){
    row.id=String(++seq).padStart(16,'0')+'-'+randomUUID();
    row.size=Buffer.byteLength(JSON.stringify(row));
    persist(row);
    remember(row);
    return row.id;
  }
  const load=id=>JSON.parse(fs.readFileSync(file(id),'utf8'));
  function retire(item,failed=false){
    if(failed)fs.renameSync(file(item.id),file(item.id)+'.quarantine');
    else fs.unlinkSync(file(item.id));
    pending.delete(item.id);bytes-=item.size;count-=item.n;
    if(!failed)stats.written+=item.n;
  }
  function add(events,internal=false){
    if(!enabled)return 0;
    let beat=lastBeat;
    const clean=events.map(cleanEvent).filter(Boolean).filter(e=>{
      if(!settings.LOG_COALESCE_HEARTBEATS || e.area!=='heartbeat' || urgent(e))return true;
      const key=e.at.slice(0,16);
      if(key===beat)return false;
      beat=key;return true;
    });
    if(!clean.length)return count;
    const priority=clean.some(urgent) || events.some(e=>e?.critical || e?.security || e?.emergency);
    try {enqueue({role:'audit',events:clean,urgent:priority,slot:Math.floor((now()-started)/30000)})}
    catch(e){stats.failures++;stats.last_error='Audit journal unavailable';throw e}
    lastBeat=beat;
    if(!internal && (closing || priority || (reset<=now() && !settings.LOG_BATCH) || bytes>=settings.LOG_BATCH_KB*1024 || count>=(cfg.flushAt||cfg.maxBuffer)))flush('audit');
    return count;
  }
  async function repoInfo(role,repo){
    const gh=clients[role];
    let info=live ? await live.privateRepo(gh,repo) : branches.get(role+repo);
    if(!info){
      info=(await gh('GET','/repos/'+repo)).data;
      branches.set(role+repo,info);
    }
    return info;
  }
  async function target(role,row){
    const repo=row.target?.repo || (live ? (await live.resolve(role)).repo : role==='audit'?spec:env.LOG_KEEP_REPO.trim());
    if(!repo)throw Error('No log destination');
    const info=await repoInfo(role,repo);
    if(info.archived || (row.target?.id && info.id!==row.target.id))throw Error('Log destination unavailable');
    return {repo,branch:row.target?.branch || (role==='audit' && cfg.branch) || info.default_branch || 'main',id:info.id};
  }
  async function write(role,rows,dest,policy,onlyDays){
    const gh=clients[role], [owner,repo]=dest.repo.split('/');
    const base={owner,repo,branch:dest.branch};
    const days=new Map(),indexes=new Map(),files=new Map(),sent=new Map(),slots=new Set();
    let jobs=0;
    for(const r of rows){
      if(r.events){
        r.events.forEach((e,i)=>{
          const day=e.at.slice(0,10);
          if(onlyDays && !onlyDays.has(day))return;
          slots.add(day+':'+r.slot);
          if(!days.has(day))days.set(day,[]);
          days.get(day).push({...e,log_id:r.id+':'+i});
        });
      }else{
        const key=JSON.stringify([dest,r.path]);
        const data=Buffer.from(r.data,'base64');
        if(!r.index){
          const digest=hash(data.toString().replace(/^# live runner log \(#194\), written [^;]+;/,''));
          if(policy.LOG_SKIP_IDENTICAL && tails.get(key)===digest && !files.has(r.path)){stats.skipped++;stats.api_calls_saved+=7;continue}
          sent.set(key,digest);
        }else{
          jobs++;
          const p=r.index.dir+'/INDEX.md';
          if(!indexes.has(p))indexes.set(p,[]);
          indexes.get(p).push(r.index);
        }
        files.set(r.path,{path:r.path,bytes:data});
      }
    }
    if(!files.size && !days.size)return;
    let rate;
    try {if(rateSample)rate={at:new Date(now()).toISOString(),samples:rateSample()}}catch{}
    let total=0;
    const result=await commit(gh,{...base,message:`${role}: grouped log update (${rows.length})`,skipUnchanged:policy.LOG_SKIP_IDENTICAL,build:async head=>{
      const out=[...files.values()];
      for(const [p,entries] of indexes){
        let old='';
        try {old=(await gh('GET',`/repos/${dest.repo}/contents/${p}?ref=${head}`,undefined,{raw:true,accept:'application/vnd.github.raw'})).toString('utf8')}
        catch(e){if(e.status!==404)throw e}
        let next=old;
        for(const x of entries)next=updateIndex(next,x.month,x.name,x.row,x.others);
        if(next!==old)out.push({path:p,bytes:Buffer.from(next)});
      }
      for(const [day,events] of days){
        const prefix=day.slice(0,7)+'/'+day;
        // Reconcile at the exact head on every retry, including a crash
        // after publication but before unlink. Do not double-count usage.
        const append=makeAuditAppend(gh,(_,args)=>args.build(head));
        out.push(...await append({...base,path:`${cfg.dir}/${prefix}.jsonl`,project:old=>{
          const ids=new Set(events.map(e=>e.log_id));
          for(const m of old.toString().matchAll(/"log_id":"([\da-f:-]+)"/g))ids.delete(m[1]);
          const fresh=events.filter(e=>ids.has(e.log_id));
          return {text:fresh.map(e=>JSON.stringify(e)+'\n').join(''),also:usage.on && fresh.length?
            [{path:`${usage.dir}/${prefix}.json`,update:rollupUpdater(day,fresh,rate)}]:[]};
        }}));
      }
      total=out.length;
      return out;
    }});
    for(const [k,v] of sent)tails.set(k,v);
    if(result?.unchanged){stats.skipped++;return}
    stats.batches++;stats.files+=total;
    if(!env.AUDIT_FLUSH_MS)stats.api_calls_saved+=(slots.size-days.size)*(usage.on?11:8);
    stats.api_calls_saved+=5*Math.max(0,days.size-1)+5*Math.max(0,jobs+sent.size-1)+3*(jobs-indexes.size);
    return true;
  }
  const retryMinutes=[1,5,15];
  function deferArchive(row){
    const step=row.retryStep||0;
    row.retryAt=now()+retryMinutes[step]*60000;
    row.retryStep=Math.min(step+1,retryMinutes.length-1);
    persist(row);
  }
  // Keep the journal entry active (including for rescue) until this separate
  // commit succeeds. Neither the path nor the filename comes from keeper data.
  async function archive(item,row){
    try{
      const dest=await target(row.role,row);
      const [owner,repo]=dest.repo.split('/');
      const name=`${cfg.dir}/quarantine/${item.id}.json`;
      const bytes=Buffer.from(JSON.stringify(row)+'\n');
      await commit(clients[row.role],{owner,repo,branch:dest.branch,
        message:`${row.role}: quarantine ${item.id}`,skipUnchanged:true,
        build:async()=>[{path:name,bytes}]});
    }catch{
      stats.failures++;stats.last_error='Quarantine upload failed; journal retained';
      deferArchive(row);
      return;
    }
    retire(item,true);
    sync();
  }
  async function drain(role){
    if(role==='audit' && count){
      for(const {area,requests} of takeInternalRequests()){
        const {src,gh}=requestSummary(requests);
        if(gh)add([{tool:'(internal)',decision:'note',area,src,gh}],true);
      }
    }
    const queue=[...pending.values()].filter(x=>x.role===role);
    const blocked=new Set(),moved=new Set();
    const recovered=new Set(),ids=[];
    let isolated=0;
    // A successful probe releases the rest of an outage backlog for batching.
    // Keep isolating known validation failures until tested individually.
    function resetRecovered(row){
      if(!row.validationFailure && recovered.has(destination(row.target)))row.failures=0;
    }
    if(queue.some(x=>x.urgent))queue.sort((a,b)=>Number(!!b.urgent)-Number(!!a.urgent));
    let written=0;
    for(let i=0;i<queue.length;){
      const first=load(queue[i].id),pin=first.target;
      if(first.isolated && first.retryAt>now()){i++;continue}
      resetRecovered(first);
      if(first.path && blocked.has(first.path)){i++;continue}
      const items=[],rows=[],paths=new Set(),policy=reset>now()?{...settings,LOG_BATCH:true}:settings;
      let size=0;
      while(i<queue.length && size<policy.LOG_BATCH_KB*1024 && rows.length<5000){
        const item=queue[i],row=rows.length?load(item.id):first;
        if(rows.length && (first.isolated || row.isolated))break;
        resetRecovered(row);
        if(rows.length && (first.soloStatus || row.soloStatus || first.failures>=2 || row.failures>=2 || !policy.LOG_BATCH || (!policy.LOG_GROUP_KEEPER && (row.index||first.index))))break;
        if(row.target && (!pin || row.target.repo!==pin.repo || row.target.branch!==pin.branch || row.target.id!==pin.id))break;
        if(!row.target && first.target && rows.length)break;
        if(row.path && (paths.has(row.path)||blocked.has(row.path)))break;
        if(row.path){
          const index=row.index && row.index.dir+'/INDEX.md';
          if(paths.size+1+Number(!!index&&!paths.has(index))>policy.LOG_BATCH_FILES)break;
          paths.add(row.path);if(index)paths.add(index);
        }
        items.push(item);rows.push(row);size+=item.size;i++;
      }
      let dest,delivered=false;
      try {
        dest=await target(role,first);
        for(const row of rows)if(!row.target || (!row.target.id && dest.id)){row.target=dest;persist(row)}
        if(role==='audit'){
          const days=[...new Set(rows.flatMap(r=>r.events.map(e=>e.at.slice(0,10))))];
          const step=policy.LOG_BATCH?Math.floor(policy.LOG_BATCH_FILES/(usage.on?2:1)):1;
          for(let d=0;d<days.length;d+=step){
            if(await write(role,rows,dest,policy,new Set(days.slice(d,d+step))))delivered=true;
          }
        }else delivered=await write(role,rows,dest,policy);
      }
      catch(e){
        stats.failures++;stats.last_error='Log delivery failed; journal retained';
        if(dest)try{await live?.failed(dest.repo,e)}catch{}
        const status=e?.status ?? e?.response?.status;
        const validation=!!dest && !e?.final && [400,413,422].includes(status);
        const solo=validation && rows.length===1;
        const key=destination(dest),item=items[0];
        const repeated=solo && first.soloStatus===status && item.probe?.key===key;
        const confirmed=repeated && deliveries.get(key)!==item.probe.generation;
        if(solo && !repeated)item.probe={key,generation:deliveries.get(key)};
        if(!solo)for(const entry of items)delete entry.probe;
        recovered.delete(destination(pin));
        recovered.delete(destination(dest));
        for(const row of rows){
          row.failures=(row.failures||0)+1;
          row.validationFailure=validation;
          if(solo)row.soloStatus=status;
          else delete row.soloStatus;
          persist(row);
        }
        if(live && first.target && first.failures>=2 && !moved.has(first.id)){
          try{
            const next=await target(role,{});
            if(next.repo.toLowerCase()!==first.target.repo.toLowerCase()){
              for(const row of rows){
                row.target=next;row.failures=0;
                delete row.soloStatus;delete row.validationFailure;persist(row);
              }
              moved.add(first.id);
              stats.rerouted=(stats.rerouted||0)+rows.length;
              await Promise.resolve(alert(role)).catch(()=>{});
              i-=items.length;
              continue;
            }
          }catch{} // Keep this group pinned; unrelated destinations can progress.
        }
        if(first.isolated){
          // Re-test normal delivery first. Never archive on a transport failure.
          if(validation)await archive(item,first);
          else deferArchive(first);
        }else if(confirmed){
          first.isolated=true;
          persist(first);
          item.isolated=true;
          isolated++;
          if(!item.n && ids.length<24)ids.push(item.id);
          for(let j=0;j<item.n && ids.length<24;j++)ids.push(item.id+':'+j);
          await archive(item,first);
        }
        for(const row of rows)if(row.path)blocked.add(row.path);
        continue;
      }
      if(delivered){
        const key=destination(dest);
        deliveries.set(key,(deliveries.get(key)||0)+1);
        recovered.add(key);
      }
      for(const item of items){retire(item);written+=item.n}
      sync();stats.last_flush=new Date(now()).toISOString();
    }
    if(isolated){
      sync();stats.quarantined=(stats.quarantined||0)+isolated;
      stats.last_error='Undeliverable log records quarantined';
      try{await quarantine(isolated,ids)}catch{log('Journal quarantine alert unavailable')}
    }
    return {written};
  }
  function flush(role){
    if(!role)return Promise.all(['audit','logs'].map(flush));
    if(chains[role]){chains[role].again=true;return chains[role].promise}
    const state=chains[role]={};
    state.promise=Promise.resolve().then(async()=>{
      let written=0;
      do {
        state.again=false;
        try {written+=(await runInternal(role,()=>drain(role),{inherit:false})).written}
        catch {stats.failures++;stats.last_error='Log delivery failed; journal retained'}
      }while(state.again);
      return {written};
    }).finally(()=>{delete chains[role]});
    return state.promise;
  }
  function stage({owner,repo,branch,files,index,repoId}){
    const [f]=files;
    const id=enqueue({role:'logs',path:f.path,data:f.bytes.toString('base64'),index,
      ...(index?{target:{repo:owner+'/'+repo,branch,id:repoId}}:{})});
    if(bytes>=settings.LOG_BATCH_KB*1024 || closing || !settings.LOG_BATCH || !settings.LOG_GROUP_KEEPER)flush('logs');
    return id;
  }
  async function confirm(id){
    await flush('logs');
    if(pending.has(id))throw Error('Log delivery failed; journal retained');
    if(fs.existsSync(file(id)+'.quarantine'))throw Error('Log delivery failed; record quarantined');
  }
  const metrics=()=>({...stats,files_per_batch:stats.batches?stats.files/stats.batches:0,journal_pending:pending.size});
  const audit={enabled,add,size:()=>count,flush:()=>flush('audit'),stats:()=>({enabled,sink:enabled?'repo':'off',buffered:count,...metrics()})};
  const upload=Object.assign(args=>confirm(stage(args)),{resolvesBranch:true});
  function snapshot(){
    const rows=[],oldest=[];
    let left=980000,count=0;
    const priority=item=>item.isolated?1:item.urgent?2:0;
    const queue=[...pending.values()].sort((a,b)=>priority(b)-priority(a)||b.id.localeCompare(a.id));
    for(const item of queue){
      const row=load(item.id),n=Buffer.byteLength(JSON.stringify(row))+1;
      if(n>left){
        count++;
        const ids=row.events?row.events.map((_,i)=>row.id+':'+i):[row.id];
        oldest.unshift(...ids);
        if(oldest.length>1000)oldest.length=1000;
        continue;
      }
      rows.push(row);left-=n;
    }
    return {rows:rows.sort((a,b)=>a.id.localeCompare(b.id)),count,oldest:oldest.sort()};
  }
  async function replay(rows,report=()=>{}){
    const accepted=[],bad=[],ids=[],defaults=new Map();
    function validate(row){
      if(!row || typeof row.id!=='string' || !/^\d{16}-[a-f0-9-]{36}$/.test(row.id) || !['logs','audit'].includes(row.role))throw Error('Invalid journal');
      if(row.role==='audit'){
        if(!enabled || !Array.isArray(row.events) || !row.events.length || !row.events.every(e=>cleanEvent(e) && /^\d{4}-\d\d-\d\dT/.test(e.at)))throw Error('Invalid audit');
        row.events=row.events.map(cleanEvent);
      }else{
        const x=row.index;
        if(!env.LOG_KEEP_REPO || env.LOG_KEEP_REPO==='off' || row.events || typeof row.data!=='string' ||
          !/^runner-logs\/\d{4}-\d\d\/(?:live\/run-\d+|run-\d+-job-\d+)\.txt$/.test(row.path) ||
          Buffer.from(row.data,'base64').toString('base64')!==row.data ||
          (x && (x.dir!==path.posix.dirname(row.path)||x.name!==path.posix.basename(row.path)||
            typeof x.month!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(x.month)||x.dir!=='runner-logs/'+x.month||
            typeof x.row!=='string'||!Array.isArray(x.others)||
            !x.others.every(name=>typeof name==='string' && name.length<=255 && !/[\r\n]/.test(name)))))throw Error('Invalid log');
      }
      if(row.target && (typeof row.target.repo!=='string'||typeof row.target.branch!=='string'||/[\s~^:?*[\]\\]|\.\./.test(row.target.branch)))delete row.target;
      if(row.isolated!==true)delete row.isolated;
      if(!row.isolated || !Number.isInteger(row.retryStep) || row.retryStep<0 || row.retryStep>=retryMinutes.length ||
        !Number.isSafeInteger(row.retryAt) || row.retryAt>now()+900000){
        delete row.retryAt;delete row.retryStep;
      }
      delete row.failures;delete row.soloStatus;delete row.validationFailure;
      row.size=Buffer.byteLength(JSON.stringify(row));
    }
    for(const row of rows){
      try{validate(row)}catch{
        bad.push(row?.id);
        if(/^\d{16}-[a-f0-9-]{36}$/.test(row?.id)){
          if(Array.isArray(row.events) && row.events.length){
            for(let i=0;i<row.events.length && ids.length<24;i++)ids.push(row.id+':'+i);
          }else if(ids.length<24)ids.push(row.id);
        }
        continue;
      }
      if(pending.has(row.id)){accepted.push(row.id);continue}
      // Lost rescue acknowledgements must not re-enqueue or overwrite isolated evidence.
      if(fs.existsSync(file(row.id)+'.quarantine'))continue;
      if(row.target){
        const allowed=live?await live.resolve(row.role):{repo:row.role==='audit'?spec:env.LOG_KEEP_REPO};
        if(![allowed.repo,...(allowed.old||[])].includes(row.target.repo))delete row.target;
        else if(!(row.role==='audit' && cfg.branch && row.target.branch===cfg.branch)){
          const key=row.role+':'+row.target.repo;
          if(!defaults.has(key)){
            const info=await repoInfo(row.role,row.target.repo);
            defaults.set(key,info.default_branch||'main');
          }
          if(row.target.branch!==defaults.get(key))delete row.target;
        }
      }
      persist(row);remember(row);accepted.push(row.id);
    }
    if(bad.length)await report(bad,ids);
    await flush();
    return accepted.every(id=>!pending.has(id));
  }
  return {audit,stage,confirm,upload,flush,metrics,start,configure,observe,snapshot,replay,
    settings:()=>({...settings,LOG_FLUSH_SECONDS:cadence()/1000,configured_seconds:normal()/1000,rate_reset:reset>now()?reset:null}),
    close(){clearInterval(timer);timer=null;closing=true;return flush()},get interval(){return cadence()}};
}

export async function finishLogs(writer,heartbeat,stopKeeper,liveLog,logKeeper,fileAudit,deadlineMs,
  {now=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
  const policy=writer.settings();
  deadlineMs=Math.min(deadlineMs,policy.LOG_SHUTDOWN_SECONDS*1000);
  let remaining=policy.LOG_SHUTDOWN_RETRIES;
  const until=now()+deadlineMs;
  heartbeat.stop();stopKeeper();
  // Retry independently of slow producers, then check for late admissions.
  // The caller's outer deadline also bounds a hung network request.
  async function retry(first){
    await first;
    for(let delay=100;remaining && writer.metrics().journal_pending && now()<until;delay=Math.min(1000,delay*2)){
      await sleep(Math.min(delay,until-now()));
      if(now()>=until)return;
      remaining--;
      await writer.flush();
    }
  }
  await Promise.allSettled([retry(writer.close()),liveLog.drain('stop',{deadlineMs}),fileAudit?.flush(),logKeeper.pending()]);
  if(now()<until && remaining && writer.metrics().journal_pending)await retry(Promise.resolve());
}
