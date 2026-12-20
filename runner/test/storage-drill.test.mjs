import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {coordinate,registry} from '../../worker/src/storage-roles.js';
import {drillPhase} from '../storage-drill.mjs';
import {workerControl} from '../storage-rollover.mjs';
import {storageConfig} from '../storage-watch.mjs';

const repo=i=>'demo/github-mcp-drill-'+i;
const key='STORAGE_DRILL_REPO',old=key+'_OLD';
function fixture() {
  const env={GITHUB_REPOSITORY:'demo/service',GITHUB_REPOSITORY_ID:'12',GITHUB_RUN_ID:'34',
    GITHUB_RUN_ATTEMPT:'1',STORAGE_DRILL_ENABLED:'on'};
  const vars={[key]:repo(1),LOG_KEEP_REPO:'demo/logs'};
  const repos=new Map([[env.GITHUB_REPOSITORY,{full_name:env.GITHUB_REPOSITORY,owner:{type:'Organization'}}]]);
  const files=new Map(),events=[],lines=[],ops=[];
  let state,now=1000;
  const storage={transaction:fn=>fn({get:()=>structuredClone(state),put:(_,s)=>{state=structuredClone(s);}})};
  const control=async body=>{
    ops.push(body.op);
    return {...await coordinate(storage,structuredClone(body),now),drill:true};
  };
  const ok=(data,status=200)=>({data,status}),root='/repos/demo/service/actions/variables';
  const api=async(method,url,body,opts={})=>{
    if(method!=='GET')events.push({method,url,body});
    if(url.startsWith(root+'?'))return ok({variables:Object.entries(vars).map(([name,value])=>({name,value}))});
    if(url.startsWith(root)) {
      const k=body?.name||url.split('/').at(-1);
      assert.ok([key,old].includes(k));
      if(method==='GET')return k in vars?ok({value:vars[k]}):ok(null,404);
      if(method==='DELETE')delete vars[k];else vars[k]=body.value;
      return ok(null,204);
    }
    if(url==='/orgs/demo/repos') {
      assert.equal(method,'POST');assert.equal(body.private,true);assert.equal(body.auto_init,true);
      const full_name='demo/'+body.name;
      assert.ok(!repos.has(full_name));
      const info={full_name,private:true,visibility:'private',default_branch:'main',owner:{type:'Organization'},
        description:body.description,id:repos.size,size:0,permissions:{push:true}};
      repos.set(full_name,info);return ok(info,201);
    }
    if(url.startsWith('/repositories/')) {
      assert.equal(method,'PATCH');assert.deepEqual(body,{archived:true});
      const item=[...repos.values()].find(x=>x.id===Number(url.split('/').at(-1)));
      item.archived=true;return ok(item);
    }
    const [,full,path]=/^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(url);
    if(!path)return repos.has(full)?ok(repos.get(full)):ok(null,404);
    if(path==='/git/blobs') {
      assert.equal(body.content,'');
      return ok({sha:'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'},201);
    }
    if(path==='/contents')return ok([{name:'README.md',type:'file'}]);
    const name=full+'/'+path.slice('/contents/'.length).split('?')[0];
    if(opts.raw)return files.get(name);
    return ok([...files.keys()].filter(k=>k.startsWith(name+'/')).map(k=>({name:k.split('/').at(-1)})));
  };
  const writer=async(...args)=>{
    const r=await api(...args);
    const data=r.data?.full_name?{...r.data,permissions:{
      admin:false,maintain:false,push:false,triage:false,pull:false}}:r.data;
    return args[3]?.raw?r:{...r,data,credentialKind:'app'};
  };
  const commit=async({owner,repo,files:items})=>{
    for(const f of items)files.set(`${owner}/${repo}/${f.path}`,f.bytes);
    return {commit:'fixture'};
  };
  const ctx={env,control,admin:api,writer,commit,probePause:async()=>{},pass:s=>lines.push(s)};
  // Abandon the first call at the plan boundary, never throwing through
  // rotate's rollback handler. Only durable state survives in the next engine.
  const plan=async()=>{
    let resolve;
    const promise=new Promise(r=>{resolve=r;});
    await Promise.race([promise,drillPhase({...ctx,phase:'plan',stop:()=>{resolve();return new Promise(()=>{});}})]);
  };
  const resume=()=>drillPhase({...ctx,phase:'resume'});
  return {ctx,vars,events,files,repos,ops,lines,plan,resume,api,expire:()=>{now+=125000;}};
}

test('real watch, contention, crash, fresh follower, App probe, history and archive across two cycles',async()=>{
  const f=fixture();
  for(let n=1;n<=2;n++) {
    f.ctx.env.GITHUB_RUN_ID=String(n);
    await f.plan();
    assert.equal(f.vars[key],repo(n));
    assert.equal(f.ops.at(-1),'plan');
    assert.equal((await f.ctx.control({op:'read'})).pending,repo(n));
    assert.equal((await f.ctx.control({op:'claim',revision:n-1})).busy,true);
    f.expire();await f.resume();
    assert.equal(f.vars[key],repo(n+1));
    assert.equal(f.vars[old],n===1?repo(1):repo(2)+','+repo(1));
    assert.ok(f.files.has(repo(n)+`/rollover-drill/${n}-1/before.txt`));
    assert.ok(f.files.has(repo(n+1)+`/rollover-drill/${n}-1/after.txt`));
    assert.equal(f.repos.get(repo(n)).archived,undefined);
  }
  assert.equal(f.repos.get(repo(1)).archived,true);
  assert.equal(f.events.filter(e=>e.url.startsWith('/repositories/')).length,1);
  assert.ok(f.events.some(e=>e.url.endsWith('/git/blobs')));
  assert.equal(f.events.some(e=>e.method==='DELETE'),false);
  assert.equal(f.vars.LOG_KEEP_REPO,'demo/logs');
  assert.equal(f.lines.length,12);assert.doesNotMatch(f.lines.join(' '),/demo|github-mcp-drill/);
});
for(const failure of ['App','Variables'])test(`retry after ${failure} denial adopts the same successor and reprobes`,async()=>{
  const f=fixture(),writer=f.ctx.writer;
  if(failure==='App') {
    f.ctx.writer=async(...args)=>args[1]===`/repos/${repo(2)}/git/blobs`?{status:403,credentialKind:'app'}:writer(...args);
    await assert.rejects(f.plan(),/writer Contents/);
  } else {
    await f.plan();f.expire();
    f.ctx.admin=async(...args)=>{if(args[0]==='PATCH')throw Error('denied');return f.api(...args);};
    await assert.rejects(f.resume(),/Variables: write/);
  }
  assert.equal((await f.ctx.control({op:'read'})).pending,undefined);
  const id=f.repos.get(repo(2)).id;
  f.ctx.admin=f.api;f.ctx.env.GITHUB_RUN_ID='56';
  let left=2;
  f.ctx.writer=async(...args)=>failure==='App' && args[1]===`/repos/${repo(2)}/git/blobs` && left-- > 0?
    {status:404,credentialKind:'app'}:writer(...args);
  f.events.length=0;
  await f.plan();
  assert.ok(f.events.some(e=>e.url.endsWith('/git/blobs')));
  f.expire();await f.resume();
  assert.equal(f.vars[key],repo(2));assert.equal(f.vars[old],repo(1));
  assert.equal(f.repos.get(repo(2)).id,id);
  assert.ok(!f.events.some(e=>e.url==='/orgs/demo/repos'));
});
test('adoption rejects mismatched, public, archived, empty, occupied and unwritable successors',async()=>{
  const readme={name:'README.md',type:'file'};
  for(const [props,listing] of [[{description:'other'}],[{private:false}],[{archived:true}],
    [{},[]],[{},[readme,{name:'data',type:'file'}]],[{},[{...readme,type:'dir'}]],[{permissions:{push:false}}]]) {
    const f=fixture();
    f.repos.set(repo(2),{full_name:repo(2),id:99,description:'github-mcp rollover drill / deployment 12',
      default_branch:'main',private:true,visibility:'private',size:1,...props});
    f.ctx.admin=async(...a)=>a[1].endsWith('/contents')?{data:listing||[readme]}:f.api(...a);
    await assert.rejects(f.plan());
    assert.equal(f.vars[key],repo(1));assert.ok(!f.ops.includes('plan'));
  }
});
test('later dispatch resumes the original marker, not a fictional new marker',async()=>{
  const f=fixture();await f.plan();f.ctx.env.GITHUB_RUN_ID='77';await f.plan();
  f.expire();await f.resume();
  assert.equal(f.files.size,2);
});
test('production registry and thresholds cannot discover the drill',()=>{
  const env={[key]:repo(1),[old]:repo(2),STORAGE_FULL_MB:'0'};
  assert.equal(registry(env).drill,undefined);
  assert.equal(storageConfig(env).full_mb,50);
  assert.deepEqual(storageConfig(env).repos,[]);
});
test('disabled, foreign, malformed, production and forged history fail before mutation',async()=>{
  for(const change of [f=>f.ctx.env.STORAGE_DRILL_ENABLED='',f=>f.vars[key]='other/github-mcp-drill-1',
    f=>f.vars[key]=repo('01'),f=>f.vars.LOG_KEEP_REPO=repo(2),f=>f.vars[old]='demo/logs']) {
    const f=fixture();change(f);await assert.rejects(f.plan());assert.equal(f.events.length,0);
  }
});
test('creation failure names permission without forwarding GitHub error text',async()=>{
  const f=fixture();
  f.ctx.admin=async(...args)=>{if(args[0]==='POST')throw Error('private data');return f.api(...args);};
  await assert.rejects(f.plan(),e=>/Administration: write/.test(e.message)&&!e.message.includes('private data'));
});
test('Variables failure compensates and does not report success',async()=>{
  const f=fixture();await f.plan();f.expire();
  f.ctx.admin=async(...args)=>{if(args[0]==='PATCH')throw Error('denied');return f.api(...args);};
  await assert.rejects(f.resume(),/Variables: write/);
  assert.equal(f.vars[key],repo(1));assert.equal(f.vars[old],undefined);
});
test('a replaced successor blocks publication even with the same tag',async()=>{
  const f=fixture();await f.plan();f.expire();
  f.repos.get(repo(2)).id+=100;
  await assert.rejects(f.resume());
  assert.equal(f.vars[key],repo(1));assert.equal(f.vars[old],undefined);
});
test('a replaced pre-crash marker blocks publication',async()=>{
  const f=fixture();await f.plan();f.expire();
  f.files.set([...f.files.keys()][0],Buffer.from('different'));
  await assert.rejects(f.resume(),/Marker/);
  assert.equal(f.vars[key],repo(1));
});
test('a denied installation blob probe cannot be satisfied by admin access',async()=>{
  const f=fixture(),writer=f.ctx.writer;
  f.ctx.writer=async(...args)=>{if(args[1].endsWith('/git/blobs'))throw Error('denied');return writer(...args);};
  await assert.rejects(f.plan(),/writer Contents/);
  assert.equal(f.vars[key],repo(1));
  assert.equal(f.ops.includes('plan'),false);
});
test('cleanup refuses a repository whose deployment tag changed',async()=>{
  const f=fixture();await f.plan();f.expire();await f.resume();
  f.ctx.env.GITHUB_RUN_ID='78';await f.plan();f.expire();
  f.repos.get(repo(1)).description='unrelated';
  await assert.rejects(f.resume(),/collision/);
  assert.equal(f.events.some(e=>e.url.startsWith('/repositories/')),false);
});
test('runner-key-only route has a separate lock and no production broadcast',async()=>{
  const {default:worker,WakeLock}=await import('../../worker/src/index.js');
  let state,lookups=0;
  const lock=new WakeLock({storage:{transaction:fn=>fn({get:()=>state,put:(_,s)=>{state=s;}})}});
  const env={WORKER_URL:'https://fixture.invalid',RUNNER_KEY:'fixture-runner-00000000',WAKE_LOCK:{
    idFromName:name=>{lookups++;assert.equal(name,'storage-rollover-drill');return name;},
    get:()=>({fetch:(url,opts)=>lock.fetch(new Request(url,opts))})
  }};
  const send=(url,opts)=>worker.fetch(new Request(url,opts),env,{waitUntil(){assert.fail('broadcast');}});
  await assert.rejects(workerControl({...env,RUNNER_KEY:''},send,true)({op:'read'}));
  assert.equal(lookups,0);
  const call=workerControl(env,send,true);
  const {lease}=await call({op:'claim',revision:0});
  assert.equal((await call({op:'fail',lease})).drill,true);
  assert.equal(lookups,2);
  await assert.rejects(workerControl(env,async()=>Response.json({moves:[],revision:0}),true)({op:'read'}));
});
test('workflow is opt-in on main, manual and monthly, and requires the deliberate crash',()=>{
  const y=readFileSync(new URL('../../.github/workflows/storage-drill.yml',import.meta.url),'utf8');
  for(const s of ['workflow_dispatch:', '17 6 1 * *','refs/heads/main',"STORAGE_DRILL_ENABLED == 'on'",
    'storage-drill.mjs plan','"$rc" != 86','sleep 125','storage-drill.mjs resume'])assert.ok(y.includes(s));
  assert.doesNotMatch(y,/STORAGE_FULL_MB|PC_PROVIDER|continue-on-error/);
});
