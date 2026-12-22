import {quotaRecord} from './cron-state.js';
import {inspectDO,schemaStep} from './cf-schema.js';
// No KV, no caller-supplied endpoints, no raw upstream errors in reports.
export const limits = Object.freeze({workers:100000, reads:100000, writes:1000, deletes:1000, lists:1000, objects:100000, rowsRead:5000000, rowsWritten:100000});
const labels = {workers:'Worker requests',reads:'KV reads',writes:'KV writes',deletes:'KV deletes',lists:'KV lists',objects:'Durable Object requests',rowsRead:'SQLite rows read',rowsWritten:'SQLite rows written'};
const DAY=86400000, iso=t=>new Date(t).toISOString(), date=t=>iso(t).slice(0,10);
const permission='Cloudflare token needs Account Analytics:Read on this account.';
const unavailable='Analytics unavailable or incomplete. Missing values are not zero.';
const setup='Configure CF_ANALYTICS_TOKEN with Account Analytics:Read and CF_ANALYTICS_ACCOUNT.';
const storage='Quota snapshot unavailable. Check the private LOG_KEEP_REPO and its Contents permissions.';
const sets={
  workers:['workersInvocationsAdaptive','requests',['workers']],
  kv:['kvOperationsAdaptiveGroups','requests',['reads','writes','deletes','lists']],
  objects:['durableObjectsInvocationsAdaptiveGroups','requests',['objects']],
  sql:['durableObjectsPeriodicGroups','rowsRead rowsWritten',['rowsRead','rowsWritten']]
};
const actions=new Map(Object.entries({read:'reads',get:'reads',getwithmetadata:'reads',write:'writes',put:'writes',delete:'deletes',list:'lists'}));
export function summarize(kind, rows, day, keys=sets[kind][2]) {
  if (!Array.isArray(rows) || rows.length>=1000) return false;
  const totals=Object.fromEntries(keys.map(k=>[k,0])), scripts=new Map();
  for(const row of rows) {
    const dim=row?.dimensions || {}, name=dim.scriptName;
    const target=kind==='kv' ? [actions.get(String(dim.actionType).toLowerCase())] : keys;
    if (!target[0]) return false;
    for(const key of target) {
      const n=row?.sum?.[kind==='sql'?key:'requests'];
      if(!Number.isFinite(n)||n<0) return false;
      totals[key]+=n;
      if(typeof name==='string' && name) {
        const part=scripts.get(name)||{};
        part[key]=(part[key]||0)+n;
        scripts.set(name,part);
      }
    }
  }
  Object.assign(day.used,totals);
  for(const [name,counts] of scripts) {
    let item=day.scripts.find(s=>s.name===name);
    if(!item) day.scripts.push(item={name,used:{}});
    Object.assign(item.used,counts);
  }
  return true;
}

// Shared by the individual dataset reader and the scheduled GraphQL batch.
function dataset(kind,start,end,byScript,shape,alias) {
  const [table,fields]=sets[kind];
  const dims=[kind==='kv'?'actionType':'',byScript?'scriptName':''].filter(Boolean).join(' ');
  const [lo,hi]=shape?.range || ['datetime_geq','datetime_lt'];
  const scalar=shape?.scalar||'Time';
  const from=alias==='sample'?'from':alias+'From',to=alias==='sample'?'to':alias+'To';
  const selection=`${alias}:${table}(limit:1000,filter:{${lo}:$${from},${hi}:$${to}}) { ${dims?'dimensions { '+dims+' }':''} sum { ${shape?.sums.join(' ')||fields} } }`;
  const stamp=t=>iso(t).replace(/\.\d+Z$/,'Z');
  return {selection,scalar,from:lo.startsWith('date_')?date(start-(lo==='date_gt'?DAY:0)):stamp(start),to:hi.startsWith('date_')?date(start):stamp(end-(hi==='datetime_leq'?1000:0))};
}
async function query(env,send,kind,start,end,byScript,shape) {
  const {selection,scalar,from,to}=dataset(kind,start,end,byScript,shape,'sample');
  const query=`query FreeQuota($account:string!,$from:${scalar}!,$to:${scalar}!){ viewer { accounts(filter:{accountTag:$account}) { ${selection} } } }`;
  const variables={account:env.CF_ANALYTICS_ACCOUNT,from,to};
  const data=await graph(env,send,query,variables);
  if(data?.viewer?.accounts?.length===0) throw Error(permission);
  return data?.viewer?.accounts?.[0]?.sample;
}
async function graph(env,send,query,variables={},partial=false) {
  const r=await send('https://api.cloudflare.com/client/v4/graphql',{method:'POST',redirect:'manual',signal:AbortSignal.timeout(6000),headers:{authorization:'Bearer '+env.CF_ANALYTICS_TOKEN,'content-type':'application/json'},body:JSON.stringify({query,variables})});
  if(r.status>=300 && r.status<400){await r.body?.cancel();throw Error(unavailable);}
  if([401,403].includes(r.status)) throw Error(permission);
  const result=await r.json();
  // GraphQL can return good counters alongside a failed historical alias.
  // Only accept partial data when the error identifies the affected alias.
  const account=result?.data?.viewer?.accounts?.[0];
  if(partial && r.ok && account && result.errors?.length &&
     result.errors.every(e=>Array.isArray(e.path) && e.path[0]==='viewer' &&
       e.path[1]==='accounts' && /^(workers|kv|objects|sql)[01]$/.test(e.path[3]))){
    for(const error of result.errors)delete account[error.path[3]];
    return result.data;
  }
  if(result?.errors?.some(x=>/forbidden|not authori[sz]ed|permission|access denied|does not have access/i.test(x.message))) throw Error(permission);
  if(result?.errors?.some(x=>/unknown field|cannot query field|unknown argument|not supported|introspection.*disabled/i.test(x.message))) throw Error('unsupported');
  if(!r.ok||result?.errors?.length) throw Error(unavailable);
  return result.data;
}
async function discover(env,send) {
  try {return await inspectDO(query=>graph(env,send,query));}
  catch(e) {return {objects:null,sql:null,transient:true,problem:e.message===permission?permission:e.message==='unsupported'?null:unavailable};}
}
export async function collectDay(env,send,start,end,schema) {
  schema ??= await discover(env,send);
  const day={date:date(start),at:end,used:{},scripts:[],accountOnly:[],unsupported:[]};
  if(schema.problem)day.error=schema.problem;
  for(const kind of Object.keys(sets)) {
    const shape=schema[kind];
    const keys=sets[kind][2];
    if(shape===null) {if(!schema.problem)day.unsupported.push(...keys);continue;}
    const wanted=kind==='sql'?shape.sums:keys;
    day.unsupported.push(...keys.filter(k=>!wanted.includes(k)));
    for(const byScript of (kind==='kv'||shape?.script===false?[false]:[true,false])) {
      try {
        const rows=await query(env,send,kind,start,end,byScript,shape);
        if(!summarize(kind,rows,day,wanted)) throw Error(unavailable);
        if(!byScript) day.accountOnly.push(kind);
        break;
      } catch(e) {
        if(e.message===permission) {day.error=permission; if(kind==='workers') return day; break;}
        if(!byScript && e.message==='unsupported') day.unsupported.push(...wanted);
        else if(!byScript) day.error ||= unavailable;
      }
    }
  }
  return day;
}
// Lowercase keys come from the existing settings overlay; uppercase is the deploy fallback.
function alertPair(value) {
  if (typeof value !== 'string' || !/^[1-9]\d?\s*,\s*(?:[1-9]\d?|100)$/.test(value)) return null;
  const pair = value.split(',').map(Number);
  return pair[0] < pair[1] ? pair : null;
}
export const quotaRules = {
  cf_quota_saver: x => x === '' || x === 'on' || x === 'off',
  cf_quota_saver_percent: x => /^[5-9]\d$/.test(x),
  cf_quota_alert_percents: x => !!alertPair(x),
};
export function quotaSettings(env = {}) {
  const override = quotaRules.cf_quota_saver(env.cf_quota_saver) ? env.cf_quota_saver : '';
  return {
    override, enabled: (override || env.CF_QUOTA_SAVER) === 'on',
    saverPercent: quotaRules.cf_quota_saver_percent(env.cf_quota_saver_percent) ? Number(env.cf_quota_saver_percent) : 90,
    alertPercents: alertPair(env.cf_quota_alert_percents) || [50, 80],
  };
}
export function quotaView(snapshot,enabled=false,now=Date.now(),settings=quotaSettings()) {
  const {saverPercent, alertPercents} = settings;
  const [info, warn] = alertPercents;
  const today=date(now), start=Date.parse(today+'T00:00:00Z');
  const day=snapshot?.days?.find(d=>d.date===today), elapsed=day?.at-start;
  const fresh=elapsed>0 && day.at<=now && now-day.at<=3600000;
  const alerts=[];
  const rows=Object.entries(limits).map(([key,limit])=>{
    const n=day?.used?.[key], used=Number.isFinite(n)&&n>=0?n:null;
    const percent=used===null?null:used*100/limit;
    const threshold=percent>=warn?warn:percent>=info?info:0;
    if(threshold) alerts.push({level:threshold===warn?'warn':'info',text:`Cloudflare Free: ${labels[key]} reached ${threshold}% (${used} of ${limit} today, UTC).`});
    return {key,label:labels[key],state:day?.unsupported?.includes(key)?'unsupported':used===null?'unknown':'measured',limit,used,percent,projected:used!==null&&elapsed>0?Math.ceil(used*DAY/elapsed):null};
  });
  const saver=enabled && fresh && Number.isFinite(day.used?.workers) && day.used.workers*100>=limits.workers*saverPercent;
  return {today,at:day?.at,rows,alerts,saver,enabled,saverPercent,alertPercents,days:snapshot?.days||[],error:snapshot?.error||day?.error||(!fresh?'Waiting for a fresh UTC snapshot.':null)};
}

const cache=new Map();
const configured=env=>!!(env.CF_ANALYTICS_TOKEN?.trim() && env.CF_ANALYTICS_ACCOUNT?.trim());
async function file(env,send,now) {
  const headers={authorization:'Bearer '+env.MCP_GH_PAT,'user-agent':'github-mcp-quota',accept:'application/vnd.github+json','content-type':'application/json'};
  const gh=(path,init={})=>send('https://api.github.com/repos/'+path,{headers,redirect:'manual',signal:AbortSignal.timeout(5000),...init});
  if(!env.MCP_GH_PAT||!/^[-\w.]+\/[-\w.]+$/.test(env.GH_REPO)) throw Error(storage);
  // Resolve the live log pointer on every cache miss, including after rollover.
  const variable=await gh(env.GH_REPO+'/actions/variables/LOG_KEEP_REPO');
  if(!variable.ok) throw Error(storage);
  const repo=(await variable.json()).value;
  if(!/^[\w-]+\/[\w-][\w.-]*$/.test(repo)||repo.split('/')[0].toLowerCase()!==env.GH_REPO.split('/')[0].toLowerCase()||repo.toLowerCase()===env.GH_REPO.toLowerCase()) throw Error(storage);
  const meta=await gh(repo);
  const identity=meta.ok ? await meta.json() : null;
  if(identity?.private!==true || identity.visibility!=='private' || identity.full_name?.toLowerCase()!==repo.toLowerCase()) throw Error(storage);
  const pathFor=t=>repo+'/contents/usage/cloudflare/'+date(t)+'.json';
  async function read(t){
    const r=await gh(pathFor(t));
    if(!r.ok&&r.status!==404) throw Error(storage);
    const doc=r.ok?await r.json():null;
    if(doc && (doc.type!=='file'||doc.size>300000||!doc.sha)) throw Error(storage);
    const data=doc?JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(doc.content),c=>c.charCodeAt(0)))):null;
    return {data,sha:doc?.sha};
  }
  const {data,sha}=await read(now);
  return {data,async yesterday(){return (await read(now-DAY)).data;},async save(next){
    const bytes=new TextEncoder().encode(JSON.stringify(next));
    if(bytes.length>300000) throw Error(storage);
    let raw=''; for(let i=0;i<bytes.length;i+=8192) raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
    const put=await gh(pathFor(now),{method:'PUT',body:JSON.stringify({message:'Update daily Cloudflare Free usage '+date(now),sha,content:btoa(raw)})});
    if(!put.ok) throw Error(storage);
    await put.body?.cancel();
  }};
}
const cacheKey=(env,now)=>[env.GH_REPO,env.CF_ANALYTICS_ACCOUNT,date(now)].join(':');
function remember(env,now,data) {
  if(cache.size>=8) cache.delete(cache.keys().next().value);
  cache.set(cacheKey(env,now),{until:now+300000,data});
}
const attempts=new Map();
const scope=env=>JSON.stringify([env.GH_REPO,env.CF_ANALYTICS_ACCOUNT]);
async function latest(env){
  const local=attempts.get(scope(env));
  const stored=await quotaRecord(env).catch(()=>null);
  return (stored?.lastAttempt||0)>(local?.lastAttempt||0)?stored:local;
}
// Home is cache-only. The ordinary status endpoint remains the explicit refresh path.
export function cachedQuota(env, now = Date.now()) {
  if (!configured(env)) return null;
  const entry = cache.get(cacheKey(env, now));
  if (!entry?.data || entry.until <= now) return null;
  const settings = quotaSettings(env);
  return quotaView(entry.data, settings.enabled, now, settings);
}
// Only today's counters cross isolates, on the existing diagnostics write.
export async function homeQuota(env, now=Date.now()) {
  if (!configured(env)) return null;
  const record=await latest(env);
  const warm=cachedQuota(env,now);
  const day=record?.sample;
  if (record?.sampleScope!==scope(env) || day?.date!==date(now) || (warm?.at||0)>=day.at) return warm;
  const settings=quotaSettings(env);
  return quotaView({days:[day],error:record.attemptError},settings.enabled,now,settings);
}
export async function quotaStatus(env,now=Date.now(),send=fetch) {
  const [view,record]=await Promise.all([snapshotStatus(env,now,send),env.CF_ANALYTICS_TOKEN?latest(env):null]);
  if(!configured(env) && record?.attemptScope!==scope(env))return view;
  const {sample,sampleScope,plan,attemptScope,...diagnostics}=record||{};
  return {...view,...diagnostics};
}
async function snapshotStatus(env,now,send) {
  const settings=quotaSettings(env);
  const view=data=>quotaView(data,settings.enabled,now,settings);
  if(!configured(env)) return view({error:setup});
  const cached=cache.get(cacheKey(env,now));
  let data=cached?.data;
  if(!(cached?.until>now)) {
    try { data=(await file(env,send,now)).data; }
    catch { data={error:storage}; }
    remember(env,now,data);
  }
  try {return view(data);} catch {return view({error:storage});}
}
export async function saverOn(env) {
  if(!quotaSettings(env).enabled) return false;
  // Never hold up registration recovery or authorization polling during a GitHub outage.
  let timer;
  try {return await Promise.race([snapshotStatus(env,Date.now(),fetch).then(q=>q.saver),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),1200);})]);}
  finally {clearTimeout(timer);}
}
const INTERVAL=30*60000;
export function quotaSlot(now) {
  return Math.floor(now/60000)%30===5;
}
export function quotaDue(now,at) {
  // A delayed :05 publication (e.g. :06) must not suppress the :35 sample.
  return !Number.isFinite(at) || Math.floor(now/INTERVAL)>Math.floor(at/INTERVAL);
}
const active=new Map();
export function quotaTick(env,net,now=net.quotaAt??Date.now()) {
  if(net.quotaAt===undefined)return tick(env,net,now);
  if(!env.CF_ANALYTICS_TOKEN||!quotaSlot(now))return Promise.resolve(null);
  const key=scope(env);
  if(active.has(key))return active.get(key);
  const job=tick(env,net,now).finally(()=>active.delete(key));
  active.set(key,job);
  return job;
}
async function tick(env,net,now) {
  const previous=await latest(env);
  const scheduled=net.quotaAt!==undefined;
  const same=previous?.attemptScope===scope(env);
  if(scheduled && same && !quotaDue(now,previous.lastAttempt))return null;
  const plan=same && previous.plan ? {...previous.plan} : {};
  const record=async(outcome,error=null,day=null)=>{
    const next={lastAttempt:now,lastSuccess:outcome==='published'?now:previous?.lastSuccess??null,outcome,attemptError:error};
    if(scheduled)Object.assign(next,{plan,attemptScope:scope(env)});
    const sample=day || (previous?.sampleScope===scope(env) && previous.sample);
    if (sample?.date===date(now)) {
      next.sampleScope=scope(env);
      next.sample={date:sample.date,at:sample.at,used:Object.fromEntries(Object.keys(limits).filter(k=>Number.isFinite(sample.used?.[k])).map(k=>[k,sample.used[k]])),unsupported:Object.keys(limits).filter(k=>sample.unsupported?.includes(k))};
    }
    if(attempts.size>=8)attempts.delete(attempts.keys().next().value);
    attempts.set(scope(env),next);
    await quotaRecord(env,next).catch(()=>console.warn('Quota diagnostics temporarily unavailable.'));
    if(error)console.warn('Cloudflare quota: '+error);
    return error && error!==previous?.attemptError ? error : null;
  };
  if(!configured(env))return record('skipped',setup);
  if(!(net.left()>=(scheduled?11:14)))return record('skipped',budgetError);
  try {return await sample(env,net,now,record,scheduled?plan:null);}
  catch {await record('failed',storage);throw Error(storage);}
}
const budgetError='Cron request budget is unknown or too low to publish.';
// One measurement request per scheduled opportunity. Alias today's counters and at
// most one missing historical day (at most eight datasets) in the same query.
// Cold start uses full discovery once. Daily renewal shares the measurement query.
async function quotaBatch(env,send,start,now,prior,plan,canDiscover) {
  let discoveryError,unsupported=false;
  // Reserve one batch request and the normal storage/event allowance.
  if(!plan.schema && canDiscover){
    delete plan.steps;
    const schema=await discover(env,send);
    if(schema.transient){
      discoveryError=schema.problem;
      unsupported=!schema.problem;
      plan.refreshAfter=now+INTERVAL;
    }else{
      plan.schema=schema;
      plan.refreshAfter=now+DAY;
    }
  }
  const windows=[start];
  const history=Array.from({length:7},(_,i)=>start-(i+1)*DAY);
  const previous=t=>prior.find(d=>d.date===date(t));
  // Yesterday's last sample isn't a complete day. Retry an incomplete
  // window at most three times, even when retaining its original timestamp.
  const retryable=t=>{
    const old=previous(t);
    if(!old || (old.attempts||0)>=3)return false;
    // During schema warm-up, don't replace a complete set of counters
    // with a Workers/KV-only row or burn its remaining retry allowance.
    return plan.schema || !['objects','rowsRead','rowsWritten'].some(k=>Number.isFinite(old.used?.[k]));
  };
  const from=history.find(t=>previous(t)?.at<t+DAY && retryable(t)) ??
    history.find(t=>!previous(t)) ??
    history.find(t=>plan.schema && previous(t).pendingSchema && retryable(t)) ??
    history.find(t=>previous(t).error && retryable(t));
  if(from!==undefined && !(plan.historyAfter>now))windows.push(from);
  const days=windows.map((from,i)=>({date:date(from),at:i?from+DAY:now,used:{},scripts:[],accountOnly:[],unsupported:[]}));
  const fields=[],declarations=['$account:string!'],variables={account:env.CF_ANALYTICS_ACCOUNT};
  const parts=[];
  for(const [i,day] of days.entries()){
    if(!plan.schema){
      day.pendingSchema=true;
      if(unsupported)day.unsupported.push('objects','rowsRead','rowsWritten');
      if(discoveryError)day.error=discoveryError;
    }
    for(const kind of Object.keys(sets)){
      const shape=plan.schema?.[kind],keys=sets[kind][2];
      if((kind==='objects'||kind==='sql')&&!plan.schema)continue;
      if(shape===null){day.unsupported.push(...keys);continue;}
      const wanted=kind==='sql'?shape.sums:keys;
      day.unsupported.push(...keys.filter(k=>!wanted.includes(k)));
      const alias=kind+i;
      const byScript=kind!=='kv' && shape?.script!==false && !plan.accountOnly?.includes(kind);
      const q=dataset(kind,windows[i],day.at,byScript,shape,alias);
      declarations.push(`$${alias}From:${q.scalar}!`,`$${alias}To:${q.scalar}!`);
      variables[alias+'From']=q.from;
      variables[alias+'To']=q.to;
      fields.push(q.selection);
      parts.push({day,kind,alias,byScript,wanted});
    }
  }
  let step;
  try{
    if(!(plan.refreshAfter>now))step=schemaStep(plan);
    const query=`query FreeQuota(${declarations.join(',')}) { ${step?.selection||''} viewer { accounts(filter:{accountTag:$account}) { ${fields.join(' ')} } } }`;
    const data=await graph(env,send,query,variables,true);
    const account=data?.viewer?.accounts?.[0];
    if(!account)throw Error(data?.viewer?.accounts?.length===0?permission:unavailable);
    for(const {day,kind,alias,byScript,wanted} of parts){
      if(!summarize(kind,account[alias],day,wanted)){
        day.error=unavailable;
        if(byScript)plan.accountOnly=[...new Set([...(plan.accountOnly||[]),kind])];
      }else if(!byScript)day.accountOnly.push(kind);
    }
    if(step){
      try{
        step.accept(data);
        if(!plan.steps){
          plan.refreshAfter=now+DAY;
          delete plan.accountOnly;
        }
      }catch{
        delete plan.steps;
        plan.refreshAfter=now+INTERVAL;
        days[0].error=unavailable;
      }
    }
  }catch(e){
    // A retention or query-limit error for history must not block today on
    // every tick. Isolate the next sample.
    if(windows.length>1)plan.historyAfter=now+2*INTERVAL;
    if(e.message==='unsupported'){
      // Do not retry a rejected query inside this slot. Fall back to the
      // account-level shape and re-learn optional fields on a later tick.
      delete plan.schema;
      delete plan.steps;
      if(!step)plan.accountOnly=['workers'];
      plan.refreshAfter=now+INTERVAL;
    }
    days[0].error=e.message===permission?permission:unavailable;
    return [days[0]];
  }
  return days;
}
function carryPending(day,old){
  if(!day.pendingSchema || !old || old.date!==day.date)return;
  const keys=['objects','rowsRead','rowsWritten'];
  for(const key of keys){
    if(!Number.isFinite(old.used?.[key]))continue;
    day.used[key]=old.used[key];
    day.unsupported=day.unsupported.filter(k=>k!==key);
  }
  for(const kind of ['objects','sql'])if(old.accountOnly?.includes(kind))day.accountOnly.push(kind);
  for(const row of old.scripts||[]){
    const values=Object.fromEntries(keys.filter(k=>Number.isFinite(row.used?.[k])).map(k=>[k,row.used[k]]));
    if(!Object.keys(values).length)continue;
    const script=day.scripts.find(s=>s.name===row.name);
    if(script)Object.assign(script.used,values);
    else day.scripts.push({name:row.name,used:values});
  }
}
async function sample(env,net,now,record,plan) {
  // Finish within the cron's shared subrequest allowance, leaving a PUT and room for events.
  const send=(url,init)=>{if(net.left()<=5) throw Error('budget'); return net.fetch(url,init);};
  const start=Math.floor(now/DAY)*DAY;
  if(now-start<1000) return record('skipped','UTC day has just started.');
  const target=await file(env,net.fetch,now);
  let prior=target.data?.days||[];
  if(plan ? !quotaDue(now,prior[0]?.at) : prior[0]?.at>=now-600000) return record('recent',null,prior[0]);
  if(plan && !target.data){
    const yesterday=await target.yesterday().catch(()=>null);
    if(Array.isArray(yesterday?.days))prior=yesterday.days;
  }
  const batch=plan && await quotaBatch(env,send,start,now,prior,plan,net.left()>=11);
  const schema=plan?null:await discover(env,send);
  const current=plan?batch[0]:await collectDay(env,send,start,now,schema);
  if(current.error && prior[0]?.date===current.date && Object.keys(current.used).length===0) {
    const failed={days:prior,error:current.error};
    remember(env,now,failed); console.warn(current.error);
    if(target.data?.error!==current.error && net.left()>4) await target.save(failed);
    return record('failed',current.error,prior[0]);
  }
  carryPending(current,prior.find(d=>d.date===current.date));
  const days=[current];
  const missing=Array.from({length:7},(_,i)=>date(start-(i+1)*DAY)).some(d=>!prior.some(p=>p.date===d));
  for(let i=1;i<=7;i++) {
    const from=start-i*DAY, old=prior.find(d=>d.date===date(from));
    if(plan){
      const historical=batch.find(d=>d.date===date(from));
      if(historical){
        const attempts=(old?.attempts||0)+1;
        // Keep values, attribution and timestamp together. A partial reply
        // must not make an older estimate look like a full-day measurement.
        if(historical.error && old && Object.keys(old.used||{}).length)
          days.push({...old,error:historical.error,attempts});
        else days.push({...historical,attempts});
      }
      else if(old)days.push(old);
      continue;
    }
    if(old && (!old.error || missing || (old.attempts||1)>=3)) { days.push(old); continue; }
    if(net.left()<14||current.error===permission) {if(old)days.push(old); continue;}
    const historical=await collectDay(env,send,from,from+DAY,schema);
    historical.attempts=(old?.attempts||0)+1;
    days.push(historical);
  }
  if(!(net.left()>4)) return record('failed',current.error||budgetError);
  const data={days};
  if(current.error) console.warn(current.error);
  await target.save(data);
  remember(env,now,data);
  const settings=quotaSettings(env);
  const previous=quotaView(target.data,false,now,settings);
  for(const alert of quotaView(data,false,now,settings).alerts) {
    if(!previous.alerts.some(a=>a.text.split(' (')[0]===alert.text.split(' (')[0])) console.warn(alert.text);
  }
  return current.error?record(Object.keys(current.used).length?'partial':'failed',current.error,current):record('published',null,current);
}
