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
export function registry(env, selected=roles) {
  const owner=String(env.ALLOWED_OWNERS||'').split(/[\s,]+/)[0];
  const result={};
  for (const [role,key] of Object.entries(selected)) {
    let repo=String(env[key]||'').trim();
    const inherits=!repo && ['housekeeping','pc_inbox'].includes(role);
    if (inherits) repo=result.logs.repo;
    if (role==='fetch_url' && owner && !repo.includes('/')) repo=owner+'/'+(repo||'github-mcp-artifacts-1');
    const old=String(env[role==='drill' ? 'STORAGE_DRILL_REPO_OLD' : historyKey(role)]||'').split(/[\s,]+/);
    if (inherits) old.push(...result.logs.old);
    result[role]={repo:validRepo(repo)?repo:null,old:unique(old).filter(x=>!eq(x,repo))};
  }
  return result;
}

// Separate WakeLock object name. A single transaction fences expired leaders;
// reads see the previous registry, never a partially applied variables plan.
export async function coordinate(storage,b,now=Date.now()) {
  return storage.transaction(async tx=>{
    const s=await tx.get('rollover') || {moves:[],revision:0};
    const view=()=>({moves:s.moves,revision:s.revision,pending:s.plan?.source,last:s.last,
      ...(s.orphans?{orphans:s.orphans}:{}),...(s.lastByRole?{lastByRole:s.lastByRole}:{}),
      before:s.plan?.before,after:s.plan?.after});
    if (b.op==='read') return view();
    if (b.op==='manual') {
      if(s.plan || s.until>now)return {busy:true};
      s.lease=crypto.randomUUID();
    } else if (b.op==='claim') {
      if (s.until>now || b.revision!==s.revision) return {busy:true};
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
      s.plan=b.plan;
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
    } else if (b.op==='unlock' && !s.plan) {
      delete s.lease;
    } else if (b.op==='fail') {
      s.last={source:s.plan?.source||b.source,at:now,ok:false};
      // A failed writer check can precede plan storage. Keep only the identity,
      // never credentials, and never expose the candidate as a published move.
      if(validRepo(s.last.source) && validRepo(b.writerRetry?.repo) &&
        Number.isSafeInteger(b.writerRetry.id) && b.writerRetry.id>0) {
        s.writerRetries??={};
        s.writerRetries[s.last.source.toLowerCase()]={repo:b.writerRetry.repo,id:b.writerRetry.id};
      }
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
    s.until=s.lease ? now+120000 : 0;
    await tx.put('rollover',s);
    const retry=b.op==='claim' && validRepo(b.source) && s.writerRetries?.[b.source.toLowerCase()];
    return {...view(),lease:s.lease,plan:s.plan,...(retry?{writerRetry:retry}:{})};
  });
}
