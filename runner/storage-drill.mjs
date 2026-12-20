// Isolated hosted job. No HTTP entry on the serving runner, no production role
// in this engine, no deployment-wide threshold change and no runner handover.
import {pathToFileURL} from 'node:url';
import {commitChanges,makeGh,readRaw} from './aggregator.mjs';
import {internalGh,runInternal} from './call-context.mjs';
import {makeTokenPool} from './token-pool.mjs';
import {logCommit,storedLog} from './log-keeper.mjs';
import {makeRollover,workerControl} from './storage-rollover.mjs';
import {makeStorageWatch,storageConfig} from './storage-watch.mjs';
import {roles,registry,historyKey,eq,validRepo,drillRole} from '../worker/src/storage-roles.js';

const pointer=drillRole.drill,history=pointer+'_OLD';
const messages={
  config:'Set STORAGE_DRILL_ENABLED=on and STORAGE_DRILL_REPO to the dedicated numbered drill repository.',
  lock:'Deploy the drill Worker route first; check RUNNER_KEY, WORKER_URL and the isolated WakeLock lease.',
  conflict:'Refusing a collision, unexpected repository identity, production pointer or stale drill plan.',
  create:'Private repository creation failed. Check MCP_GH_PAT Administration: write and owner or organization repository creation permission.',
  read:'Cannot read repository variables. Check MCP_GH_PAT Variables: read on the deployment repository.',
  variables:'Variable write or read-back failed. Check MCP_GH_PAT Variables: write on the deployment repository.',
  admin:'Check MCP_GH_PAT Metadata: read and Contents: read/write on private drill repositories.',
  writer:'Check logs writer Contents: read/write and App installation access on private drill repositories.',
  archive:'Archival failed. Check MCP_GH_PAT Administration: write on older private drill repositories.',
  resume:'The persisted plan was not resumed and verified. Check the isolated coordinator and retry after lease expiry.',
  marker:'Marker commit, read-back or historical dedup failed. Check Contents: read/write on current and previous drill repositories.'
};
const fail=code=>{throw Object.assign(Error(messages[code]),{drillCode:code});};
const check=(condition,code='conflict')=>{if(!condition)fail(code);};
const tag=env=>`github-mcp rollover drill / deployment ${env.GITHUB_REPOSITORY_ID}`;
const prefix=env=>env.GITHUB_REPOSITORY.split('/')[0]+'/github-mcp-drill-';
const marker=(env,side)=>`rollover-drill/${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}/${side}.txt`;
const payload=(env,side)=>Buffer.from(`${tag(env)}\n${marker(env,side)}\n`);
const number=(env,full)=>{
  check(validRepo(full) && full.startsWith(prefix(env)));
  const suffix=full.slice(prefix(env).length);
  check(/^[1-9]\d{0,8}$/.test(suffix) && !eq(full,env.GITHUB_REPOSITORY));
  return Number(suffix);
};
function owned(env,repo,d) {
  number(env,repo);
  check(d?.full_name===repo && d.private===true && d.visibility==='private' &&
    d.description===tag(env) && !d.fork && !d.disabled && d.default_branch && Number.isSafeInteger(d.id));
}

export async function drillPhase({env,phase,admin,writer,control,commit=logCommit(writer,commitChanges),
  stop,pass=()=>{},mask=()=>{},probePause}) {
  check(['plan','resume'].includes(phase) && env.STORAGE_DRILL_ENABLED==='on' &&
    validRepo(env.GITHUB_REPOSITORY) && [env.GITHUB_REPOSITORY_ID,env.GITHUB_RUN_ID,env.GITHUB_RUN_ATTEMPT]
      .every(v=>typeof v==='string' && /^[1-9]\d*$/.test(v)),'config');
  const root=`/repos/${env.GITHUB_REPOSITORY}/actions/variables`;
  let fault;
  const request=async(code,client,...args)=>{
    try {return await client(...args);} catch {fault??=code;fail(code);}
  };
  const coordinate=body=>request('lock',control,body);
  const read=async key=>{
    const r=await request('read',admin,'GET',root+'/'+key,undefined,{allow:[404]});
    return r.status===404?'':r.data.value;
  };
  // Neither repository names nor API error bodies are printed. Only trust
  // durable pointers on GitHub (workflow contexts can predate an earlier run).
  const source=await read(pointer);
  check(source,'config');
  const n=number(env,source),next=prefix(env)+(n+1);
  number(env,next);
  const old=await read(history);
  const prior=old?old.split(','):[];
  check(prior.every((r,i)=>number(env,r)===n-i-1) && prior.length===n-1);
  for(const name of [next,source,...prior])mask(name);
  const protectedRepos=async()=>{
    const vars={};
    for(let page=1;page<=3;page++) {
      const {data}=await request('read',admin,'GET',`${root}?per_page=100&page=${page}`);
      check(Array.isArray(data.variables),'read');
      for(const {name,value} of data.variables)if(Object.values(roles).includes(name) ||
        Object.keys(roles).some(role=>historyKey(role)===name) ||
        ['CONFIG_REPO','ALLOWED_OWNERS','PC_INBOX_ARCHIVE_TARGETS'].includes(name))vars[name]=value;
      if(data.variables.length<100)break;
      check(page<3,'read');
    }
    const protectedNames=[env.GITHUB_REPOSITORY,env.AUDIT_LOG_REPO,env.CONFIG_REPO,vars.CONFIG_REPO];
    vars.ALLOWED_OWNERS ||= env.GITHUB_REPOSITORY.split('/')[0];
    if(vars.PC_INBOX_ARCHIVE_TARGETS) {
      try {for(const entry of JSON.parse(vars.PC_INBOX_ARCHIVE_TARGETS))protectedNames.push(entry.repo);}
      catch {fail('conflict');}
    }
    for(const role of Object.keys(roles)) {
      protectedNames.push(vars[roles[role]],...String(vars[historyKey(role)]||'').split(/[,\s]+/));
    }
    for(const r of Object.values(registry(vars)))protectedNames.push(r.repo,...r.old);
    check(!protectedNames.some(r=>r && String(r).trim().toLowerCase().startsWith(prefix(env).toLowerCase())));
  };
  await protectedRepos();
  const state=await coordinate({op:'read'});
  check(state.drill===true && Number.isSafeInteger(state.revision),'lock');
  const config={GITHUB_REPOSITORY:env.GITHUB_REPOSITORY,[pointer]:source,[history]:old};
  const deployment=env.GITHUB_REPOSITORY,owner=deployment.split('/')[0];
  const get=async full=>request('admin',admin,'GET','/repos/'+full,undefined,{allow:[404]});
  const verify=async full=>{
    const d=(await get(full)).data;
    owned(env,full,d);
    check(!d.archived);return d;
  };
  const create=async(full,org)=>{
    const name=full.split('/')[1];
    const response=await request('create',admin,'POST',org?`/orgs/${owner}/repos`:'/user/repos',
      {name,private:true,auto_init:true,description:tag(env)},{signal:AbortSignal.timeout(20000)});
    check(response.status===201,'create');
    owned(env,full,response.data);
    return response;
  };
  let sourceInfo=await get(source);
  if(sourceInfo.status===404) {
    check(n===1 && phase==='plan' && !state.pending);
    const origin=(await get(deployment)).data;
    check(origin?.full_name===deployment,'admin');
    const org=origin.owner?.type==='Organization';
    if(!org)check(eq((await request('create',admin,'GET','/user')).data.login,owner),'create');
    await create(source,org);
  }
  const initial=await verify(source);
  const activeWriter=(...args)=>request('writer',writer,...args);
  let created=false,successorId,claimed=false,contended=false;
  const readmeOnly=items=>Array.isArray(items) && items.length===1 &&
    items[0]?.type==='file' && /^readme(\.md)?$/i.test(items[0].name);
  const inspect=async d=>{
    owned(env,next,d);
    check(!d.archived && Number.isFinite(d.size) && d.size<=64);
    check(readmeOnly((await request('admin',admin,'GET',`/repos/${next}/contents`)).data));
    return d.id;
  };
  // Fence every mutation including rollback. Never accept another role, a
  // different destination or an arbitrary value from a recovered plan.
  const expected={[pointer]:next,[history]:[source,...prior].join(',')};
  function verifyPlan(plan) {
    check(plan?.source===source && plan.next===next && Object.keys(plan.changes).length===2 &&
      Object.keys(expected).every(k=>plan.changes[k]===expected[k]) &&
      plan.vars[pointer]===source && (plan.vars[history]??'')===old &&
      Object.keys(plan.after).length===1 && plan.after.drill.repo===next &&
      plan.after.drill.old.join(',')===expected[history]);
  }
  const guarded=async(method,url,body,opts)=>{
    if(method==='GET') {
      const r=await request(url.startsWith(root)?'read':'admin',admin,method,url,body,opts);
      if(url===`/repos/${next}` && r.status!==404) {
        owned(env,next,r.data);
        check(r.data.id===successorId);
      }
      if(url===`/repos/${next}/contents`)check(readmeOnly(r.data),'conflict');
      return r;
    }
    if(method==='POST' && (url==='/user/repos'||url===`/orgs/${owner}/repos`)) {
      check(body.name===next.split('/')[1] && body.private && body.auto_init && successorId===undefined);
      const r=await create(next,initial.owner.type==='Organization');
      successorId=r.data.id;created=true;return r;
    }
    if(method==='POST' && url===`/repos/${next}/git/blobs` && body?.content==='')return request('admin',admin,method,url,body,opts);
    const key=body?.name||url.split('/').at(-1);
    check(Object.hasOwn(expected,key) && (method==='POST'?url===root:url===root+'/'+key));
    check(method==='DELETE'?key===history && !old:
      ['POST','PATCH'].includes(method) && [expected[key],key===pointer?source:old].includes(body.value));
    return request('variables',admin,method,url,body,opts);
  };
  const make=controller=>makeRollover({env:config,drill:true,admin:guarded,credential:()=>activeWriter,control:controller,probePause});
  const write=async(live,side,expectedRepo)=>{
    const role=await live.resolve('drill');
    check(role.repo===expectedRepo);
    const info=await request('writer',live.privateRepo,activeWriter,role.repo);
    owned(env,expectedRepo,info);
    const [owner,repo]=role.repo.split('/'),path=marker(env,side),bytes=payload(env,side);
    const result=await request('marker',commit,{owner,repo,branch:info.default_branch,
      message:'Storage rollover drill marker',files:[{path,bytes}]});
    check(result?.commit,'marker');
    const saved=await request('marker',readRaw,activeWriter,owner,repo,path,result.commit);
    check(saved.equals(bytes),'marker');
  };
  const live=make(async body=>{
    if(body.op==='plan') {
      verifyPlan(body.plan);
      check(phase==='plan' && claimed && successorId!==undefined,'create');
      body.plan.drillRepoId=successorId;
      body.plan.markerRun=env.GITHUB_RUN_ID;
      body.plan.markerAttempt=env.GITHUB_RUN_ATTEMPT;
      // Real second engine, same coordinator, while the first still owns its lease.
      const peer=make(async op=>{
        const answer=await coordinate(op);
        if(op.op==='claim') {check(answer.busy===true,'lock');contended=true;}
        return answer;
      });
      check(!await peer.rotate(source) && contended,'lock');
      pass('concurrent leader refused by Worker lock');
    }
    const answer=await coordinate(body);
    if(body.op==='claim' && answer.lease) {
      claimed=true;
      check(!answer.plan);
    }
    if(body.op==='plan') {
      check(!answer.stale && answer.pending===source && answer.after?.drill?.repo===next,'lock');
      pass(created?'private auto_init successor created and plan stored':'private README-only successor rechecked and plan stored');
      // Production CLI exits here without commit, compensation or unlocking.
      return stop();
    }
    return answer;
  });
  if(phase==='plan') {
    if(state.pending) {
      check(state.pending===source && state.after?.drill?.repo===next,'resume');
      pass('existing interrupted drill plan found; waiting for lease expiry');
      return stop();
    }
    const candidate=await get(next);
    if(candidate.status!==404)successorId=await inspect(candidate.data);
    await write(live,'before',source);
    pass('initial writer commit and read-back');
    // Override only this one-shot watch. Its view contains exactly one role.
    const cfg={...storageConfig(config,live.current()),full_mb:0,warn_mb:0};
    await makeStorageWatch({config:cfg,gh:activeWriter,rollover:live}).check();
    fail(fault||(!claimed?'lock':successorId===undefined?'create':'writer'));
  }
  check(state.pending===source && state.after?.drill?.repo===next,'resume');
  let original;
  const recovery=make(async body=>{
    const answer=await coordinate(body);
    if(body.op==='claim' && answer.lease) {
      claimed=true;
      verifyPlan(answer.plan);
      const {markerRun,markerAttempt}=answer.plan;
      check([markerRun,markerAttempt].every(x=>typeof x==='string' && /^[1-9]\d*$/.test(x)),'resume');
      original={...env,GITHUB_RUN_ID:markerRun,GITHUB_RUN_ATTEMPT:markerAttempt};
      const successor=await verify(next);
      check(successor.id===answer.plan.drillRepoId);
      await inspect(successor);
      const saved=await request('marker',readRaw,activeWriter,...source.split('/'),marker(original,'before'),initial.default_branch);
      if(!saved.equals(payload(original,'before'))) {fault='marker';fail('marker');}
    }
    return answer;
  });
  check(await recovery.rotate(source),fault||'resume');
  const done=await coordinate({op:'read'});
  check(claimed && !done.pending && done.revision===state.revision+1 && done.last?.next===next,'resume');
  check(await read(pointer)===next && await read(history)===expected[history],'variables');
  pass('fresh process resumed plan; current and historical variables verified');
  // Deliberately use the stale startup view and a fresh reader, not the leader's local assignment.
  const follower=make(coordinate);
  await follower.refresh();
  await write(follower,'after',next);
  const view=await follower.resolve('drill');
  check(view.old[0]===source,'variables');
  const found=await storedLog(activeWriter,view,marker(original,'before'),async({owner,repo},dir)=>{
    const r=await activeWriter('GET',`/repos/${owner}/${repo}/contents/${dir}`,undefined,{allow:[404]});
    return new Set(r.status===404?[]:r.data.map(x=>x.name));
  });
  check(found===source,'marker');
  const bytes=await request('marker',readRaw,activeWriter,...source.split('/'),marker(original,'before'),initial.default_branch);
  check(bytes.equals(payload(original,'before')),'marker');
  pass('writer followed successor; log dedup found original marker via _OLD');
  await protectedRepos();
  for(const full of prior) {
    const d=(await get(full)).data;
    owned(env,full,d);
    if(d.archived)continue;
    check(await read(pointer)===next && await read(history)===expected[history],'variables');
    // Address by immutable ID, not a possibly reassigned repository name.
    await request('archive',admin,'PATCH',`/repositories/${d.id}`,{archived:true});
    const after=(await get(full)).data;
    owned(env,full,after);check(after.id===d.id && after.archived===true,'archive');
  }
  pass('older drill repositories archived; latest two retained');
}

async function main(env,phase) {
  check(env.GITHUB_ACTIONS==='true' && env.GITHUB_REF==='refs/heads/main' &&
    env.GITHUB_WORKFLOW_REF===`${env.GITHUB_REPOSITORY}/.github/workflows/storage-drill.yml@refs/heads/main` &&
    env.MCP_GH_PAT && env.RUNNER_KEY && /^https:\/\/[a-z0-9.-]+\/?$/i.test(env.WORKER_URL),'config');
  const pool=makeTokenPool({primary:env.MCP_GH_PAT,appId:env.GH_APP_ID||'',
    appKey:env.GH_APP_PRIVATE_KEY||'',appInstallationId:env.GH_APP_INSTALLATION_ID||'',env});
  await pool.init();
  // Pin this short proof to the selected logs credential: a quota fallback
  // must not let the admin PAT stand in for a configured installation.
  const selected=runInternal('logs',()=>pool.current(),{inherit:false});
  const credentialKind=pool.nameOf(selected)==='app'?'app':'pat';
  if(env.GH_APP_ID || env.GH_APP_PRIVATE_KEY)check(credentialKind==='app','writer');
  const writer=internalGh('logs',makeGh(selected,fetch,{credentialKind}),{inherit:false});
  await drillPhase({env,phase,admin:makeGh(env.MCP_GH_PAT),writer,control:workerControl(env,fetch,true),
    mask:full=>{console.log(`::add-mask::${full}`);console.log(`::add-mask::${full.split('/')[1]}`);},
    pass:label=>console.log('PASS '+label),stop:()=>process.exit(86)});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main(process.env,process.argv[2]).catch(e=>{
    console.error('FAIL '+(messages[e.drillCode]||'Drill could not complete; check the Worker, GitHub access and coordinator.'));
    process.exitCode=1;
  });
}
