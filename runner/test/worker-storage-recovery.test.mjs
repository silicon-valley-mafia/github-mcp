import test from 'node:test';
import assert from 'node:assert/strict';
import {coordinate,registry,validPlan} from '../../worker/src/storage-roles.js';
import {reconcile,lateFailure,withOwner} from '../../worker/src/storage-recovery.js';
import {backstopAlerts} from '../../worker/src/admin.js';
import worker,{storageMessage} from '../../worker/src/index.js';
test('completion reports a refresh, not a local marker write',()=>{
  assert.equal(storageMessage('commit'),'Storage rollover completed; refresh sent');
  assert.match(storageMessage('fail',true),/lease expiry; refresh sent/);
});
const source='o/logs-1',next='o/logs-2';
const plan={source,next,before:{logs:{repo:source,old:[]}},after:{logs:{repo:next,old:[source]}},
  vars:{LOG_KEEP_REPO:source,LOG_KEEP_REPO_OLD:null},changes:{LOG_KEEP_REPO_OLD:source,LOG_KEEP_REPO:next}};
async function fixture(values={}){
  let state,now=1;
  const storage={transaction:fn=>fn({get:()=>structuredClone(state),put:(_,s)=>{state=structuredClone(s);}})};
  const command=b=>coordinate(storage,b,now);
  const events=[],writes=[];
  const io={command,event:text=>events.push(text),refresh:()=>events.push('refresh'),read:()=>({values:{...values}}),
    write:(k,v)=>{writes.push(k);if(v)values[k]=v;else delete values[k];return 'ok';}};
  const {lease}=await command({op:'claim',revision:0,source});
  return {command,events,writes,io,lease,state:()=>state,expire:(ms=120001)=>{now+=ms;},stage:()=>command({op:'plan',lease,plan})};
}
for(const [label,values,ok,count] of [['after',plan.changes,true,0],['before',plan.vars,false,0],['mixed',{LOG_KEEP_REPO:'o/third',LOG_KEEP_REPO_OLD:source},false,2]])test('recovery: '+label,async()=>{
  const f=await fixture({...values});await f.stage();f.expire();
  assert.ok((await reconcile(f.io)).ok);assert.equal(f.state().last.ok,ok);assert.equal(f.state().plan,undefined);
  assert.equal(f.writes.length,count);assert.equal(f.events.length,2);assert.equal(f.state().revision,1);
  if(!ok)assert.deepEqual(f.state().orphans.logs,[next]);
});
test('active and replaced recovery leases cannot overlap or publish stale results',async()=>{
  const f=await fixture();await f.stage();assert.ok((await reconcile(f.io)).error);f.expire();
  f.io.read=async()=>{f.expire();assert.ok((await f.command({op:'recover',revision:0})).lease);return {values:{}};};
  assert.ok((await reconcile(f.io)).error);assert.deepEqual(f.writes,[]);assert.ok(f.state().plan);
  assert.ok((await f.command({op:'commit',lease:f.lease})).stale);
});
test('clear requires blocked recovery, exact typed source and current revision; retains both read locations',async()=>{
  const f=await fixture();await f.stage();f.expire();const req={action:'clear',confirm:'CLEAR '+source,revision:0};
  assert.ok((await reconcile(f.io,req)).error);f.io.read=()=>({error:'offline'});
  assert.ok((await reconcile(f.io)).error);assert.ok((await reconcile(f.io,{...req,confirm:'yes'})).error);
  const {lease}=await f.command({op:'manual'});assert.ok(lease);await f.command({op:'unlock',lease,saved:'LOG_KEEP_REPO'});
  assert.ok((await reconcile(f.io,req)).error);assert.ok((await reconcile(f.io,{...req,revision:1})).ok);
  assert.deepEqual(f.state().orphans.logs,[source,next]);assert.deepEqual(f.state().moves,[]);assert.deepEqual(f.writes,[]);
});
for(const mode of ['same','changed','race','offline'])test('late report: '+mode,async()=>{
  const f=await fixture();f.expire();const writerRetry={repo:next,id:42};
  const b={op:'fail',lease:f.lease,source,failedRoles:['logs'],writerRetry,rolledBack:true};
  assert.ok((await f.command(b)).stale);
  const fresh=await f.command({op:'claim',revision:0,source});
  const answer=await lateFailure(f.command,{},b,async()=>{
    if(mode==='race'){await f.command({op:'plan',plan,lease:fresh.lease});await f.command({op:'commit',lease:fresh.lease});}
    if(mode==='offline')throw Error('offline');return {values:{LOG_KEEP_REPO:mode==='changed'?next:source}};
  });
  assert.ok(answer.late);assert.equal(answer.last.ok,mode==='race');assert.equal(f.state().lastLateFailure.ok,false);assert.equal(answer.lease,undefined);
  assert.equal(f.state().moves.length,mode==='race'?1:0);if(mode!=='race')assert.equal(f.state().lease,fresh.lease);
  assert.deepEqual(f.state().writerRetries?.[source],mode==='same'?writerRetry:undefined);
});
test('malformed snapshots and unknown keys do not persist',async()=>{
  const f=await fixture();assert.ok(validPlan(plan));
  for(const field of Object.keys(plan))for(const value of [null,[],{},42]){
    const result=await f.command({op:'plan',lease:f.lease,plan:{...plan,[field]:value}});assert.ok(result.error);assert.ok(!f.state().plan);
  }
  assert.equal(validPlan({...plan,changes:{...plan.changes,OTHER:'x'}}),false);
});
test('runner storage: bad JSON, invalid plan and admin-only operations give 400',async()=>{
  const env={RUNNER_KEY:'fixture-runner-00000000',WAKE_LOCK:{}};
  for(const body of ['{','null','[]','{}','{"op":3}','{"op":"clear"}','{"op":"plan","plan":{}}']){
    const r=await worker.fetch(new Request('https://worker.test/runner/storage',{method:'POST',headers:{'x-runner-key':env.RUNNER_KEY},body}),env,{waitUntil(){}});
    assert.equal(r.status,400);assert.match((await r.json()).error,/storage/i);
  }
});
test('first artifacts change remembers deployment default even without owner variables',()=>{
  const values=withOwner({GH_REPO:'acme/service'},{});
  assert.equal(registry(values).fetch_url.repo,'acme/github-mcp-artifacts-1');
  assert.equal(registry({...values,FETCH_URL_REPO:'acme/new'}).fetch_url.repo,'acme/new');
});
test('Status displays failure reason and UTC time after recovery too',()=>{
  assert.deepEqual(backstopAlerts(null),[]);
  for(const done of [true,false])assert.match(backstopAlerts({done,last:'dispatch 403',failed_at:'2026-12-20T10:00:00Z'})[0].text,/10:00:00Z: dispatch 403/);
});

test('blocked event and refresh repeat at one hour, immediately on reason or outcome change',async()=>{
  const f=await fixture();await f.stage();f.expire();
  f.io.read=()=>({error:'offline'});
  await reconcile(f.io);assert.equal(f.events.length,2);
  f.expire(3599999);await reconcile(f.io);assert.equal(f.events.length,2);
  f.expire(1);await reconcile(f.io);assert.equal(f.events.length,4);
  f.io.read=()=>({values:{LOG_KEEP_REPO:next}});f.io.write=()=> 'error: denied';
  await reconcile(f.io);assert.equal(f.events.length,6);assert.match(f.events[4],/restore/);
  await reconcile(f.io);assert.equal(f.events.length,6);
  f.io.read=()=>({values:plan.changes});await reconcile(f.io);
  assert.equal(f.events.length,8);assert.match(f.events[6],/committed/);
  assert.equal(f.events.filter(x=>x==='refresh').length,4);
});
for(const op of ['commit','fail'])test('late report arriving after newer '+op+' cannot replace last',async()=>{
  const f=await fixture();f.expire();const {lease}=await f.command({op:'claim',revision:0,source});
  if(op==='commit')await f.command({op:'plan',lease,plan});
  await f.command({op,lease,source});const last=f.state().last;f.expire();
  const result=await lateFailure(f.command,{}, {source,lease:f.lease},()=>{});
  assert.ok(result.late);assert.deepEqual(result.last,last);assert.ok(f.state().lastLateFailure.at>last.at);
});
test('Status uses the same Sunday key through Saturday across New Year',()=>{
  const state={week:'2026-12-27',partial:true,reason_counts:{'metadata:timeout':1}};
  for(const time of ['2026-12-27T00:00Z','2026-12-28T00:00Z','2027-01-02T23:59:59Z'])
    assert.equal(backstopAlerts(state,new Date(time)).length,1);
  assert.deepEqual(backstopAlerts(state,new Date('2027-01-03T00:00Z')),[]);
});
test('green partial shows each persistent reason count; cap remains a warning',()=>{
  const [a]=backstopAlerts({done:true,partial:true,reason_counts:{'metadata:timeout':2,'run_delete:http_403':1}});
  assert.equal(a.level,'warn');assert.match(a.text,/partial.*metadata:timeout: 2.*run_delete:http_403: 1/);
  assert.equal(backstopAlerts({done:false,result:'capped',failed_at:'2026-12-20T01:00Z',last:'weekly backstop limit reached'})[0].level,'warn');
});
