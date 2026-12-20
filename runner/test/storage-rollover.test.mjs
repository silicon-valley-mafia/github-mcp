import test from 'node:test';
import assert from 'node:assert/strict';
import {coordinate,registry} from '../../worker/src/storage-roles.js';
import {makeRollover,workerControl} from '../storage-rollover.mjs';
import {storageConfig,makeStorageWatch} from '../storage-watch.mjs';
import {makeLogKeeper,logKeepConfig} from '../log-keeper.mjs';
import {storageProofSources} from '../server.mjs';
import {makeTokenPool} from '../token-pool.mjs';

const source='me/art-1',next='me/art-3';
function fixture(extra={}) {
  const env={GITHUB_REPOSITORY:'me/code',LOG_KEEP_REPO:source,ALLOWED_OWNERS:'me',
    LOG_KEEP_WORKFLOW:'runner.yml',FETCH_URL_REPO:'art-1',...extra};
  const vars=new Map([['LOG_KEEP_REPO',source],['FETCH_URL_REPO','art-1']]);
  const repo=(full_name,size=0)=>({full_name,size,private:true,visibility:'private',
    permissions:{push:true},owner:{type:'Organization'},default_branch:'main'});
  const repos=new Map([[source,repo(source,1024000)],['me/art-2',{...repo('me/art-2'),private:false,visibility:'public'}]]);
  const f={env,vars,repos,now:1,creates:[],events:[],roles:[]};
  let state,tail=Promise.resolve();
  const storage={transaction(fn){
    const p=tail.then(()=>fn({get:()=>structuredClone(state),put:(_,s)=>{state=structuredClone(s);}}));
    tail=p.catch(()=>{});return p;
  }};
  const control=async b=>{
    const r=await coordinate(storage,b,f.now);
    if(f.lose && b.op==='commit')throw Error('lost acknowledgement');
    return r;
  };
  const admin=async(method,url,body)=>{
    if(url.includes('/actions/variables')) {
      if(url.includes('?'))return {data:{total_count:vars.size}};
      const key=body?.name||url.split('/').at(-1);
      if(method==='GET')return vars.has(key)?{data:{value:vars.get(key)}}:{status:404};
      if(f.crash)throw Error('offline');
      if(f.fail===key){f.fail=null;throw Error('write refused');}
      if(method==='DELETE')vars.delete(key);else vars.set(key,body.value);
      if(key===f.stop)f.crash=true;
      return {status:204};
    }
    if(url==='/orgs/me/repos'){
      assert.equal(body.private,true);assert.equal(body.auto_init,true);
      f.creates.push(body.name);
      const data={...repo('me/'+body.name),id:100+f.creates.length,description:body.description};
      repos.set(data.full_name,data);return {status:201,data};
    }
    if(url.endsWith('/contents'))return {data:[{type:'file',name:'README.md'}]};
    const d=repos.get(url.slice(7));return d?{data:d}:{status:404};
  };
  const runner=()=>makeRollover({env,admin,control,now:()=>f.now,credential:r=>{f.roles.push(r);return admin;},notify:s=>f.events.push(s)});
  return Object.assign(f,{runner,admin,control,live:runner()});
}
test('registry groups five roles, deduplicates history, watches each distinct repository once',async()=>{
  const f=fixture({AUDIT_LOG_REPO:'me/a',HOUSEKEEPING_BACKUP_REPO:'me/back',PC_INBOX_REPO:'me/edge',
    LOG_KEEP_REPO_OLD:'me/last,ME/LAST',HOUSEKEEPING_BACKUP_REPO_OLD:'me/last'});
  assert.deepEqual(registry(f.env).logs.old,['me/last']);
  const calls=[];
  await makeStorageWatch({config:storageConfig(f.env),gh:async(_,url)=>{calls.push(url);return {data:{size:0}};}}).check();
  assert.equal(new Set(calls).size,5);assert.equal(calls.length,5);
});
test('full watch skips public collision, creates private successor once and switches every shared role',async()=>{
  const f=fixture();
  const w=makeStorageWatch({config:storageConfig(f.env),gh:f.admin,rollover:f.live});
  await w.check();
  assert.deepEqual(f.creates,['art-3']);
  assert.deepEqual([...new Set(f.roles)],['logs','housekeeping','fetch_url','pc_inbox']);
  assert.equal(f.vars.get('FETCH_URL_REPO'),'art-3');
  for(const key of ['LOG_KEEP_REPO','HOUSEKEEPING_BACKUP_REPO','PC_INBOX_REPO']) {
    assert.equal(f.vars.get(key),next);assert.equal(f.vars.get(key+'_OLD'),source);
  }
  assert.deepEqual((await f.runner().resolve('logs')),{repo:next,old:[source]});
  assert.ok(w.stats().rollover.handover);
});
test('two leaders racing a quota failure get one create and one commit',async()=>{
  const f=fixture();
  await Promise.all([f.live,f.runner()].map(r=>r.failed(source,Object.assign(Error('repository size limit exceeded'),{status:422}))));
  assert.deepEqual(f.creates,['art-3']);assert.deepEqual(f.events,['rotated']);
  assert.equal((await f.control({op:'read'})).revision,1);
});
test('variable failure restores prior values and signals alert without switching',async()=>{
  const f=fixture(),before=[...f.vars];f.fail='HOUSEKEEPING_BACKUP_REPO';
  assert.equal(await f.live.rotate(source),false);
  assert.deepEqual([...f.vars],before);assert.equal((await f.live.resolve('logs')).repo,source);
  assert.ok(f.live.stats().error);assert.deepEqual(f.events,['failed']);
  const restarted=f.runner();
  assert.deepEqual((await restarted.resolve('housekeeping')).old,[next]);
  assert.deepEqual((await restarted.resolve('logs')).old,[next]);
  assert.equal((await restarted.resolve('logs')).repo,source);
});
test('production retries a README-only rollback orphan without reusing configured history',async()=>{
  for(const protectedHistory of [false,true]) {
    const f=fixture();f.fail='HOUSEKEEPING_BACKUP_REPO';
    assert.equal(await f.live.rotate(source),false);
    assert.deepEqual(f.creates,['art-3']);
    if(protectedHistory)f.vars.set('LOG_KEEP_REPO_OLD',next);
    f.roles.length=0;
    assert.equal(await f.runner().rotate(source),true);
    assert.deepEqual(f.creates,protectedHistory?['art-3','art-4']:['art-3']);
    assert.equal(f.vars.get('LOG_KEEP_REPO'),protectedHistory?'me/art-4':next);
    assert.equal(f.vars.get('LOG_KEEP_REPO_OLD'),protectedHistory?source+','+next:source);
    assert.ok(f.roles.includes('logs'));
  }
});
test('broadcast rechecks privacy before TTL and Rotate now rejects stale selections',async()=>{
  const f=fixture(),other=f.runner();
  await other.resolve('logs');await other.privateRepo(f.admin,source);
  assert.equal(await f.live.rotateNow('logs','me/stale'),false);
  assert.equal(await f.live.rotateNow('logs',source),true);
  f.repos.get(next).private=false;
  await assert.rejects(other.broadcast(),/private/);
  assert.equal(other.current().logs.repo,next);
  await assert.rejects(other.privateRepo(f.admin,next),/private/);
  assert.equal(other.stats().lastByRole.logs.next,next);
});
test('partial write and failed rollback resume the same target after restart',async()=>{
  const f=fixture();f.stop='LOG_KEEP_REPO';
  assert.equal(await f.live.rotate(source),false);
  assert.equal(f.vars.get('LOG_KEEP_REPO'),next);
  const other=f.runner();assert.equal((await other.resolve('logs')).repo,source);
  f.stop=null;f.crash=false;
  assert.ok(await other.rotate(source));assert.deepEqual(f.creates,['art-3']);
  assert.equal((await f.live.resolve('housekeeping')).repo,next);
});
test('expired lease cannot publish after another leader claims',async()=>{
  const f=fixture(),a=await f.control({op:'claim',revision:0});
  f.now+=120001;
  const b=await f.control({op:'claim',revision:0});
  assert.notEqual(a.lease,b.lease);
  assert.ok((await f.control({op:'renew',lease:a.lease})).stale);
});
test('lost commit response reconciles published state and requests handover once',async()=>{
  const f=fixture();f.lose=true;
  assert.ok(await f.live.rotate(source));
  assert.equal((await f.runner().resolve('logs')).repo,next);
  assert.equal(await f.live.rotate(source),false);
  assert.deepEqual(f.events,['rotated']);
});
test('warn and off never mutate; unrelated errors do not rotate',async()=>{
  for(const mode of ['warn','off','auto']){
    const f=fixture({STORAGE_ROLLOVER:mode});
    if(mode!=='auto')assert.equal(await f.live.rotate(source),false);
    await f.live.failed(source,Error('secondary rate limit'));
    await f.live.failed(source,Error('repository size.txt already exists'));
    assert.deepEqual(f.creates,[]);
  }
});
test('keeper pins the current job, follows on the next job, skips previous copies',async()=>{
  const f=fixture(),writes=[];
  const gh=async(m,url)=>{
    if(url.includes('/actions/workflows/'))return {data:{workflow_runs:[{id:7,created_at:'2026-12-01'}]}};
    if(url.includes('/jobs?'))return {data:{jobs:[1,2,3].map(id=>({id,status:'completed'}))}};
    if(url.endsWith('/logs'))return Buffer.from('ok');
    if(url.includes('/contents/'))return {data:url.includes('/art-1/')?[{name:'run-7-job-3.txt'}]:[]};
    return f.admin(m,url);
  };
  const k=makeLogKeeper({config:logKeepConfig(f.env),gh,live:f.live,commit:async c=>{
    if(!writes.length)assert.ok(await f.live.rotate(source));
    writes.push(c.repo);
  }});
  const result=await k.sweep();
  assert.deepEqual(writes,['art-1','art-3']);assert.equal(result.present,1);
});
test('Worker route rejects missing runner key and uses a separate durable object',async()=>{
  const {default:worker,WakeLock}=await import('../../worker/src/index.js');
  let state,lookups=0;
  const lock=new WakeLock({storage:{transaction:fn=>fn({get:()=>state,put:(_,s)=>{state=s;}})}});
  const env={RUNNER_KEY:'fixture-runner-00000000',WAKE_LOCK:{
    idFromName:name=>{lookups++;assert.equal(name,'storage-rollover');return name;},
    get:()=>({fetch:(url,opts)=>lock.fetch(new Request(url,opts))})
  }};
  const call=key=>worker.fetch(new Request('https://worker.test/runner/storage',{
    method:'POST',headers:{'x-runner-key':key},body:JSON.stringify({op:'read'})
  }),env,{waitUntil(){}});
  assert.equal((await call('')).status,401);assert.equal(lookups,0);
  assert.deepEqual(await (await call(env.RUNNER_KEY)).json(),{moves:[],revision:0});
  assert.equal(lookups,1);
});
test('runner newer than Worker: 404, missing binding and outage retain the configured destination',async()=>{
  for(const status of [404,503,0]) {
    const f=fixture({WORKER_URL:'https://fixture.invalid'});
    let calls=0;
    const control=workerControl(f.env,async()=>{
      calls++;
      if(!status)throw Error('offline');
      return new Response(null,{status});
    });
    const live=makeRollover({env:f.env,admin:f.admin,control});
    for(const role of ['logs','fetch_url','housekeeping','pc_inbox']) assert.equal((await live.resolve(role)).repo,source);
    assert.equal(calls,1);
    assert.equal(await live.rotate(source),false);assert.equal(f.creates.length,0);
  }
});
test('shared 10 minute view and credential-specific private checks refresh on error and expiry',async()=>{
  const f=fixture();let reads=0,checks=0,down=false;
  const control=async b=>{reads++;if(down)throw Error();return f.control(b);};
  const client=async(...args)=>{checks++;return f.admin(...args);};
  const live=makeRollover({env:f.env,control,admin:f.admin,now:()=>f.now});
  const write=async()=>live.privateRepo(client,(await live.resolve('logs')).repo);
  await Promise.all(Array.from({length:50},write));
  f.now+=599999;await write();assert.deepEqual([reads,checks],[1,1]);
  await live.privateRepo((...args)=>client(...args),source);assert.equal(checks,2);
  f.now++;await write();assert.deepEqual([reads,checks],[2,3]);
  await f.live.rotate(source);
  await live.failed(source,Error('write error'));
  assert.equal((await write()).full_name,next);assert.deepEqual([reads,checks],[3,4]);
  down=true;f.now+=600000;
  assert.equal((await write()).full_name,next);assert.deepEqual([reads,checks],[4,5]);
});
test('manual switch back to a past source repo is honoured',async()=>{
  const f=fixture({STORAGE_VIEW_MIN:'2'});
  assert.ok(await f.live.rotate(source));
  f.vars.set('LOG_KEEP_REPO',source);
  f.vars.set('LOG_KEEP_REPO_OLD',next);
  f.now+=120000;
  assert.equal((await f.live.resolve('logs')).repo,source);
  assert.deepEqual((await f.live.resolve('logs')).old,[next]);
  assert.equal((await f.runner().resolve('logs')).repo,source);
  assert.equal((await f.live.resolve('housekeeping')).repo,next);
});
test('PAT metadata without push needs successful empty-blob proof; explicit denial never probes',async()=>{
  for(const access of ['write','read','denied']) {
    const f=fixture();let probes=0;
    const app=async(method,url,body)=>{
      if(method==='POST') {
        probes++;assert.equal(url,'/repos/me/art-3/git/blobs');
        assert.deepEqual(body,{content:'',encoding:'utf-8'});
        if(access!=='write')throw Object.assign(Error('Resource not accessible by integration'),{status:403});
        return {status:201,data:{sha:'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'}};
      }
      const {permissions,...data}=f.repos.get(next);
      if(access==='denied')data.permissions={push:false,pull:true};
      return {status:200,data};
    };
    const live=makeRollover({env:f.env,control:f.control,admin:f.admin,credential:role=>role==='logs'?app:f.admin});
    assert.equal(await live.rotate(source),access==='write');
    assert.equal(f.vars.get('LOG_KEEP_REPO'),access==='write'?next:source);
    assert.equal(probes,access==='denied'?0:access==='write'?2:1);
  }
});

for(const mode of ['all false','transient probe 404','transient metadata 404','persistent probe 403',
  'persistent probe 404','persistent metadata 404','PAT fallback','wrong blob SHA']) {
  test(`App successor verification: ${mode}`,async()=>{
    const f=fixture(),waits=[];
    const permissions={admin:false,maintain:false,push:false,triage:false,pull:false};
    let probes=0,reads=0;
    const app=async(method,url,body,opts)=>{
      assert.ok(opts.signal instanceof AbortSignal);
      assert.equal(opts.includeCredential,true);
      if(method==='GET') {
        assert.equal(url,'/repos/'+next);
        if((++reads===1 && mode==='transient metadata 404') || mode==='persistent metadata 404')
          return {status:404,credentialKind:'app'};
        return {status:200,data:{...f.repos.get(next),permissions},credentialKind:'app'};
      }
      assert.equal(url,`/repos/${next}/git/blobs`);
      assert.deepEqual(body,{content:'',encoding:'utf-8'});
      probes++;
      if(mode==='persistent probe 403')return {status:403,credentialKind:'app'};
      if(mode==='persistent probe 404' || (mode==='transient probe 404' && probes<=3))
        return {status:404,credentialKind:'app'};
      return {status:201,credentialKind:mode==='PAT fallback'?'pat':'app',
        data:{sha:mode==='wrong blob SHA'?'wrong':'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'}};
    };
    const live=makeRollover({env:f.env,control:f.control,admin:f.admin,credential:role=>role==='logs'?app:f.admin,
      probePause:async ms=>{waits.push(ms);assert.equal(f.vars.get('LOG_KEEP_REPO'),source);}});
    const ok=mode==='all false' || mode.startsWith('transient');
    assert.equal(await live.rotate(source),ok);
    assert.equal(f.vars.get('LOG_KEEP_REPO'),ok?next:source);
    assert.equal(live.stats().error,ok?null:'Storage rollover failed; check private repository access and Actions variables');
    assert.deepEqual(f.creates,['art-3']);
    assert.equal(probes,mode==='transient probe 404'?5:mode.startsWith('persistent probe')?4:
      mode==='persistent metadata 404'?0:ok?2:1);
    assert.deepEqual(waits,mode.startsWith('persistent') || mode==='transient probe 404'?[500,1000,2000]:
      mode==='transient metadata 404'?[500]:[]);
  });
}

async function checkFallback(kinds,configured=true) {
  const marker='test-only-credential';
  const f=fixture(configured?{GH_APP_ID:'123',GH_APP_PRIVATE_KEY:marker}:{});
  const waits=[],lines=[],ops=[],signals=[];
  let reads=0,probes=0;
  const writer=async(method,url,body,opts)=>{
    signals.push(opts.signal);
    if(method==='GET') {
      const credentialKind=kinds[reads++]??'pat';
      return {status:200,credentialKind,data:{...f.repos.get(next),token:marker}};
    }
    probes++;
    return {status:201,credentialKind:'app',data:{sha:'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'}};
  };
  const live=makeRollover({env:f.env,admin:f.admin,control:b=>{ops.push(b.op);return f.control(b);},
    credential:role=>role==='logs'?writer:f.admin,pinApp:()=>writer,log:line=>lines.push(line),
    probePause:async ms=>{waits.push(ms);assert.equal(f.vars.get('LOG_KEEP_REPO'),source);}});
  const ok=await live.rotate(source);
  assert.deepEqual(f.creates,['art-3']);
  return {ok,live,f,reads,probes,waits,lines,marker,ops,signals};
}
test('configured App: even push:true PAT metadata cannot move the pointer',async()=>{
  const {ok,live,f,reads,probes,waits,ops,signals}=await checkFallback([]);
  assert.equal(ok,false);assert.equal(f.vars.get('LOG_KEEP_REPO'),source);
  assert.match(live.stats().error,/Storage rollover failed/);assert.ok(ops.includes('fail'));
  assert.equal(reads,4);assert.equal(probes,0);assert.deepEqual(waits,[500,1000,2000]);
  assert.equal(new Set(signals).size,1);
});
test('configured App: PAT first then App metadata and blob on retry',async()=>{
  const {ok,f,reads,probes,waits,signals}=await checkFallback(['pat','app','app']);
  assert.equal(ok,true);assert.equal(f.vars.get('LOG_KEEP_REPO'),next);
  assert.equal(reads,3);assert.equal(probes,2);assert.deepEqual(waits,[500]);
  assert.equal(new Set(signals.slice(0,3)).size,1);
});
test('without an App the PAT push permission still suffices',async()=>{
  const {ok,f,reads,probes,waits}=await checkFallback([],false);
  assert.equal(ok,true);assert.equal(f.vars.get('LOG_KEEP_REPO'),next);
  assert.equal(reads,2);assert.equal(probes,0);assert.deepEqual(waits,[]);
});
test('writer check logs only duration and retries on failure and success',async()=>{
  for(const kinds of [[],['pat','app','app']]) {
    const {lines,marker}=await checkFallback(kinds);
    assert.ok(lines.length);assert.ok(!lines.join('\n').includes(marker));
    for(const line of lines)assert.match(line,/^storage writer check duration_ms=\d+ retries=\d+$/);
    assert.ok(lines.some(line=>line.endsWith(` retries=${kinds.length?1:3}`)));
  }
});
test('configured App: PAT fallback at the final check aborts before publication',async()=>{
  const {ok,f,reads,probes,waits,ops}=await checkFallback(['app']);
  assert.equal(ok,false);assert.equal(f.vars.get('LOG_KEEP_REPO'),source);
  assert.ok(ops.includes('plan') && ops.includes('fail') && !ops.includes('commit'));
  assert.equal(reads,5);assert.equal(probes,1);assert.deepEqual(waits,[500,1000,2000]);
});

const appEnv={GH_APP_ID:'123',GH_APP_PRIVATE_KEY:'fixture-key'};
for(const [name,extra,expectedPins,override] of [
  ['logs=user',{INTERNAL_TOKEN:'logs=user'},2],
  ['reserve off',{TOKEN_RESERVE_SWITCH_AT:'off'},0],
  ['ID only',{GH_APP_PRIVATE_KEY:''},0],
  ['key only',{GH_APP_ID:''},0],
  ['fixed audit',{INTERNAL_TOKEN:'logs=user,audit=reserve',AUDIT_LOG_REPO:source,AUDIT_LOG_TOKEN:'fixed'},2],
  ['reserve audit',{INTERNAL_TOKEN:'logs=user,audit=reserve',AUDIT_LOG_REPO:source},4],
  ['live user overrides reserve',{},2,'logs=user'],
  ['live reserve overrides user',{INTERNAL_TOKEN:'logs=user'},2,'logs=reserve']
])test(`rollover writer detection: ${name}`,async()=>{
  const f=fixture({...appEnv,...extra});
  if(extra.AUDIT_LOG_REPO)f.vars.set('AUDIT_LOG_REPO',source);
  let pins=0,routing=f.env.INTERNAL_TOKEN||'';
  const pool={pinStorageApp(){
    pins++;
    return async(url,init)=>init.method==='GET'?Response.json(f.repos.get(next)):
      Response.json({sha:'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'},{status:201});
  }};
  const sources=storageProofSources(pool,{internalToken:()=>routing},f.env,async()=>Response.json(f.repos.get(next)));
  const live=makeRollover({env:f.env,admin:f.admin,control:f.control,credential:()=>f.admin,...sources,probePause:async()=>{}});
  if(override)routing=override;
  assert.equal(await live.rotate(source),true);
  assert.equal(pins,expectedPins);
});

for(const mode of ['all writable','reserve denied','user denied','reserve missing push','reserve denied on recheck','App unavailable','App recovers']) {
  test(`App plus reserve PAT: ${mode}`,async()=>{
    const f=fixture({...appEnv,RESERVE_PAT:'B',MCP_GH_PAT:'P'}),calls=[],waits=[],ops=[];
    let pins=0,routed=0;
    const reply=(who,init)=>{
      calls.push([who,init.method,init.signal]);
      if(init.method==='POST')return Response.json({sha:'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'},{status:201});
      const denied=who==='app' || mode===who+' denied' ||
        (who==='reserve' && mode==='reserve denied on recheck' && ops.includes('plan'));
      const permissions=who==='reserve' && mode==='reserve missing push'?{}:{push:!denied};
      return Response.json({...f.repos.get(next),permissions});
    };
    const pool={pinStorageApp(){
      pins++;
      if(mode==='App unavailable' || (mode==='App recovers' && pins===1))return null;
      return (url,init)=>reply('app',init);
    }};
    const sources=storageProofSources(pool,{internalToken:()=>''},f.env,(url,init)=>
      reply(init.headers.authorization==='Bearer B'?'reserve':'user',init));
    const live=makeRollover({env:f.env,admin:f.admin,...sources,probePause:async ms=>waits.push(ms),
      control:b=>{ops.push(b.op);return f.control(b);},credential:role=>{
        if(role==='logs')routed++;
        return f.admin;
      }});
    const ok=['all writable','reserve missing push','App recovers'].includes(mode);
    assert.equal(await live.rotate(source),ok);
    assert.equal(routed,0);assert.deepEqual(f.creates,['art-3']);
    assert.equal(f.vars.get('LOG_KEEP_REPO'),ok?next:source);
    assert.equal(ops.includes('fail'),!ok);assert.equal(ops.includes('commit'),ok);
    assert.equal(!!live.stats().error,!ok);
    assert.deepEqual(waits,mode==='App unavailable'?[500,1000,2000]:mode==='App recovers'?[500]:[]);
    const one=['app GET','app POST','user GET'];
    if(mode!=='user denied')one.push('reserve GET');
    if(mode==='reserve missing push')one.push('reserve POST');
    const rounds=mode==='App unavailable'?0:ok || mode==='reserve denied on recheck'?2:1;
    assert.deepEqual(calls.map(([who,method])=>who+' '+method),Array(rounds).fill(one).flat());
    assert.equal(new Set(calls.map(c=>c[2])).size,rounds);
    assert.equal(pins,mode==='App unavailable'?4:mode==='App recovers'?3:rounds);
  });
}

// Exercise the hosted client factory: the ordinary pool must not choose a writer here.
async function routedCheck({route='auto',role='logs',fixed=false,noApp=false,off=false,failAt,reason,late=false}) {
  const marker='fixture-private-value';
  const f=fixture({...appEnv,MCP_GH_PAT:'user-'+marker,RESERVE_PAT:'reserve-'+marker,
    GH_APP_PRIVATE_KEY:noApp?'':marker,TOKEN_RESERVE_SWITCH_AT:off?'off':'10',
    ...(role==='audit'?{AUDIT_LOG_REPO:source,LOG_KEEP_REPO:'me/other'}:{}),
    ...(fixed?{AUDIT_LOG_TOKEN:'audit-'+marker}:{})});
  if(role==='audit')f.vars.set('AUDIT_LOG_REPO',source);
  const ops=[],lines=[],calls=[],signals=[];
  const answer=(kind,init)=>{
    calls.push(kind+' '+init.method);signals.push(init.signal);
    const data={...f.repos.get(next),message:marker};
    const fail=kind===failAt && (!late || ops.includes('plan'));
    if(fail) {
      if(reason==='not answering')throw Error('Bearer '+marker);
      if(reason==='rate limited')return Response.json({message:marker},{status:403,headers:{'x-ratelimit-remaining':'0'}});
      if(reason==='no access')return Response.json({message:marker},{status:404});
      if(reason==='repo not private')data.private=false;
      if(reason==='no write access (push=false)')data.permissions={push:false};
      if(reason==='wrong probe result')delete data.permissions;
    }
    if(init.method==='POST')return Response.json({sha:fail?marker:'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'},{status:201});
    return Response.json(data);
  };
  const pool={pinStorageApp:()=>{calls.push('pin');return (_,init)=>answer('App',init);}};
  const sources=storageProofSources(pool,{internalToken:()=>role==='audit'?'':`logs=${route}`},f.env,(_,init)=>{
    const token=init.headers.authorization;
    const kind=token==='Bearer '+f.env.MCP_GH_PAT?'user PAT':token==='Bearer '+f.env.RESERVE_PAT?'reserve PAT':
      fixed && token==='Bearer '+f.env.AUDIT_LOG_TOKEN?'user PAT (audit)':'unexpected';
    return answer(kind,init);
  });
  const live=makeRollover({env:f.env,admin:f.admin,...sources,control:b=>{ops.push(b.op);return f.control(b);},
    credential:r=>{if(r===role)throw Error('pooled client used');return f.admin;},
    probePause:async()=>{},log:(...parts)=>lines.push(parts.join(' '))});
  assert.equal(await live.rotate(source),!failAt);
  assert.deepEqual(f.creates,['art-3']);
  assert.equal(f.vars.get(role==='audit'?'AUDIT_LOG_REPO':'LOG_KEEP_REPO'),failAt?source:next);
  assert.equal(ops.includes('fail'),!!failAt);assert.equal(ops.includes('commit'),!failAt);
  assert.equal(new Set(signals).size,failAt && !late?1:2);
  const alert=live.stats().error;
  assert.doesNotMatch([alert,...lines].join('\n'),/fixture-private|Bearer|user-fixture|reserve-fixture|audit-fixture/);
  if(failAt) {
    const hint=fixed || noApp || off?`; grant write access to ${next} for ${failAt}`:'';
    assert.equal(alert,`Storage rollover failed; writer check failed: ${failAt} - ${reason}${hint}`);
    const errors=lines.filter(line=>line.includes('failed='));
    assert.equal(errors.length,1);assert.match(errors[0],/^storage writer check duration_ms=\d+ retries=\d+ failed=/);
    assert.ok(errors[0].endsWith(`failed=${failAt}:${reason}`));
  } else assert.equal(alert,null);
  return calls;
}
for(const kind of ['App','user PAT','reserve PAT']) {
  for(const reason of ['no access','rate limited','not answering','wrong probe result','repo not private'])
    test(`auto writer alert: ${kind} - ${reason}`,()=>routedCheck({failAt:kind,reason}));
}
for(const [name,options,order] of [
  ['auto',{},['user PAT GET','pin','App GET','App POST','reserve PAT GET']],
  ['audit defaults to auto',{role:'audit'},['user PAT GET','pin','App GET','App POST','reserve PAT GET']],
  ['reserve',{route:'reserve'},['pin','App GET','App POST','user PAT GET','reserve PAT GET']],
  ['user',{route:'user'},['user PAT GET','pin','App GET','App POST','reserve PAT GET']],
  ['fixed audit',{role:'audit',fixed:true},['user PAT (audit) GET']],
  ['auto without App',{noApp:true},['user PAT GET','reserve PAT GET']],
  ['reserve without App',{route:'reserve',noApp:true},['user PAT GET','reserve PAT GET']],
  ['reserves off',{off:true},['user PAT GET']]
])test(`writer order at selection and publication: ${name}`,async()=>{
  assert.deepEqual(await routedCheck(options),[...order,...order]);
});
test('reserve PAT denied on final check names push=false',()=>routedCheck({route:'reserve',late:true,
  failAt:'reserve PAT',reason:'no write access (push=false)'}));
test('fixed audit denial names the dedicated writer',()=>routedCheck({role:'audit',fixed:true,
  failAt:'user PAT (audit)',reason:'no access'}));
test('default audit route requires the App even with writable PATs',()=>routedCheck({role:'audit',failAt:'App',reason:'no access'}));

for(const kind of ['App','reserve PAT'])test(`user route checks fallback ${kind}`,()=>
  routedCheck({route:'user',failAt:kind,reason:'no access'}));

for(const mode of ['rule','resolved','none','denied','only unavailable','unsafe label','main rule']) {
  test(`auto successor routing: ${mode}`,async()=>{
    const f=fixture({INTERNAL_TOKEN:'logs=auto',MCP_GH_PAT:'primary-fixture'});
    const calls=[],lookups=[],lines=[];
    const selected={name:mode==='unsafe label'?'ghp_fixture':'archive',token:'extra-fixture-value'};
    const extras={
      internalToken:()=>f.env.INTERNAL_TOKEN,
      ruleFor:(owner,repo)=>owner==='me' && repo==='art-3' && ['rule','only unavailable','main rule'].includes(mode)?
        {owner,repo,token:mode==='main rule'?'main':'archive',only:true}:null,
      useNamed:({owner,repo,write})=>{
        lookups.push(['rule',owner,repo,write]);
        return mode==='only unavailable'?{problem:selected.token}:selected;
      },
      resolve:async({owner,repo,write,noPrimary})=>{
        lookups.push(['resolve',owner,repo,write,noPrimary]);
        return mode==='none'?null:selected;
      }
    };
    const pool=makeTokenPool({primary:f.env.MCP_GH_PAT,env:f.env,extras});
    const sources=storageProofSources(pool,extras,f.env,async(url,init)=>{
      const extra=init.headers.authorization==='Bearer '+selected.token;
      calls.push((extra?'extra':'user')+' '+init.method);
      if(init.method==='POST')return Response.json({sha:'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'},{status:201});
      const permissions=!extra?{push:true}:mode==='denied'||mode==='unsafe label'?{push:false}:{};
      return Response.json({...f.repos.get(next),permissions});
    });
    const live=makeRollover({env:f.env,admin:f.admin,control:f.control,credential:()=>f.admin,...sources,
      log:(...parts)=>lines.push(parts.join(' '))});
    const ok=['rule','resolved','none','main rule'].includes(mode);
    assert.equal(await live.rotate(source),ok);
    assert.equal(f.vars.get('LOG_KEEP_REPO'),ok?next:source);
    const once=['user GET'];
    if(!['none','main rule','only unavailable'].includes(mode))once.push('extra GET');
    if(['rule','resolved'].includes(mode))once.push('extra POST');
    assert.deepEqual(calls,ok?[...once,...once]:once);
    const lookup=['rule','only unavailable'].includes(mode)?['rule','me','art-3',true]:['resolve','me','art-3',true,false];
    assert.deepEqual(lookups,mode==='main rule'?[]:ok?[lookup,lookup]:[lookup]);
    if(!ok){
      const label=mode==='unsafe label'?'extra token':'extra token archive';
      assert.ok(live.stats().error.includes(label+' - no '));
      assert.ok(lines.some(line=>line.includes('failed='+label+':')));
    }
    assert.doesNotMatch([live.stats().error,...lines].join(' '),/ghp_|extra-fixture|primary-fixture/);
  });
}

for(const mode of ['admin','role','404','not private','App configured'])test(`existing PAT candidate: ${mode}`,async()=>{
  const app=mode==='App configured',f=fixture(app?{...appEnv,INTERNAL_TOKEN:'logs=user'}:{});
  const existing='me/art-2';
  f.repos.set(existing,{...f.repos.get(source),full_name:existing,size:1,permissions:{push:mode!=='admin'}});
  const userPat=async(method,url)=>{
    if(!url.endsWith('art-2'))return f.admin(method,url);
    if(mode==='404')return {status:404};
    return {status:200,data:{...f.repos.get(existing),private:mode!=='not private',permissions:{push:false}}};
  };
  const live=makeRollover({env:f.env,admin:f.admin,control:f.control,credential:()=>f.admin,userPat});
  assert.equal(await live.rotate(source),!app);
  assert.deepEqual(f.creates,app?[]:['art-3']);
  assert.equal(f.vars.get('LOG_KEEP_REPO'),app?source:next);
  if(app)assert.match(live.stats().error,/user PAT - no write access/);
});

for(const denied of [true,false])test(`drill uses only its pinned PAT and one candidate: denied=${denied}`,async()=>{
  const f=fixture({...appEnv,STORAGE_DRILL_REPO:source,RESERVE_PAT:'unused'}),calls=[];
  f.vars.set('STORAGE_DRILL_REPO',source);
  const existing='me/art-2';
  f.repos.set(existing,{...f.repos.get(source),size:1,full_name:existing});
  const writer=async(method,url)=>{calls.push(url);return {status:200,credentialKind:'pat',
    data:{...f.repos.get(existing),permissions:{push:!denied}}};};
  const unused=()=>{calls.push('unexpected');throw Error('not pinned');};
  const live=makeRollover({env:f.env,control:f.control,admin:f.admin,drill:true,credential:()=>writer,
    pinApp:unused,userPat:unused,reservePat:unused,extraWriter:unused});
  assert.equal(await live.rotate(source),!denied);
  assert.deepEqual(calls,Array(denied?1:2).fill('/repos/'+existing));
  assert.deepEqual(f.creates,[]);assert.equal(f.vars.get('STORAGE_DRILL_REPO'),denied?source:existing);
  assert.equal(f.vars.get('LOG_KEEP_REPO'),source);
});

test('null installation pin names exhausted App quota after retries',async()=>{
  const f=fixture(appEnv),waits=[],lines=[];
  const sources=storageProofSources({pinStorageApp:()=>null,storageAppLimited:()=>true},{internalToken:()=>''},f.env);
  const live=makeRollover({env:f.env,admin:f.admin,control:f.control,credential:()=>f.admin,...sources,
    probePause:async ms=>waits.push(ms),log:(...parts)=>lines.push(parts.join(' '))});
  assert.equal(await live.rotate(source),false);assert.deepEqual(waits,[500,1000,2000]);
  assert.match(live.stats().error,/App - rate limited$/);assert.match(lines.at(-1),/retries=3 failed=App:rate limited$/);
});

test('writer deadline attributes timeout to the active writer without exception text',async t=>{
  const f=fixture(),lines=[],controller=new AbortController(),timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>ms===6500?controller.signal:timeout(ms));
  const live=makeRollover({env:f.env,control:f.control,admin:f.admin,credential:()=>f.admin,
    userPat:async()=>{controller.abort(Error('private-fixture'));return {status:200,data:f.repos.get(next)};},
    log:(...parts)=>lines.push(parts.join(' '))});
  assert.equal(await live.rotate(source),false);
  assert.match(live.stats().error,/user PAT - not answering within 6\.5 s; retrying me\/art-3 next cycle$/);
  assert.match(lines.at(-1),/failed=user PAT:not answering within 6\.5 s$/);
  assert.doesNotMatch([...lines,live.stats().error].join(' '),/private-fixture/);
});

for(const [token,limited] of [['main',true],['reserve',true],['reserve',false],['archive',true],['archive',false],['app:team',true]]) {
  test(`only rule ${token}: ${limited?'quota exhausted':'unavailable'}`,async()=>{
    const f=fixture({INTERNAL_TOKEN:'logs=auto',MCP_GH_PAT:'primary-fixture'}),lines=[];
    if(token==='reserve' && limited)f.env.RESERVE_PAT='reserve-fixture';
    const extras={internalToken:()=>f.env.INTERNAL_TOKEN,ruleFor:()=>({repo:next,token,only:true}),
      useNamed:()=>({problem:'private-fixture',rateLimited:limited})};
    const pool=makeTokenPool({primary:f.env.MCP_GH_PAT,reservePat:f.env.RESERVE_PAT,extras,env:f.env});
    if(limited && ['main','reserve'].includes(token))
      pool.observe(token==='main'?'primary':'reserve_pat',{'x-ratelimit-remaining':'0'},403,'');
    const sources=storageProofSources(pool,extras,f.env,async()=>Response.json(f.repos.get(next)));
    const live=makeRollover({env:f.env,admin:f.admin,control:f.control,credential:()=>f.admin,...sources,
      log:(...parts)=>lines.push(parts.join(' '))});
    assert.equal(await live.rotate(source),false);
    const kind=(['main','reserve'].includes(token)?'repository rule ':'extra token ')+token;
    const reason=limited?'rate limited':'no access';
    const hint=limited?`wait for quota reset; retrying ${next} next cycle`:`grant write access to ${next} for ${kind}`;
    assert.equal(live.stats().error,`Storage rollover failed; writer check failed: ${kind} - ${reason}; ${hint}`);
    assert.ok(lines.at(-1).endsWith(`failed=${kind}:${reason}`));
    assert.doesNotMatch(lines.join(' '),/fixture/);
    assert.equal(f.vars.get('LOG_KEEP_REPO'),source);assert.deepEqual(f.creates,['art-3']);
  });
}

for(const app of [false,true])for(const mode of ['deployment push','deployment blob','role name']) {
  test(`${mode} mismatch: ${app?'App group aborts':'PAT skips only existing candidates'}`,async()=>{
    const f=fixture(app?{...appEnv,INTERNAL_TOKEN:'logs=user'}:{});
    const existing='me/art-2',nameMismatch=mode==='role name';
    if(nameMismatch)f.repos.set(existing,{...f.repos.get(source),full_name:existing,size:1});
    const admin=async(method,url,body,opts)=>{
      if(url===`/repos/${next}/git/blobs`)return {status:201,data:{sha:'wrong'}};
      const r=await f.admin(method,url,body,opts);
      if(!nameMismatch && url===`/repos/${next}` && r.data)
        return {data:{...r.data,permissions:mode==='deployment push'?{push:false}:{}}};
      return r;
    };
    const userPat=async(method,url)=>url===`/repos/${existing}`?
      {data:{...f.repos.get(existing),full_name:'me/different'}}:f.admin(method,url);
    const live=makeRollover({env:f.env,admin,control:f.control,credential:()=>f.admin,userPat,probePause:async()=>{}});
    const ok=nameMismatch && !app;
    assert.equal(await live.rotate(source),ok);
    assert.deepEqual(f.creates,nameMismatch && app?[]:['art-3']);
    assert.equal(f.vars.get('LOG_KEEP_REPO'),ok?next:source);
    if(!ok)assert.match(live.stats().error,/user PAT - (wrong probe result|no write access)/);
    else assert.equal(live.stats().error,null);
  });
}

test('a role PAT name mismatch on a newly created repo still aborts',async()=>{
  const f=fixture();
  const live=makeRollover({env:f.env,admin:f.admin,control:f.control,credential:()=>f.admin,
    userPat:async()=>({data:{...f.repos.get(next),full_name:'me/different'}})});
  assert.equal(await live.rotate(source),false);assert.deepEqual(f.creates,['art-3']);
  assert.match(live.stats().error,/user PAT - wrong probe result/);
  assert.equal(f.vars.get('LOG_KEEP_REPO'),source);
});

test('new PAT denial stops immediately, retry adopts same ID',async()=>{
  const marker='private-fixture-value',lines=[],ids=[],deletes=[];
  const f=fixture({GITHUB_REPOSITORY_ID:'123',MCP_GH_PAT:marker});
  let granted=false;
  const admin=async(method,url,body,opts)=>{
    if(method==='DELETE')deletes.push(url);
    const response=await f.admin(method,url,body,opts);
    if(method==='GET' && url==='/repos/'+next && response.data){
      ids.push(response.data.id);
      return {data:{...response.data,message:marker,permissions:{push:granted}}};
    }
    return response;
  };
  const runner=()=>makeRollover({env:f.env,admin,control:f.control,credential:()=>admin,log:(...p)=>lines.push(p.join(' '))});
  const first=runner();
  assert.equal(await first.rotate(source),false);assert.deepEqual(f.creates,['art-3']);
  assert.equal(f.vars.get('LOG_KEEP_REPO'),source);
  assert.equal(first.stats().error,'Storage rollover failed; writer check failed: user PAT - no write access (push=false); grant write access to me/art-3 for user PAT');
  assert.ok(![first.stats().error,...lines].join(' ').includes(marker));
  assert.equal(f.repos.get(next).description,'github-mcp rollover / deployment 123');
  const id=f.repos.get(next).id;f.creates.length=0;ids.length=0;
  f.repos.delete('me/art-2'); // even a new gap must not displace a pending retry
  assert.equal(await runner().rotate(source),false);assert.deepEqual(f.creates,[]);
  granted=true;
  const retry=runner();assert.equal(await retry.rotate(source),true);
  assert.deepEqual(f.creates,[]);assert.deepEqual(deletes,[]);
  assert.ok(ids.length>=3 && ids.every(value=>value===id));
  assert.equal(f.vars.get('LOG_KEEP_REPO'),next);assert.equal(retry.stats().error,null);
});

test('one creation per attempt still allows inspection of later existing candidates',async()=>{
  const f=fixture(),later='me/art-10';
  f.repos.set(later,{...f.repos.get(source),full_name:later,size:1});
  const admin=async(...args)=>{
    const r=await f.admin(...args);
    if(r.status===201)r.data.size=65;
    return r;
  };
  const live=makeRollover({env:f.env,control:f.control,admin,credential:()=>admin});
  assert.equal(await live.rotate(source),true);assert.deepEqual(f.creates,['art-3']);
  assert.equal(f.vars.get('LOG_KEEP_REPO'),later);
});

async function remember(f) {
  const first=makeRollover({env:f.env,control:f.control,admin:f.admin,credential:()=>f.admin,
    userPat:async()=>({data:{...f.repos.get(next),permissions:{push:false}}})});
  assert.equal(await first.rotate(source),false);assert.deepEqual(f.creates,['art-3']);
  return f.repos.get(next);
}
for(const [change,reason] of Object.entries({id:'repository ID changed',renamed:'name changed',tag:'deployment tag changed',
  public:'not private',archived:'archived',disabled:'disabled',size:'larger than 64 KiB',contents:'expected only a README',missing:'missing'})) {
  test(`invalid retry ${change}: drop under lease and recover in the same cycle`,async()=>{
    const f=fixture(),repo=await remember(f),lines=[],ops=[],writes=[];
    if(change==='id')repo.id+=100;
    if(change==='renamed'){repo.full_name='me/art-4';f.repos.set(repo.full_name,repo);}
    if(change==='tag')repo.description='other';
    if(change==='public')repo.private=false;
    if(change==='archived')repo.archived=true;
    if(change==='disabled')repo.disabled=true;
    if(change==='size')repo.size=65;
    if(change==='missing')f.repos.delete(next);
    const before=structuredClone(repo);
    const admin=async(method,url,...rest)=>{
      if(method!=='GET' && (url.startsWith('/repos/'+next)||url.startsWith('/repos/'+repo.full_name)))writes.push(url);
      if(change==='contents' && url===`/repos/${next}/contents`)return {data:[{type:'file',name:'README.md'},{type:'file',name:'other'}]};
      return f.admin(method,url,...rest);
    };
    const live=makeRollover({env:f.env,admin,control:b=>{ops.push(b.op);return f.control(b);},credential:()=>admin,log:line=>lines.push(line)});
    assert.equal(await live.rotate(source),true);
    const target=change==='renamed'?'art-5':'art-4';
    assert.deepEqual(f.creates,['art-3',target]);assert.deepEqual(writes,[]);assert.deepEqual(repo,before);
    assert.equal(f.vars.get('LOG_KEEP_REPO'),'me/'+target);
    assert.ok(ops.includes('dropWriterRetry') && ops.indexOf('dropWriterRetry')<ops.indexOf('plan'));
    assert.ok(lines.includes(`previous successor ${next} dropped: ${reason}`));
    const state=await f.control({op:'read'});
    assert.equal((await f.control({op:'claim',source,revision:state.revision})).writerRetry,undefined);
  });
}

test('drop survives a failed replacement and the next attempt selects normally',async()=>{
  const f=fixture(),repo=await remember(f);repo.archived=true;
  const admin=async(method,url,...rest)=>{
    if(url==='/orgs/me/repos')throw Error('offline');
    return f.admin(method,url,...rest);
  };
  const live=makeRollover({env:f.env,admin,control:f.control,credential:()=>admin});
  assert.equal(await live.rotate(source),false);
  assert.match(live.stats().error,/previous successor me\/art-3 dropped: archived/);
  const state=await f.control({op:'read'}),claim=await f.control({op:'claim',source,revision:state.revision});
  assert.equal(claim.writerRetry,undefined);await f.control({op:'fail',lease:claim.lease,source});
  assert.equal(await f.runner().rotate(source),true);assert.equal(f.vars.get('LOG_KEEP_REPO'),'me/art-4');
});

for(const [reason,hint] of [['no access','grant write access to me/art-3 for user PAT'],
  ['rate limited','wait for quota reset; retrying me/art-3 next cycle'],['not answering','retrying me/art-3 next cycle'],
  ['repo not private','check the repository me/art-3'],['wrong probe result','check the repository me/art-3']]) {
  test(`writer ${reason}: preserve retry and give specific guidance`,async()=>{
    const f=fixture(),repo=await remember(f),ops=[];
    const userPat=async()=>{
      if(reason==='no access')return {status:403};
      if(reason==='rate limited')return {status:429};
      if(reason==='not answering')throw Error('private-fixture');
      if(reason==='repo not private')return {data:{...repo,private:false}};
      return {data:{...repo,full_name:'me/other'}};
    };
    const live=makeRollover({env:f.env,admin:f.admin,control:b=>{ops.push(b.op);return f.control(b);},credential:()=>f.admin,userPat});
    assert.equal(await live.rotate(source),false);assert.ok(!ops.includes('dropWriterRetry'));
    assert.equal(live.stats().error,`Storage rollover failed; writer check failed: user PAT - ${reason}; ${hint}`);
    assert.equal(f.vars.get('LOG_KEEP_REPO'),source);f.repos.delete('me/art-2');
    assert.equal(await f.runner().rotate(source),true);assert.equal(f.vars.get('LOG_KEEP_REPO'),next);
    assert.deepEqual(f.creates,['art-3']);
  });
}

function auditSuccessor(branch='records/weekly') {
  const f=fixture({AUDIT_LOG_REPO:source,AUDIT_LOG_BRANCH:branch,AUDIT_LOG_TOKEN:'fixture',LOG_KEEP_REPO:'me/other'});
  f.vars.set('AUDIT_LOG_REPO',source);
  const sha='a'.repeat(40),calls=[],ops=[],posts=[];
  const writer=async(method,url,body)=>{
    calls.push(`${method} ${url}`);
    if(url.endsWith('/branches/main'))return {status:200,data:{name:'main',commit:{sha}}};
    if(url.endsWith('/branches/'+encodeURIComponent(branch))){
      if(!f.head)return {status:404};
      ops.push('verified');
      return {status:200,data:{name:branch,commit:{sha:f.head}}};
    }
    if(url.endsWith('/git/refs')){
      posts.push({method,url,body});ops.push('create branch');
      if(f.creationFailure)return f.creationFailure();
      if(f.deny)throw Object.assign(Error('private-fixture'),{status:403});
      f.head=f.badRead?'b'.repeat(40):body.sha;
      return {status:201};
    }
    return f.admin(method,url,body);
  };
  const make=()=>makeRollover({env:f.env,admin:f.admin,control:b=>{ops.push(b.op);return f.control(b);},
    credential:role=>role==='audit'?writer:f.admin,log:(...parts)=>f.events.push(parts.join(' '))});
  return Object.assign(f,{make,sha,calls,ops,posts});
}
test('audit role creates the configured branch from the default head and verifies it before plan',async()=>{
  const f=auditSuccessor();
  assert.equal(await f.make().rotate(source),true);
  assert.deepEqual(f.posts,[{method:'POST',url:`/repos/${next}/git/refs`,body:{ref:'refs/heads/records/weekly',sha:f.sha}}]);
  assert.ok(f.ops.indexOf('create branch')<f.ops.indexOf('verified'));
  assert.ok(f.ops.indexOf('verified')<f.ops.indexOf('plan'));
  assert.ok(f.ops.lastIndexOf('verified')>f.ops.indexOf('plan'));
  assert.equal(f.vars.get('AUDIT_LOG_REPO'),next);
});
for(const configured of ['', 'records/weekly'])test(`audit history pins ${configured||'source default'} across handover`,async()=>{
  const f=auditSuccessor(configured),live=f.make();
  f.repos.get(source).default_branch='Previous/Default';
  f.vars.set('AUDIT_LOG_REPOS_OLD','Me/Older@Logs/x@v2,me/legacy');
  assert.equal(await live.rotate(source),true);
  const branch=configured||'Previous/Default';
  assert.equal(f.vars.get('AUDIT_LOG_REPOS_OLD'),`${source}@${branch},Me/Older@Logs/x@v2,me/legacy`);
  const expected={repo:next,old:[source,'Me/Older','me/legacy'],oldBranches:{[source]:branch,'me/older':'Logs/x@v2'}};
  assert.deepEqual(await live.resolve('audit'),expected);
  assert.deepEqual(await f.make().resolve('audit'),expected);
  assert.deepEqual(registry(Object.fromEntries(f.vars)).audit,expected);
});
test('audit creation denial reports no access before plan and retries the same successor',async()=>{
  const f=auditSuccessor();f.deny=true;
  const first=f.make();assert.equal(await first.rotate(source),false);
  assert.match(first.stats().error,/no access; grant write access to me\/art-3 for user PAT \(audit\)/);
  assert.doesNotMatch(first.stats().error,/missing branch|private-fixture/);
  assert.ok(!f.ops.includes('plan'));assert.equal(f.vars.get('AUDIT_LOG_REPO'),source);
  const id=f.repos.get(next).id;f.deny=false;
  assert.equal(await f.make().rotate(source),true);
  assert.equal(f.repos.get(next).id,id);assert.deepEqual(f.creates,['art-3']);assert.equal(f.posts.length,2);
});
test('audit read-back mismatch aborts; matching branch on retry needs no second POST',async()=>{
  const f=auditSuccessor();f.badRead=true;
  const live=f.make();assert.equal(await live.rotate(source),false);
  assert.match(live.stats().error,/missing branch records\/weekly/);assert.ok(!f.ops.includes('plan'));
  f.head=f.sha;assert.equal(await f.make().rotate(source),true);
  assert.equal(f.posts.length,1);assert.deepEqual(f.creates,['art-3']);
});
test('audit never provisions an unrelated existing repository or the default branch',async()=>{
  const existing=auditSuccessor();existing.repos.set(next,{...existing.repos.get(source),full_name:next,size:1});
  const live=existing.make();assert.equal(await live.rotate(source),true);
  assert.ok(existing.events.includes('me/art-3 skipped: missing branch records/weekly'));
  assert.equal(live.stats().error,null);assert.deepEqual(existing.creates,['art-4']);
  assert.equal(existing.vars.get('AUDIT_LOG_REPO'),'me/art-4');
  assert.deepEqual(existing.posts.map(p=>p.url),['/repos/me/art-4/git/refs']);
  const normal=auditSuccessor('main');assert.equal(await normal.make().rotate(source),true);
  assert.ok(!normal.calls.some(call=>call.includes('/branches/')));assert.deepEqual(normal.posts,[]);
});
for(const lost of [false,true])test(`marker failure after commit only retries marker (lost acknowledgement=${lost})`,async t=>{
  const f=fixture(),ops=[],markers=[],timers=[],lines=[];f.lose=lost;
  const real=globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...rest)=>{
    if(ms!==30000)return real(fn,ms,...rest);
    timers.push(fn);return {unref(){}};
  });
  const live=makeRollover({env:f.env,admin:f.admin,control:b=>{ops.push(b.op);return f.control(b);},credential:()=>f.admin,
    log:line=>lines.push(line),notify:result=>f.events.push(result),
    writeMarker:()=>{markers.push('write');if(markers.length<3)throw Error('private-fixture');}});
  assert.equal(await live.rotate(source),true);
  assert.equal(live.current().logs.repo,next);assert.equal(live.stats().last.ok,true);assert.equal(live.stats().error,null);
  assert.equal(live.stats().status,'committed, handover pending');assert.equal(live.stats().handoverPending,true);
  assert.ok(lines.includes('storage rollover: committed, handover pending'));assert.doesNotMatch(lines.join(' '),/private-fixture/);
  assert.equal(ops.filter(op=>op==='commit').length,1);assert.ok(!ops.includes('fail'));
  const before=[...ops],variables=[...f.vars];
  await timers.shift()();assert.equal(live.stats().handoverPending,true);
  await timers.shift()();assert.ok(!live.stats().handoverPending);assert.equal(timers.length,0);
  assert.deepEqual(f.events,['rotated']);assert.deepEqual(markers,['write','write','write']);assert.deepEqual(ops,before);
  assert.deepEqual([...f.vars],variables);assert.deepEqual(f.creates,['art-3']);
});

for(const [name,reply,reason,hint] of [
  ['quota',()=>({status:403,data:{message:'secondary rate limit private-fixture'}}),'rate limited','wait for quota reset; retrying me/art-3 next cycle'],
  ['429',()=>{throw Object.assign(Error('private-fixture'),{status:429});},'rate limited','wait for quota reset; retrying me/art-3 next cycle'],
  ['timeout',()=>{throw Object.assign(Error('private-fixture'),{name:'TimeoutError'});},'not answering within 6.5 s','retrying me/art-3 next cycle'],
  ['service failure',()=>({status:503}),'not answering','retrying me/art-3 next cycle'],
  ['permission',()=>({status:403}),'no access','grant write access to me/art-3 for user PAT (audit)'],
  ['missing ref',()=>({status:404}),'missing branch records/weekly','check the repository me/art-3'],
  ['invalid ref',()=>{throw Object.assign(Error('private-fixture'),{status:422});},'missing branch records/weekly','check the repository me/art-3']
])test(`audit branch POST ${name}: correct reason, hint and remembered retry`,async()=>{
  const f=auditSuccessor();f.creationFailure=reply;
  for(let i=0;i<2;i++){
    const live=f.make();assert.equal(await live.rotate(source),false);
    assert.equal(live.stats().error,`Storage rollover failed; writer check failed: user PAT (audit) - ${reason}; ${hint}`);
    assert.equal(f.vars.get('AUDIT_LOG_REPO'),source);assert.ok(!f.ops.includes('plan'));
    assert.deepEqual(f.creates,['art-3']);assert.doesNotMatch(f.events.join(' '),/private-fixture|skipped:/);
  }
  f.creationFailure=null;assert.equal(await f.make().rotate(source),true);
  assert.deepEqual(f.creates,['art-3']);assert.equal(f.vars.get('AUDIT_LOG_REPO'),next);
});
test('PAT missing branch exhaustion reports the last skipped repository without creating refs',async()=>{
  const f=auditSuccessor();
  for(let n=2;n<=21;n++){
    const full='me/art-'+n;f.repos.set(full,{...f.repos.get(source),full_name:full,size:1});
  }
  const live=f.make();assert.equal(await live.rotate(source),false);
  assert.match(live.stats().error,/me\/art-21 skipped: missing branch records\/weekly/);
  assert.equal(f.events.filter(line=>line.includes(' skipped: missing branch ')).length,20);
  assert.deepEqual(f.posts,[]);assert.deepEqual(f.creates,[]);
});
test('App group still aborts on an ordinary existing candidate missing the audit branch',async()=>{
  const f=auditSuccessor();Object.assign(f.env,appEnv,{AUDIT_LOG_TOKEN:'',INTERNAL_TOKEN:'audit=user'});
  f.repos.set(next,{...f.repos.get(source),full_name:next,size:1});
  const live=f.make();assert.equal(await live.rotate(source),false);
  assert.match(live.stats().error,/missing branch records\/weekly/);
  assert.deepEqual(f.posts,[]);assert.deepEqual(f.creates,[]);assert.ok(!f.ops.includes('plan'));
});
