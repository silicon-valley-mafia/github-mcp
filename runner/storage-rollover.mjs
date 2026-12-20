import {setTimeout as delay} from 'node:timers/promises';
import {auditSettings} from './audit.mjs';
import {parseInternalToken} from '../worker/src/token-rules.js';
import {parseRunnerSetting} from '../worker/src/runner-settings.js';
import {roles as productionRoles,drillRole,registry,parseHistory,formatHistory,historyBranch,historyKey as productionHistory,eq,unique,validRepo} from '../worker/src/storage-roles.js';

const check=(ok,message)=>{if(!ok) throw Error(message);};
export const sizeFailure=e=>[403,413,422,507].includes(e?.status) &&
  !/rate limit|file size|single file/i.test(e.message) &&
  /repository (?:is )?too large|repository size|exceed(?:ed|s)?.{0,30}(?:storage quota|repository limit)|storage quota exceeded/i.test(e.message);
export function resolveRoles(base,state,history={}) {
  const view={...base};
  for(const {source,after} of state.moves||[]) {
    for(const [role,dest] of Object.entries(after)) {
      const old=history[role] ?? base[role].old;
      if(eq(view[role].repo,source) && old.some(r=>eq(r,source))) view[role]=dest;
    }
  }
  for(const [role,dest] of Object.entries(state.before||{})) {
    if(eq(view[role].repo,state.after[role].repo) || eq(view[role].repo,dest.repo)) view[role]=dest;
  }
  return view;
}
export function workerControl(env,fetchImpl=fetch,drill=false) {
  return async body=>{
    const r=await fetchImpl(env.WORKER_URL.replace(/\/+$/,'')+(drill?'/runner/storage/drill':'/runner/storage'),{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{'content-type':'application/json','x-runner-key':env.RUNNER_KEY},body:JSON.stringify(body)
    });
    check(r.ok,'storage coordinator unavailable');
    const result=await r.json();
    if(drill)check(result.drill===true,'isolated drill coordinator unavailable');
    return result;
  };
}
const emptyBlob='e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const blobBody={content:'',encoding:'utf-8'};
const confirmsBlob=r=>r.status===201 && r.data?.sha===emptyBlob;
const isPrivateRepo=(full,d)=>eq(d?.full_name,full) && d.private===true &&
  d.visibility==='private' && !d.archived && !d.disabled;
// Preserve PAT behavior. A loose empty blob changes no ref or commit.
const sleep=(ms,signal)=>delay(ms,undefined,{signal});
const hidden=status=>status===403 || status===404;
const WRITER_DEADLINE_MS=6500;
// Only local labels enter alerts. Never interpolate a response, exception or token.
class WriterFailure extends Error {
  constructor(kind,reason,skipCandidate=false) {
    super(`Storage rollover failed; writer check failed: ${kind} - ${reason}`);
    this.kind=kind;this.reason=reason;this.skipCandidate=skipCandidate;
  }
}
const limited=r=>r?.status===429 || (r?.status===403 &&
  /rate limit|too many requests/i.test(r.data?.message ?? r.message ?? ''));
const failureReason=r=>limited(r)?'rate limited':
  [401,403,404].includes(r?.status)?'no access':'not answering';
async function writerAccess(full,writers,{pause,log,branch,provision,appLimited}) {
  const started=performance.now(),path=`/repos/${full}`;
  const signal=AbortSignal.timeout(WRITER_DEADLINE_MS);
  const opts={allow:[403,404],includeCredential:true,signal};
  let retries=0,kind,failed,anonymous=false;
  const fail=(reason,skip=false)=>{throw new WriterFailure(kind,reason,skip);};
  const request=async(client,method,url,body)=>{
    signal.throwIfAborted();
    if(!client)fail('not answering');
    const r=await client(method,url,body,opts);
    signal.throwIfAborted();
    if(limited(r))fail('rate limited');
    if(r.status>=400 && !hidden(r.status))fail(failureReason(r));
    return r;
  };
  const validate=(d,pat=false)=>{
    if(!d || !eq(d.full_name,full))fail('wrong probe result',pat && !!d?.full_name);
    if(!d.private || d.visibility!=='private')fail('repo not private',pat);
    if(!isPrivateRepo(full,d))fail('no access',pat);
  };
  async function proveApp(client,meta,pin) {
    let reason='not answering';
    for(const backoff of [500,1000,2000,0]) {
      signal.throwIfAborted();
      if(!client)client=pin();
      if(client && !meta)meta=await request(client,'GET',path);
      if(!meta || meta.credentialKind!=='app') {
        reason=appLimited()?'rate limited':'not answering';
        meta=null;
      } else if(hidden(meta.status)) {
        reason='no access';meta=null;
      } else {
        validate(meta.data);
        const proof=await request(client,'POST',path+'/git/blobs',blobBody);
        if(proof.credentialKind!=='app')fail('wrong probe result');
        if(confirmsBlob(proof))return [client,meta.data];
        if(!hidden(proof.status))fail('wrong probe result');
        reason='no access';
      }
      if(!backoff)break;
      await pause(backoff,signal);signal.throwIfAborted();retries++;
    }
    fail(reason);
  }
  let first,expectedHead;
  try {
    for(const source of writers) {
      kind=source.kind;
      let writer=source;
      if(source.resolve) {
        // Discovery can do I/O. Bound it by this same role deadline, and never
        // start a late probe if discovery finishes after cancellation.
        let abort;
        const cancelled=new Promise((_,reject)=>{
          abort=()=>reject(signal.reason);
          signal.addEventListener('abort',abort,{once:true});
        });
        try {
          signal.throwIfAborted();
          writer=await Promise.race([source.resolve(full),cancelled]);
        } finally {signal.removeEventListener('abort',abort);}
        if(!writer)continue;
        kind=writer.kind;
        if(writer.denied)fail(writer.rateLimited?'rate limited':'no access');
      }
      let client=writer.client,data;
      const meta=writer.pin?null:writer.metadata??await request(client,'GET',path);
      if(writer.pin || (writer.detect && meta.credentialKind==='app')) {
        // A legacy injected client can report App without a configured source.
        anonymous=writer.detect && !writer.pin && !writer.drill;
        kind='App';
        [client,data]=await proveApp(client,meta,writer.pin);
      } else {
        if(hidden(meta.status))fail('no access',meta.status===404);
        data=meta.data;validate(data,true);
        if(data.permissions?.push===undefined) {
          const proof=await request(client,'POST',path+'/git/blobs',blobBody);
          if(hidden(proof.status))fail('no access');
          if(!confirmsBlob(proof))fail('wrong probe result',true);
        } else if(data.permissions.push!==true)fail('no write access (push=false)',true);
      }
      if(branch && branch!==data.default_branch) {
        const branchPath=name=>path+'/branches/'+encodeURIComponent(name);
        const missing=`missing branch ${branch}`;
        // Normalize thrown and returned GitHub statuses alike. Only a branch
        // lookup 404 may skip a candidate; the selection loop gates that skip.
        const branchRequest=async(writer,method,url,body)=>{
          signal.throwIfAborted();
          let result;
          try {result=await writer(method,url,body,opts);}
          catch(e) {
            if(signal.aborted || e?.name==='TimeoutError' || e?.name==='AbortError')fail('not answering within 6.5 s');
            if(e?.status!==404) {
              if([409,422].includes(e?.status))fail(missing);
              fail(failureReason(e));
            }
            result={status:404};
          }
          signal.throwIfAborted();
          if(limited(result))fail('rate limited');
          if([401,403].includes(result.status))fail('no access');
          if([409,422].includes(result.status))fail(missing);
          if(result.status>=400 && result.status!==404)fail('not answering');
          return result;
        };
        if(provision && !expectedHead) {
          // Never force-update a branch left by a previous attempt.
          const roleWriter=provision();
          const base=await branchRequest(roleWriter,'GET',branchPath(data.default_branch));
          expectedHead=base.data?.commit?.sha;
          if(base.status===404 || base.data?.name!==data.default_branch || !/^[a-f0-9]{40}$/i.test(expectedHead))fail(missing);
          const existing=await branchRequest(roleWriter,'GET',branchPath(branch));
          if(existing.status===404) {
            const created=await branchRequest(roleWriter,'POST',path+'/git/refs',{ref:`refs/heads/${branch}`,sha:expectedHead});
            if(created.status!==201)fail(missing);
          } else if(existing.data?.commit?.sha!==expectedHead)fail(missing);
          const verified=await branchRequest(roleWriter,'GET',branchPath(branch));
          if(verified.status===404 || verified.data?.name!==branch || verified.data.commit?.sha!==expectedHead)fail(missing);
        }
        const result=await branchRequest(client,'GET',branchPath(branch));
        if(result.status===404)fail(missing,true);
        if(result.data?.name!==branch || !result.data.commit?.sha || (expectedHead && result.data.commit.sha!==expectedHead))fail(missing);
      }
      first??=data;
    }
    return first;
  } catch(e) {
    failed=e instanceof WriterFailure?e:new WriterFailure(kind,signal.aborted?'not answering within 6.5 s':failureReason(e));
    if(anonymous)throw Error('unidentified writer');
    throw failed;
  } finally {
    const timing=`storage writer check duration_ms=${Math.round(performance.now()-started)} retries=${retries}`;
    if(!failed)log(timing);
    else log(timing,`failed=${failed.kind}:${failed.reason}`);
  }
}
function adoptionFailure(full,d,retry,tag) {
  if(!eq(d.full_name,full))return 'name changed';
  if(retry && d.id!==retry.id)return 'repository ID changed';
  if(retry && d.description!==tag)return 'deployment tag changed';
  if(!d.private || d.visibility!=='private')return 'not private';
  if(d.archived)return 'archived';
  if(d.disabled)return 'disabled';
  if(!Number.isFinite(d.size))return 'unknown size';
  if(d.size>64)return 'larger than 64 KiB';
}
function writerHint({kind,reason},repo) {
  if(reason==='no access' || reason==='no write access (push=false)')return `grant write access to ${repo} for ${kind}`;
  if(reason==='rate limited')return `wait for quota reset; retrying ${repo} next cycle`;
  if(reason.startsWith('not answering'))return `retrying ${repo} next cycle`;
  return `check the repository ${repo}`;
}
export function makeRollover({env,control,admin,credential,notify=()=>{},writeMarker,now=Date.now,drill=false,probePause=sleep,
  internalToken=()=>env.INTERNAL_TOKEN||'',pinApp=()=>null,userPat,reservePat,auditPat,extraWriter,appLimited=()=>false,log=console.log}) {
  function writersFor(role) {
    if(drill)return [{kind:'user PAT',client:credential(role),detect:true,drill:true}];
    if(role==='audit' && env.AUDIT_LOG_TOKEN)
      return [{kind:'user PAT (audit)',client:auditPat??credential(role)}];
    if(role!=='logs' && role!=='audit')return [{kind:'user PAT',client:credential(role)}];
    const route=parseInternalToken(internalToken()).value[role];
    // Internal user is a preference, not a ban on rate-limit fallback.
    const reserve=parseRunnerSetting('TOKEN_RESERVE_SWITCH_AT',env.TOKEN_RESERVE_SWITCH_AT).value>=0;
    const app=reserve && env.GH_APP_ID && env.GH_APP_PRIVATE_KEY;
    const user={kind:'user PAT',client:userPat??(app?admin:credential(role)),detect:!userPat && !app};
    const writers=[user];
    if(app) {
      const installation={kind:'App',pin:pinApp};
      if(route==='reserve')writers.unshift(installation);else writers.push(installation);
    }
    if(reserve && env.RESERVE_PAT)writers.push({kind:'reserve PAT',client:reservePat});
    if(route==='auto' && extraWriter)writers.push({kind:'extra token',resolve:full=>extraWriter(role,full)});
    return writers;
  }
  const auditBranch=drill?null:auditSettings(env).branch;
  const verifyWriter=(role,full,provision=false,writers=writersFor(role))=>writerAccess(full,writers,{
    pause:probePause,log,appLimited,branch:role==='audit' && auditBranch,
    provision:provision && role==='audit' ? ()=>credential(role) : null
  });
  const roles=drill?drillRole:productionRoles,keys=Object.keys(roles);
  const historyKey=drill?()=> 'STORAGE_DRILL_REPO_OLD':productionHistory;
  const base=registry(env,roles), root=`/repos/${env.GITHUB_REPOSITORY}/actions/variables`;
  const mode=String(env.STORAGE_ROLLOVER||'auto').toLowerCase();
  let state={moves:[]}, alert=null, handover=false;
  let markerPending=false,markerTimer;
  // Publication is irreversible. This retry owns no lease and touches no GitHub state.
  async function signalHandover() {
    if(markerTimer)clearTimeout(markerTimer);
    markerTimer=undefined;
    try {
      if(writeMarker)await writeMarker();
      else await notify('rotated'); // combined notifier for existing callers
      markerPending=false;
    } catch {
      if(!markerPending) {
        try {log('storage rollover: committed, handover pending');} catch {} // diagnostics cannot undo publication
      }
      markerPending=true;
      markerTimer=setTimeout(signalHandover,30000);
      markerTimer.unref?.();
    }
  }
  const deploymentTag=`github-mcp rollover / deployment ${env.GITHUB_REPOSITORY_ID || env.GITHUB_REPOSITORY}`;
  const minutes=Number(env.STORAGE_VIEW_MIN);
  const ttl=(Number.isInteger(minutes)&&minutes>=1&&minutes<=360?minutes:10)*60000;
  let view=base,expires=0,flight,epoch=0;
  const privacy=new Map();
  const current=()=>view;
  function invalidate() {
    epoch++;expires=0;flight=null;privacy.clear();
  }
  async function privateRepo(client,spec) {
    let cache=privacy.get(client);
    if(!cache)privacy.set(client,cache=new Map());
    const key=spec.toLowerCase(),entry=cache.get(key);
    if(entry && entry.until>now())return entry.promise;
    const promise=Promise.resolve().then(async()=>{
      const {data}=await client('GET','/repos/'+spec);
      check(data?.private===true && data.visibility==='private' && eq(data.full_name,spec),'Storage requires a private repository');
      return data;
    });
    cache.set(key,{promise,until:now()+ttl});
    try {return await promise;}
    catch(e){if(cache.get(key)?.promise===promise)cache.delete(key);throw e;}
  }
  const load=async version=>{
    const next=await control({op:'read'});
    check(Array.isArray(next.moves) && Number.isSafeInteger(next.revision),'storage coordinator unavailable');
    const history={},rawHistory={};
    for(const role of keys) {
      if(!next.moves.some(m=>m.after[role] && eq(base[role].repo,m.source)))continue;
      const raw=await read(historyKey(role));
      rawHistory[role]=raw;
      history[role]=parseHistory(role,raw).old;
    }
    if(version===epoch && next.revision>=(state.revision||0)) {
      const resolved=resolveRoles(base,next,history);
      for(const [role,raw] of Object.entries(rawHistory)) {
        if(!next.before?.[role]) resolved[role]={...resolved[role],...parseHistory(role,raw,resolved[role].repo)};
      }
      for(const [role,names] of Object.entries(next.orphans||{})) {
        if(!resolved[role])continue;
        const d={...resolved[role]};
        const rolledBack=names.some(n=>eq(n,d.repo));
        if(rolledBack) {
          const value=await read(roles[role]);
          const actual=registry({...env,[roles[role]]:value||'',LOG_KEEP_REPO:drill?'':await read('LOG_KEEP_REPO'),
            [historyKey(role)]:await read(historyKey(role))},roles)[role];
          if(actual.repo)Object.assign(d,actual);
        }
        resolved[role]={...d,old:unique([...d.old,...names]).filter(n=>!eq(n,d.repo))};
      }
      if(version!==epoch)return current();
      if(next.revision!==state.revision)privacy.clear();
      state=next;view=resolved;expires=now()+ttl;
    }
    return current();
  };
  const refresh=()=>{
    if(!flight) {
      const version=epoch;
      flight=load(version).finally(()=>{if(version===epoch)flight=null;});
    }
    return flight;
  };
  async function resolve(role) {
    if(now()>=expires) {
      const version=epoch;
      try {await refresh();}
      catch {if(version===epoch)expires=now()+Math.min(ttl,60000);}
    }
    return current()[role];
  }
  const read=async name=>{
    const r=await admin('GET',root+'/'+name,undefined,{allow:[404]});
    return r.status===404 ? null : r.data.value;
  };
  async function rotate(source) {
    if(mode!=='auto' || !validRepo(source)) return false;
    let lease,plan,committing=false,writerRetry,created=false,dropped='';
    const step=async(op,extra={})=>{
      const r=await control({op,lease,...extra});
      check(!r.stale,'storage leader expired');
      return r;
    };
    const set=async(name,value,prior)=>{
      await step('renew');
      const opts={signal:AbortSignal.timeout(20000)};
      if(value===null) await admin('DELETE',root+'/'+name,undefined,opts);
      else await admin(prior===null?'POST':'PATCH',prior===null?root:root+'/'+name,{name,value},opts);
      check(await read(name)===value,'variable read-back failed');
    };
    try {
      invalidate();
      const snapshot=await refresh();
      const group=keys.filter(k=>eq(snapshot[k].repo,source));
      if(!group.length && !state.pending) return false;
      const claim=await step('claim',{revision:state.revision,...(!drill && {source})});
      if(claim.busy)return false;
      lease=claim.lease;
      check(lease,'storage lock missing');
      plan=claim.plan;
      if(!plan) {
        await admin('GET',root+'?per_page=1');
        const [owner,name]=source.split('/');
        const [,stem,suffix]=/^(.*?)(?:-(\d+))?$/.exec(name);
        const vars={},before={},after={};
        for(const role of group) {
          const key=roles[role],old=historyKey(role);
          vars[key]=await read(key); vars[old]=await read(old);
          before[role]=snapshot[role];
          check(!vars[key] || eq(vars[key],source) || (role==='fetch_url' && eq(vars[key],name)),'manual switch detected');
          check(role!=='audit' || (vars[key] && env.STORAGE_AUDIT_SECRET!=='yes'),'audit secret overrides variable');
          if(!vars[key])check(role==='fetch_url' ? name==='github-mcp-artifacts-1' :
            ['housekeeping','pc_inbox'].includes(role) && group.includes('logs'),'missing role variable');
        }
        // Rollback adds read-only search locations to the view. They are not
        // configured history: allow a retry by the same roles, but never adopt
        // a current, configured, previously published or unrelated destination.
        const retryable=new Set(),used=[];
        for(const [role,d] of Object.entries(snapshot)) {
          used.push(d.repo);
          const configured=parseHistory(role,vars[historyKey(role)]).old;
          if(role==='audit')used.push(...configured);
          for(const name of d.old) {
            if(group.includes(role) && state.orphans?.[role]?.some(r=>eq(r,name)) &&
              ![...configured,...base[role].old].some(r=>eq(r,name)) &&
              !state.moves.some(m=>eq(m.source,name)||eq(m.next,name)))retryable.add(name.toLowerCase());
            else used.push(name);
          }
        }
        const info=(await admin('GET','/repos/'+source)).data;
        check(eq(info.full_name,source) && info.private===true,'source not private');
        const sourceBranch=auditBranch||info.default_branch;
        check(!group.includes('audit')||historyBranch(sourceBranch),'cannot record audit source branch');
        let next,lastSkipped;
        const retry=drill?null:claim.writerRetry;
        const patOnly=!drill && !(env.GH_APP_ID && env.GH_APP_PRIVATE_KEY &&
          parseRunnerSetting('TOKEN_RESERVE_SWITCH_AT',env.TOKEN_RESERVE_SWITCH_AT).value>=0 &&
          group.some(role=>role==='logs' || (role==='audit' && !env.AUDIT_LOG_TOKEN)));
        const provisionAudit=!!auditBranch && group.includes('audit');
        const candidates=Array.from({length:drill?1:20},(_,i)=>owner+'/'+stem+'-'+(Number(suffix||0)+i+1));
        // Inspect the remembered target first. Never reconsider that path as an
        // ordinary candidate after dropping it, even when the name is free.
        const validRetry=retry && candidates.some(full=>eq(full,retry.repo));
        const drop=async reason=>{
          await step('dropWriterRetry',{source,repo:retry.repo,id:retry.id});
          dropped=`previous successor ${retry.repo} dropped: ${reason}`;
          log(dropped);
        };
        if(retry && !validRetry)await drop('outside candidate range');
        const order=validRetry?[retry.repo,...candidates.filter(full=>!eq(full,retry.repo))]:candidates;
        for(const full of order) {
          const candidate=full.split('/')[1],remembered=retry && eq(full,retry.repo);
          check(validRepo(full),'invalid successor name');
          if(used.some(r=>eq(r,full)) || eq(full,env.GITHUB_REPOSITORY)) {
            if(remembered)await drop('reserved repository');
            continue;
          }
          let r=await admin('GET','/repos/'+full,undefined,{allow:[404]});
          if(remembered && r.status>=400 && r.status!==404)throw new WriterFailure('user PAT',failureReason(r));
          const creating=r.status===404;
          if(creating) {
            if(remembered){await drop('missing');continue;}
            if(created || retryable.has(full.toLowerCase()))continue;
            const org=info.owner?.type==='Organization';
            check(org || eq((await admin('GET','/user')).data.login,owner),'wrong creation account');
            await step('renew');
            created=true;
            r=await admin('POST',org?`/orgs/${owner}/repos`:'/user/repos',
              {name:candidate,private:true,auto_init:true,...((patOnly || provisionAudit) && {description:deploymentTag})},{signal:AbortSignal.timeout(20000)});
          }
          const d=remembered?r.data:(await admin('GET','/repos/'+full)).data;
          // A renamed repository may now occupy a later candidate number.
          if(dropped && d.id===retry.id)continue;
          if(creating && r.data?.id)check(d.id===r.data.id,'created successor identity changed');
          const reason=adoptionFailure(full,d,remembered?retry:null,deploymentTag);
          if(reason) {
            if(remembered)await drop(reason);
            continue;
          }
          const listing=await admin('GET',`/repos/${full}/contents`,undefined,{allow:[404]});
          if(!Array.isArray(listing.data)||listing.data.length!==1||
            listing.data.some(x=>x.type!=='file'||!/^readme(\.md)?$/i.test(x.name))) {
            if(remembered) {
              // A denied or incomplete listing is not proof of changed contents.
              if(!Array.isArray(listing.data))throw new WriterFailure('user PAT',failureReason(listing));
              await drop('expected only a README');
            }
            continue;
          }
          // The deployment PAT screens each candidate before the role checks.
          const checks=group.map(role=>[role,writersFor(role)]);
          const hasApp=checks.some(([,writers])=>writers.some(w=>w.pin));
          if((patOnly || provisionAudit) && (creating || remembered))writerRetry={repo:full,id:d.id};
          try {
            await writerAccess(full,[{kind:'user PAT',client:admin,metadata:{data:d}}],{pause:probePause,log});
            for(const [role,writers] of checks)await verifyWriter(role,full,creating || remembered,writers);
          } catch(e) {
            if(hasApp || creating || remembered || !(e instanceof WriterFailure && e.skipCandidate))throw e;
            if(e.reason.startsWith('missing branch ')) {
              const message=`${full} skipped: ${e.reason}`;
              log(message);
              e.message+='; '+message;
            }
            lastSkipped=e;
            continue;
          }
          next=full;break;
        }
        if(!next && lastSkipped)throw lastSkipped;
        check(next,'no private writable successor');
        const changes={};
        for(const role of group) {
          const old=historyKey(role);
          const prior=role==='audit'?source+'@'+sourceBranch:source;
          const history=parseHistory(role,[prior,vars[old],formatHistory(snapshot[role])].join(','),next);
          check(role!=='audit'||history.old.length<=5,'audit history full');
          after[role]={repo:next,...history};
          changes[old]=formatHistory(history);
        }
        for(const role of group) {
          const key=roles[role];
          changes[key]=role==='fetch_url' && !vars[key]?.includes('/') ? next.split('/')[1]:next;
        }
        plan={source,next,vars,changes,before,after};
        await step('plan',{plan});
      }
      check(validRepo(plan.next) && plan.next.split('/')[0]===plan.source.split('/')[0] &&
        Object.keys(plan.changes).every(k=>keys.some(r=>k===roles[r]||k===historyKey(r))),'invalid plan');
      for(const role of Object.keys(plan.after)) {
        const d=await verifyWriter(role,plan.next,false);
        check(d,'role cannot write successor');
      }
      for(const [key,value] of Object.entries(plan.changes)) {
        const found=await read(key);
        if(found===value)continue;
        check(found===plan.vars[key],'variable conflict');
        await set(key,value,found);
      }
      for(const [key,value] of Object.entries(plan.changes))check(await read(key)===value,'variable changed');
      committing=true;
      try { state=await step('commit'); }
      catch {
        // A lost response is not a failed transaction. Never roll back a
        // published switch, and still request handover after reconciliation.
        await refresh();
        check(!state.pending && state.last?.ok && eq(state.last.next,plan.next),'unconfirmed switch');
      }
      invalidate();
      view={...snapshot,...plan.after};
      expires=now()+ttl;
      handover=true;alert=null;
    } catch(e) {
      alert=e instanceof WriterFailure?e.message:'Storage rollover failed; check private repository access and Actions variables';
      const failedWriter=e instanceof WriterFailure && writerRetry;
      if(failedWriter)alert+='; '+writerHint(e,writerRetry.repo);
      if(dropped)alert=dropped+'; '+alert;
      if(lease && !committing) {
        let rolledBack=true;
        for(const [key,value] of Object.entries(plan?.changes||{}).reverse()) {
          try {
            const found=await read(key);
            if(found===value && found!==plan.vars[key])await set(key,plan.vars[key],found);
            else if(found!==plan.vars[key])rolledBack=false;
          } catch {rolledBack=false;}
        }
        await step('fail',{source,rolledBack,...(!drill && {failedRoles:keys.filter(k=>eq(view?.[k]?.repo,source))}),...(failedWriter && {writerRetry})}).catch(()=>{});
      }
      invalidate();
      notify('failed');return false;
    }
    if(writeMarker) {
      try {await notify('rotated');} catch {} // one event, never replayed by marker retries
    }
    await signalHandover();
    return true;
  }
  async function broadcast() {
    invalidate();
    const updated=await refresh();
    await Promise.all(['logs','audit'].map(async role=>{
      if(updated[role].repo)await privateRepo(credential(role),updated[role].repo);
    }));
  }
  async function rotateNow(role,expected) {
    if(!keys.includes(role)||!validRepo(expected))return false;
    invalidate();
    const updated=await refresh();
    if(state.pending || !eq(updated[role].repo,expected))return false;
    return rotate(expected);
  }
  return {current,refresh,rotate,resolve,privateRepo,broadcast,rotateNow,
    async failed(repo,e){invalidate();if(sizeFailure(e))return rotate(repo);await refresh().catch(()=>{});return false;},
    stats:()=>({last:state.last,lastByRole:state.lastByRole,pending:state.pending,error:alert,handover,
      ...(markerPending?{handoverPending:true,status:'committed, handover pending'}:{})})};
}
