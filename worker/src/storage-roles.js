// Shared by the Worker coordinator and the hosted runner. Never store credentials.
export const roles = {
  audit:'AUDIT_LOG_REPO', logs:'LOG_KEEP_REPO', housekeeping:'HOUSEKEEPING_BACKUP_REPO',
  fetch_url:'FETCH_URL_REPO', pc_inbox:'PC_INBOX_REPO'
};
// Deliberately absent from roles: the hosted watcher, admin, archive and other
// writers must not discover drill destinations, even when Actions vars exist.
export const drillRole = Object.freeze({drill:'STORAGE_DRILL_REPO'});
export const historyKey = role => role==='audit' ? 'AUDIT_LOG_REPOS_OLD' : roles[role]+'_OLD';
export const validRepo = s => typeof s==='string' && /^[\w-]{1,39}\/[\w.-]{1,100}$/.test(s) && !/\/\.{1,2}$/.test(s);
export const eq = (a,b) => !!a && !!b && a.toLowerCase()===b.toLowerCase();
export function unique(names) {
  const seen=new Set();
  return names.filter(n=>validRepo(n) && !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()));
}
// Only audit history accepts owner/repo@branch. Branch names are case-sensitive
// and may themselves contain @; commas and whitespace separate entries.
export const historyBranch = b => typeof b==='string' && !!b && !/[\s,\x00-\x1f\x7f~^:?*\[\\]/.test(b) &&
  !b.includes('..') && !b.includes('@{') && !b.endsWith('.') && !b.startsWith('-') &&
  b.split('/').every(part=>part && !part.startsWith('.') && !part.endsWith('.lock'));
export function parseHistory(role,raw,current) {
  const audit=role==='audit',old=[],oldBranches={},seen=new Set();
  for(const entry of String(raw||'').split(/[\s,]+/)) {
    const at=audit?entry.indexOf('@'):-1;
    const repo=at<0?entry:entry.slice(0,at),key=repo.toLowerCase();
    if(!validRepo(repo)||eq(repo,current))continue;
    if(at>=0) {
      const branch=entry.slice(at+1);
      if(!historyBranch(branch))continue;
      oldBranches[key]??=branch;
    }
    if(!seen.has(key)){seen.add(key);old.push(repo);}
  }
  return audit?{old,oldBranches}:{old};
}
export function formatHistory({old,oldBranches={}}) {
  return old.map(repo=>{
    const branch=oldBranches[repo.toLowerCase()];
    return branch?repo+'@'+branch:repo;
  }).join(',');
}
export function registry(env, selected=roles) {
  const owner=String(env.ALLOWED_OWNERS||'').split(/[\s,]+/)[0];
  const result={};
  for (const [role,key] of Object.entries(selected)) {
    let repo=String(env[key]||'').trim();
    const inherits=!repo && ['housekeeping','pc_inbox'].includes(role);
    if (inherits) repo=result.logs.repo;
    if (role==='fetch_url' && owner && !repo.includes('/')) repo=owner+'/'+(repo||'github-mcp-artifacts-1');
    const history=parseHistory(role,env[role==='drill' ? 'STORAGE_DRILL_REPO_OLD' : historyKey(role)],repo);
    if (inherits) history.old=unique([...history.old,...result.logs.old]).filter(x=>!eq(x,repo));
    result[role]={repo:validRepo(repo)?repo:null,...history};
  }
  return result;
}

const map=x=>!!x && typeof x==='object' && !Array.isArray(x);
export function validPlan(p,drill=!!p?.after?.drill) {
  if(!map(p)||!validRepo(p.source)||!validRepo(p.next)||eq(p.source,p.next)||
    p.source.split('/')[0]!==p.next.split('/')[0]||![p.before,p.after,p.vars,p.changes].every(map))return false;
  const names=Object.keys(p.after), table=drill?drillRole:roles;
  if(!names.length||Object.keys(p.before).length!==names.length||
    [p.vars,p.changes].some(x=>Object.keys(x).length!==2*names.length))return false;
  const snapshot=(x,repo)=>map(x)&&validRepo(x.repo)&&eq(x.repo,repo)&&Array.isArray(x.old)&&x.old.every(validRepo);
  return names.every(role=>{
    if(!Object.hasOwn(table,role)||!snapshot(p.before[role],p.source)||!snapshot(p.after[role],p.next))return false;
    for(const {old,oldBranches} of [p.before[role],p.after[role]]) {
      if(oldBranches!==undefined && (role!=='audit'||!map(oldBranches)||!Object.entries(oldBranches).every(
        ([key,branch])=>old.some(repo=>repo.toLowerCase()===key)&&historyBranch(branch))))return false;
    }
    const k=table[role],h=drill?'STORAGE_DRILL_REPO_OLD':historyKey(role);
    const pointer=(v,repo)=>typeof v==='string'&&(eq(v,repo)||(role==='fetch_url'&&eq(v,repo.split('/')[1])));
    return (p.vars[k]===null||pointer(p.vars[k],p.source)) && (p.vars[h]===null||typeof p.vars[h]==='string') &&
      pointer(p.changes[k],p.next)&&p.changes[h]===formatHistory(p.after[role])&&p.after[role].old.some(r=>eq(r,p.source));
  });
}
function remember(s,b) {
  const r=b.writerRetry;
  if(validRepo(b.source)&&validRepo(r?.repo)&&Number.isSafeInteger(r.id)&&r.id>0){
    s.writerRetries??={};s.writerRetries[b.source.toLowerCase()]={repo:r.repo,id:r.id};
  }
}

// Separate WakeLock object name. A single transaction fences expired leaders;
// reads see the previous registry, never a partially applied variables plan.
export async function coordinate(storage,b,now=Date.now()) {
  return storage.transaction(async tx=>{
    const s=await tx.get('rollover') || {moves:[],revision:0};
    const view=()=>({moves:s.moves,revision:s.revision,pending:s.plan?.source,last:s.last,
      ...(s.orphans?{orphans:s.orphans}:{}),...(s.lastByRole?{lastByRole:s.lastByRole}:{}),
      before:s.plan?.before,after:s.plan?.after});
    if(!map(b)||typeof b.op!=='string')return {error:'Expected a storage operation'};
    if(b.op==='inspect')return s.plan?{source:s.plan.source,next:s.plan.next,roles:Object.keys(s.plan.after||s.plan.before||{}),
      since:s.since,revision:s.revision,active:s.until>now,error:s.problem||s.runnerProblem,canClear:!!s.problem}:null;
    if(b.op==='plan'&&!validPlan(b.plan))return {error:'Invalid storage plan',stale:true};
    if(b.op==='lateFailure') {
      if(!validRepo(b.source))return {stale:true};
      // The revision read at report time alone cannot detect an intervening
      // commit that finished before the report even arrived.
      const origin=s.claims?.find(c=>c.lease===b.lease);
      s.lastLateFailure={source:b.source,at:now,ok:false,late:true};
      if(!s.last || (origin && origin.revision===s.revision && origin.status===(s.statusGeneration||0) &&
          origin.order>(s.lastOrder||0) && origin.at>=s.last.at)) {
        s.last=s.lastLateFailure;s.lastOrder=origin?.order||0;
      }
      if(b.current && b.revision===s.revision && !s.manual && !s.plan && !s.writerRetries?.[b.source.toLowerCase()])remember(s,b);
      await tx.put('rollover',s);return {...view(),late:true};
    }
    if (b.op==='read') return view();
    if (b.op==='manual') {
      if(s.until>now || (s.plan&&!s.problem))return {busy:true};
      s.manual=true;
      s.lease=crypto.randomUUID();
    } else if(b.op==='recover'||b.op==='clear') {
      if(!s.plan||s.until>now||b.revision!==s.revision||(b.op==='clear'&&!s.problem))return {busy:true};
      s.lease=crypto.randomUUID();delete s.manual;
      if(b.op==='clear') {
        s.orphans??={};
        for(const role of Object.keys(roles))if(s.plan.before?.[role]||s.plan.after?.[role])
          s.orphans[role]=unique([s.plan.source,s.plan.next,...(s.orphans[role]||[])]);
        delete s.lease;delete s.plan;s.revision++;
      }
    } else if (b.op==='claim') {
      if (s.until>now || b.revision!==s.revision || (s.plan&&b.workerManaged)) return {busy:true};
      delete s.manual;
      s.claimOrder=(s.claimOrder||0)+1;
      s.lease=crypto.randomUUID();
    } else if (!b.lease || b.lease!==s.lease || s.until<=now) return {stale:true};
    else if (b.op==='dropWriterRetry') {
      const key=validRepo(b.source) && b.source.toLowerCase();
      const retry=key && s.writerRetries?.[key];
      if(s.plan || !retry || retry.repo!==b.repo || retry.id!==b.id)return {stale:true};
      delete s.writerRetries[key];
    }
    else if (b.op==='plan') {
      if (s.plan || !validRepo(b.plan?.source) || !validRepo(b.plan?.next)) return {stale:true};
      s.plan=b.plan;s.since=now;delete s.problem;delete s.runnerProblem;delete s.edited;
    } else if (b.op==='commit' && s.plan) {
      const {source,next,after}=s.plan;
      if(s.writerRetries)delete s.writerRetries[source.toLowerCase()];
      s.moves.push({source,next,after});
      s.moves=s.moves.slice(-32);
      s.last={source,next,at:now,ok:true};
      s.lastByRole??={};
      for(const role of Object.keys(after))s.lastByRole[role]=s.last;
      s.revision++;
      delete s.plan;
      delete s.lease;
    } else if(b.op==='blocked'&&s.plan) {
      s.problem=b.invalid?'Invalid stored plan':s.edited?'Manual change since failed recovery':({read:'Could not read Actions variables',write:'Could not restore Actions variables',verify:'Restored variables did not match'})[b.phase]||'Recovery not confirmed';
      delete s.lease;
    } else if (b.op==='unlock' && (!s.plan||s.manual)) {
      if(s.manual){
        if(s.plan&&b.saved&&Object.hasOwn(s.plan.changes||{},b.saved))s.edited=true;
        delete s.manual;s.revision++;
      }
      delete s.lease;
    } else if (b.op==='fail') {
      s.last={source:s.plan?.source||b.source,at:now,ok:false};
      // A failed writer check can precede plan storage.
      remember(s,{...b,source:s.last.source});
      if(s.plan&&!b.rolledBack)s.runnerProblem='Runner could not verify rollback';
      if (b.rolledBack && s.plan) {
        // A runner starting during compensation may have used the successor.
        // Keep it for reads only, never as evidence authorizing a redirect.
        s.orphans??={};
        for(const role of Object.keys(s.plan.after))
          s.orphans[role]=unique([s.plan.next,...(s.orphans[role]||[])]);
        s.revision++;
        delete s.plan;
      }
      delete s.lease;
    } else if (b.op!=='renew') return {stale:true};
    if(b.op==='claim')s.claims=[...(s.claims||[]),{lease:s.lease,revision:s.revision,at:now,
      order:s.claimOrder,status:s.statusGeneration||0}].slice(-8);
    if(b.op==='commit'||b.op==='fail')s.statusGeneration=(s.statusGeneration||0)+1;
    let notice;
    if(b.op==='plan')delete s.recoveryNotice;
    if(b.op==='blocked'||b.op==='clear'||b.recovery&&['commit','fail'].includes(b.op)) {
      const reason=b.op==='blocked'?s.problem:'';
      const prior=s.recoveryNotice;
      const notify=prior?.outcome!==b.op||prior.reason!==reason||
        (b.op==='blocked'&&now-prior.at>=3600000);
      if(notify)s.recoveryNotice={outcome:b.op,reason,at:now};
      notice={notify,reason};
    }
    s.until=s.lease ? now+120000 : 0;
    await tx.put('rollover',s);
    const retry=b.op==='claim' && validRepo(b.source) && s.writerRetries?.[b.source.toLowerCase()];
    return {...view(),...notice,lease:s.lease,plan:s.plan,...(s.edited&&s.plan?{edited:true}:{}),...(retry?{writerRetry:retry}:{})};
  });
}
