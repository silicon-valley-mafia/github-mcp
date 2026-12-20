import {roles,registry,validPlan,eq,validRepo} from './storage-roles.js';

export function storageCommand(env) {
  const lock=env.WAKE_LOCK?.get(env.WAKE_LOCK.idFromName('storage-rollover'));
  return async body=>{
    const reply=await lock.fetch('https://lock/storage',{method:'POST',body:JSON.stringify(body)});
    if(reply.ok===false)throw Error('Storage coordinator unavailable');
    return reply.json();
  };
}
export function withOwner(env,values) {
  return {...values,ALLOWED_OWNERS:values.ALLOWED_OWNERS||env.GH_REPO?.split('/')[0]};
}
export async function lateFailure(command,env,b,read) {
  const {revision}=await command({op:'read'});
  let current=false;
  if(b.writerRetry&&validRepo(b.source))try {
    const {values,error}=await read(env,[...Object.values(roles),'ALLOWED_OWNERS']);
    const live=registry(withOwner(env,values));
    const names=b.failedRoles??Object.keys(roles);
    current=!error&&Array.isArray(names)&&names.some(k=>Object.hasOwn(roles,k)&&eq(live[k].repo,b.source));
  } catch {} // Keep the alert even if the pointer cannot be proven.
  return command({op:'lateFailure',lease:b.lease,source:b.source,writerRetry:b.writerRetry,current,revision});
}
export async function reconcile({command,read,write,event,refresh},request={}) {
  const info=await command({op:'inspect'});
  if(!Array.isArray(info?.roles)||info.active||(request.action&&info.revision!==request.revision))return {error:'Plan changed or active. Refresh first.'};
  const clear=request.action==='clear';
  if(request.action&&request.confirm!==(clear?'CLEAR '+info.source:'resolve'))return {error:'Confirmation required.'};
  const claim=await command({op:clear?'clear':'recover',revision:info.revision});
  if(claim.busy)return {error:'Plan changed or active. Refresh first.'};
  let outcome='cleared; kept live pointers',error,notify=claim.notify!==false,phase='read';
  if(!clear){
    const {lease,plan,edited}=claim;
    const invalid=!validPlan(plan,false);
    const step=async op=>{
      const answer=await command({op,lease,source:info.source,rolledBack:op==='fail',invalid,recovery:true,phase});
      if(answer.stale||answer.error)throw Error('Lease lost');
      if(op!=='renew')notify=answer.notify!==false;
      return answer;
    };
    try {
      if(invalid)throw Error('Invalid plan');
      const keys=Object.keys(plan.changes);
      const load=async()=>{
        const r=await read(keys);
        if(r.error||!r.values)throw Error('Read failed');
        return r.values;
      };
      const live=await load();
      const matches=(values,target)=>keys.every(k=>(values[k]??null)===target[k]);
      if(matches(live,plan.changes)){
        await step('commit');outcome='committed';
      } else {
        const mixed=!matches(live,plan.vars);
        if(mixed){
          if(edited)throw Error('Manual override');
          phase='write';
          for(const k of keys.reverse())if((live[k]??null)!==plan.vars[k]){
            await step('renew');
            if((await write(k,plan.vars[k]??'')).startsWith('error'))throw Error('Restore failed');
          }
          phase='verify';
          if(!matches(await load(),plan.vars))throw Error('Verification failed');
        }
        await step('fail');outcome=mixed?'restored previous variables':'already rolled back';
      }
    } catch {
      notify=false;
      const blocked=await step('blocked').catch(()=>null);
      outcome=blocked?.reason||'recovery not confirmed';error='Check Actions variables and permissions. Refresh before retrying.';
    }
  }
  if(notify)await Promise.allSettled([event(`Storage ${info.source} to ${info.next}: ${outcome}`),refresh()]);
  return error?{error}:{ok:true,outcome};
}
