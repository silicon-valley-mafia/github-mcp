import {roles,registry,historyKey,eq,unique,validRepo} from '../worker/src/storage-roles.js';

const check=(ok,message)=>{if(!ok) throw Error(message);};
const keys=Object.keys(roles);
export const sizeFailure=e=>[403,413,422,507].includes(e?.status) &&
  !/rate limit|file size|single file/i.test(e.message) &&
  /repository (?:is )?too large|repository size|exceed(?:ed|s)?.{0,30}(?:storage quota|repository limit)|storage quota exceeded/i.test(e.message);
export function resolveRoles(base,state) {
  const view={...base};
  for(const {source,after} of state.moves||[]) {
    for(const [role,dest] of Object.entries(after)) if(eq(view[role].repo,source)) view[role]=dest;
  }
  for(const [role,dest] of Object.entries(state.before||{})) {
    if(eq(view[role].repo,state.after[role].repo) || eq(view[role].repo,dest.repo)) view[role]=dest;
  }
  return view;
}
export function workerControl(env,fetchImpl=fetch) {
  return async body=>{
    const r=await fetchImpl(env.WORKER_URL.replace(/\/+$/,'')+'/runner/storage',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{'content-type':'application/json','x-runner-key':env.RUNNER_KEY},body:JSON.stringify(body)
    });
    check(r.ok,'storage coordinator unavailable');
    return r.json();
  };
}
export function makeRollover({env,control,admin,credential,notify=()=>{}}) {
  const base=registry(env), root=`/repos/${env.GITHUB_REPOSITORY}/actions/variables`;
  const mode=String(env.STORAGE_ROLLOVER||'auto').toLowerCase();
  let state={moves:[]}, alert=null, handover=false;
  const current=()=>resolveRoles(base,state);
  const refresh=async()=>{
    const next=await control({op:'read'});
    check(Array.isArray(next.moves) && Number.isSafeInteger(next.revision),'storage coordinator unavailable');
    if(next.revision>= (state.revision||0)) state=next;
    return current();
  };
  const read=async name=>{
    const r=await admin('GET',root+'/'+name,undefined,{allow:[404]});
    return r.status===404 ? null : r.data.value;
  };
  async function rotate(source) {
    if(mode!=='auto' || !validRepo(source)) return false;
    let lease,plan,committing=false;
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
      const view=await refresh();
      const group=keys.filter(k=>eq(view[k].repo,source));
      if(!group.length && !state.pending) return false;
      const claim=await step('claim',{revision:state.revision});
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
          before[role]=view[role];
          check(!vars[key] || eq(vars[key],source) || (role==='fetch_url' && eq(vars[key],name)),'manual switch detected');
          check(role!=='audit' || (vars[key] && env.STORAGE_AUDIT_SECRET!=='yes'),'audit secret overrides variable');
          if(!vars[key])check(role==='fetch_url' ? name==='github-mcp-artifacts-1' :
            ['housekeeping','pc_inbox'].includes(role) && group.includes('logs'),'missing role variable');
        }
        const used=Object.values(view).flatMap(r=>[r.repo,...r.old]);
        const info=(await admin('GET','/repos/'+source)).data;
        check(eq(info.full_name,source) && info.private===true,'source not private');
        let next;
        for(let i=1;i<=20;i++) {
          const candidate=stem+'-'+(Number(suffix||0)+i),full=owner+'/'+candidate;
          check(validRepo(full),'invalid successor name');
          if(used.some(r=>eq(r,full)) || eq(full,env.GITHUB_REPOSITORY))continue;
          let r=await admin('GET','/repos/'+full,undefined,{allow:[404]});
          if(r.status===404) {
            const org=info.owner?.type==='Organization';
            check(org || eq((await admin('GET','/user')).data.login,owner),'wrong creation account');
            await step('renew');
            r=await admin('POST',org?`/orgs/${owner}/repos`:'/user/repos',
              {name:candidate,private:true,auto_init:true},{signal:AbortSignal.timeout(20000)});
          }
          const d=(await admin('GET','/repos/'+full)).data;
          if(!eq(d.full_name,full)||!d.private||d.visibility!=='private'||d.archived||d.disabled||
            !Number.isFinite(d.size)||d.size>64||d.permissions?.push!==true)continue;
          const listing=await admin('GET',`/repos/${full}/contents`,undefined,{allow:[404]});
          if(!Array.isArray(listing.data)||listing.data.some(x=>x.type!=='file'||!/^readme(\.md)?$/i.test(x.name)))continue;
          let writable=true;
          for(const role of group) {
            const test=await credential(role)('GET','/repos/'+full,undefined,{allow:[404]});
            if(test.status===404 || test.data?.permissions?.push!==true) {writable=false;break;}
          }
          if(!writable) {
            check(r.status!==201,'grant writer access to created repository');
            continue;
          }
          next=full;break;
        }
        check(next,'no private writable successor');
        const changes={};
        for(const role of group) {
          const old=historyKey(role);
          const history=unique([source,...String(vars[old]||'').split(/[\s,]+/),...view[role].old]).filter(r=>!eq(r,next));
          check(role!=='audit'||history.length<=5,'audit history full');
          after[role]={repo:next,old:history};
          changes[old]=history.join(',');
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
        const d=(await credential(role)('GET','/repos/'+plan.next)).data;
        check(eq(d.full_name,plan.next)&&d.private===true&&d.visibility==='private'&&d.permissions?.push===true&&!d.archived&&!d.disabled,'role cannot write successor');
        if(role==='audit' && env.AUDIT_LOG_BRANCH && env.AUDIT_LOG_BRANCH!==d.default_branch)
          await credential(role)('GET',`/repos/${plan.next}/branches/${encodeURIComponent(env.AUDIT_LOG_BRANCH)}`);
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
      handover=true;alert=null;
      notify('rotated');return true;
    } catch {
      alert='Storage rollover failed; check private repository access and Actions variables';
      if(lease && !committing) {
        let rolledBack=true;
        for(const [key,value] of Object.entries(plan?.changes||{}).reverse()) {
          try {
            const found=await read(key);
            if(found===value && found!==plan.vars[key])await set(key,plan.vars[key],found);
            else if(found!==plan.vars[key])rolledBack=false;
          } catch {rolledBack=false;}
        }
        await step('fail',{source,rolledBack}).catch(()=>{});
      }
      notify('failed');return false;
    }
  }
  return {current,refresh,rotate,async resolve(role){return (await refresh())[role];},
    async failed(repo,e){if(sizeFailure(e))return rotate(repo);await refresh().catch(()=>{});return false;},
    stats:()=>({last:state.last,pending:state.pending,error:alert,handover})};
}
