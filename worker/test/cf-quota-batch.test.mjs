import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import {cronOperation} from '../src/cron-state.js';
import {quotaTick,quotaSlot,quotaDue,quotaStatus,quotaView} from '../src/cf-quota.js';

const midnight=Date.UTC(2026,11,22),minute=60000,hour=60*minute;
const at=(h,m)=>midnight+h*hour+m*minute;
const type=(name,target)=>({name,type:{name:target}});
const metric=(name,target)=>({...type(name,target),args:[type('filter','Filter')]});
const types={
  Viewer:{fields:[type('accounts','Account')]},
  Account:{fields:[metric('durableObjectsInvocationsAdaptiveGroups','Inv'),metric('durableObjectsPeriodicGroups','Sql')]},
  Inv:{fields:[type('sum','InvSum'),type('dimensions','Dims')]},
  Sql:{fields:[type('sum','SqlSum')]},
  InvSum:{fields:[type('requests','Int')]},SqlSum:{fields:[type('rowsRead','Int'),type('rowsWritten','Int')]},
  Dims:{fields:[type('scriptName','String')]},
  Filter:{inputFields:[type('datetime_geq','Time'),type('datetime_lt','Time')]}
};
function fixture(name){
  const count={analytics:0,puts:0,kv:[],records:0},files=new Map(),db=new Map();
  const storage={get:k=>db.get(k),put:(k,v)=>{db.set(k,v);if(k==='cron:quota_status')count.records++}};
  const env={GH_REPO:`fixture/${name}`,CF_ANALYTICS_TOKEN:'sample',CF_ANALYTICS_ACCOUNT:'fixture',
    MCP_GH_PAT:'sample',STATE:{get:async()=>null,put:async k=>count.kv.push(k),delete:async k=>count.kv.push(k)},
    AUTH_GUARD:{idFromName:n=>n,get:()=>({fetch:async(_,init)=>{
      const body=JSON.parse(init.body);
      if(body.op?.startsWith('cron_'))return cronOperation({storage},body);
      if(body.op==='ev' && body.args.op==='add')return Response.json({ok:true,known:body.args.events.map(e=>e.id)});
      return Response.json({ok:true});
    }})}};
  const f={env,files,count,last:()=>db.get('cron:quota_status')};
  f.fetch=async(url,init={})=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/graphql')){
      count.analytics++;
      if(f.failure==='analytics')return new Response(null,{status:403});
      const {query,variables}=JSON.parse(init.body);
      if(f.failure==='unsupported' && query.includes('__schema'))return Response.json({errors:[{message:'introspection disabled'}]});
      const account={},data={viewer:{accounts:[account]}};
      if(query.includes('__schema'))data.__schema={queryType:{fields:[type('viewer','Viewer')]}};
      for(const [,key,t] of query.matchAll(/(t\d+):__type\(name:"(\w+)"\)/g))data[key]=types[t];
      // The unbatched reference path queries one dataset at a time.
      if(query.includes('sample:')){
        account.sample=query.includes('kvOperations')?[{dimensions:{actionType:'read'},sum:{requests:3}}]:
          query.includes('durableObjectsPeriodic')?[{sum:{rowsRead:4,rowsWritten:5}}]:
          [{dimensions:{scriptName:'worker'},sum:{requests:count.analytics}}];
      }
      for(const [,alias] of query.matchAll(/((?:workers|kv|objects|sql)\d+):\w+\(limit:/g)){
        const from=Date.parse(variables[alias+'From']),to=Date.parse(variables[alias+'To']);
        if(!(to>from && to-from<=86400000 && from%86400000===0))throw Error('window');
        account[alias]=alias.startsWith('kv')?[{dimensions:{actionType:'read'},sum:{requests:3}}]:
          alias.startsWith('sql')?[{sum:{rowsRead:4,rowsWritten:5}}]:
          [{dimensions:{scriptName:'worker'},sum:{requests:count.analytics}}];
      }
      if(f.failure==='history' && account.kv1)return Response.json({data,
        errors:[{path:['viewer','accounts',0,'kv1'],message:'private upstream error'}]});
      return Response.json({data});
    }
    if(path.endsWith('/LOG_KEEP_REPO'))return Response.json({value:'fixture/log'});
    if(path==='/repos/fixture/log')return Response.json({private:true,visibility:'private',full_name:'fixture/log'});
    if(!path.includes('/contents/usage/cloudflare/'))return Response.json({});
    const filename=path.split('/').pop();
    if(init.method==='PUT'){
      count.puts++;
      if(f.failure==='storage')throw Error('never-log-this');
      files.set(filename,JSON.parse(atob(JSON.parse(init.body).content)));
      return Response.json({});
    }
    return files.has(filename)?Response.json({type:'file',sha:'abc',size:2000,content:btoa(JSON.stringify(files.get(filename)))}):new Response(null,{status:404});
  };
  f.tick=quotaAt=>quotaTick(env,{quotaAt,fetch:f.fetch,left:()=>46});
  return f;
}

test('only :05 and :35 UTC, even when the previous sample landed late',()=>{
  assert.ok(quotaSlot(at(0,5)));
  assert.ok(quotaSlot(at(0,35)));
  assert.ok(!quotaSlot(at(22,55)));
  assert.ok(!quotaSlot(at(23,55)));
  assert.ok(quotaDue(at(5,5),undefined));
  assert.ok(!quotaDue(at(5,5),at(5,5)));
  assert.ok(quotaDue(at(5,5),at(4,36)));
  assert.ok(quotaDue(at(5,35),at(5,6)));
  assert.ok(quotaDue(at(24,5),at(23,35)));
});

test('288 cron ticks: 460 to 48 Analytics requests, same 48 PUTs and zero quota KV writes',async()=>{
  const f=fixture('whole-day');
  const baseline=fixture('unbatched');
  for(let m=0;m<1440;m+=5){
    const now=midnight+m*minute;
    if(m%30===5){
      let left=46;
      await quotaTick(baseline.env,{left:()=>left,fetch:(...args)=>{left--;return baseline.fetch(...args)}},now);
    }
    const before=f.count.analytics;
    await Promise.all([f.tick(now),f.tick(now)]);
    await f.tick(now);
    assert.equal(f.count.analytics-before,m%30===5?1:0);
    if(m>=5){
      const file=f.files.get('2026-12-22.json');
      assert.equal(file.days[0].at,baseline.files.get('2026-12-22.json').days[0].at);
      assert.ok(now-file.days[0].at<30*minute);
      assert.equal(quotaView(file,false,now).error,null);
    }
  }
  assert.deepEqual(baseline.count,{analytics:460,puts:48,kv:[],records:48});
  assert.deepEqual(f.count,{analytics:48,puts:48,kv:[],records:48});
  const {days}=f.files.get('2026-12-22.json');
  assert.equal(days.length,8);
  assert.equal(days[0].at,at(23,35));
  assert.deepEqual(days[0].used,{workers:48,reads:3,writes:0,deletes:0,lists:0,objects:48,rowsRead:4,rowsWritten:5});
  assert.deepEqual(days[0].accountOnly,['kv','sql']);
  assert.equal(days[7].date,'2026-12-15');
  assert.equal(f.last().lastSuccess,at(23,35));
  const view=await quotaStatus(f.env,at(23,56),f.fetch);
  assert.equal(view.at,at(23,35));
  assert.ok(!('plan' in view));
  await f.tick(at(24,5));
  const next=f.files.get('2026-12-23.json').days;
  assert.equal(next[0].at,at(24,5));
  assert.equal(next.length,8);
  assert.equal(next[1].at,at(24,0));
  assert.equal(next[1].used.objects,49);
  assert.equal(f.files.get('2026-12-22.json').days[0].at,at(23,35));
  assert.equal(f.count.analytics,49);
  assert.deepEqual(f.count.kv,[]);
});

test('unsupported discovery falls back without an extra request; failed samples keep the last good data',async t=>{
  t.mock.method(console,'warn',()=>{});
  const f=fixture('unsupported');
  f.failure='unsupported';
  await f.tick(at(0,5));
  assert.equal(f.last().outcome,'failed');
  await f.tick(at(1,5));
  const current=f.files.get('2026-12-22.json').days[0];
  assert.equal(current.used.workers,2);
  assert.deepEqual(current.unsupported,['objects','rowsRead','rowsWritten']);
  f.failure='analytics';
  await f.tick(at(2,5));
  assert.deepEqual(f.files.get('2026-12-22.json').days[0],current);
  assert.equal(f.count.analytics,3);
  assert.deepEqual(f.count.kv,[]);
});

test('a fresh isolate uses the existing record and does not repeat the same slot',async()=>{
  const f=fixture('restart');
  await f.tick(at(0,5));
  const cold=await import('../src/cf-quota.js?cold');
  const tick=quotaAt=>cold.quotaTick(f.env,{quotaAt,fetch:f.fetch,left:()=>46});
  await tick(at(0,5));
  assert.equal(f.count.analytics,1);
  await tick(at(1,5));
  assert.equal(f.last().plan.steps.length,2);
  assert.equal(f.count.analytics,2);
  assert.equal(f.count.puts,2);
  assert.deepEqual(f.count.kv,[]);
});

test('a failed historical alias cannot erase current measurements or leak upstream details',async()=>{
  const f=fixture('history');
  f.failure='history';
  await f.tick(at(7,5));
  const file=f.files.get('2026-12-22.json');
  assert.equal(file.days[0].used.reads,3);
  assert.equal(file.days[1].used.reads,undefined);
  assert.match(file.days[1].error,/incomplete/);
  assert.doesNotMatch(JSON.stringify(file),/private upstream/);
  assert.equal(f.count.analytics,1);
  assert.equal(f.count.puts,1);
});

test('failed full-day refresh retains all of yesterday’s good measurements, timestamp and attribution',async()=>{
  const f=fixture('rollover-error');
  for(let m=5;m<1440;m+=30)await f.tick(midnight+m*minute);
  const before=structuredClone(f.files.get('2026-12-22.json'));
  f.failure='history';
  for(let i=1;i<=4;i++){
    await f.tick(at(24,5)+(i-1)*30*minute);
    const [today,yesterday]=f.files.get('2026-12-23.json').days;
    assert.equal(today.used.workers,48+i);
    assert.match(yesterday.error,/incomplete/);
    assert.deepEqual(yesterday,{...before.days[0],attempts:Math.min(i,3),error:yesterday.error});
    assert.deepEqual(f.files.get('2026-12-22.json'),before);
  }
  assert.equal(f.count.analytics,52);
  assert.equal(f.count.puts,52);
  assert.deepEqual(f.count.kv,[]);
});

test('a later successful refresh replaces the retained estimate and clears its error',async()=>{
  const f=fixture('rollover-recovery');
  await f.tick(at(23,35));
  f.failure='history';
  await f.tick(at(24,5));
  const row=()=>f.files.get('2026-12-23.json').days[1];
  assert.equal(row().at,at(23,35));
  assert.equal(row().used.reads,3);
  assert.equal(row().attempts,1);
  f.failure=null;
  await f.tick(at(24,35));
  assert.equal(row().at,at(24,0));
  assert.equal(row().used.workers,3);
  assert.equal(row().error,undefined);
  assert.equal(row().attempts,2);
});

test('existing private file suppresses a duplicate after a cold start in both slots',async()=>{
  for(const [h,m] of [[6,5],[23,35]]){
    const f=fixture('cold-'+h);
    f.files.set('2026-12-22.json',{days:[{date:'2026-12-22',at:at(h,m)-minute,used:{workers:31}}]});
    await f.tick(at(h,m));
    assert.equal(f.last().outcome,'recent');
    assert.deepEqual(f.count,{analytics:0,puts:0,kv:[],records:1});
  }
});

test('real scheduled handler: no admin visit, no unconfigured sampling, failures contained and diagnosed',async t=>{
  const f=fixture('scheduled');
  t.mock.method(globalThis,'fetch',f.fetch);
  t.mock.method(console,'warn',()=>{});
  const run=async(time,extra={})=>{
    const jobs=[];
    await worker.scheduled({scheduledTime:time},{...f.env,...extra},{waitUntil:p=>jobs.push(p)});
    await Promise.all(jobs);
  };
  await run(at(1,5),{CF_ANALYTICS_TOKEN:''});
  await run(at(1,5),{CF_ANALYTICS_ACCOUNT:''});
  await run(at(1,55));
  assert.equal(f.count.analytics,0);
  // Compare identical warm cron jobs: the first tick seeds unrelated schedule markers.
  f.count.kv.length=0;
  for(let i=0;i<3;i++)await run(at(i+1,0));
  const baseline=f.count.kv.splice(0);
  await run(at(1,5));
  assert.equal(f.files.get('2026-12-22.json').days[0].at,at(1,5));
  f.failure='analytics';
  await run(at(1,35));
  assert.equal(f.last().outcome,'failed');
  assert.match(f.last().attemptError,/Analytics:Read/);
  f.failure='storage';
  await run(at(3,5));
  assert.equal(f.last().outcome,'failed');
  assert.match(f.last().attemptError,/LOG_KEEP_REPO/);
  assert.doesNotMatch(JSON.stringify(f.last()),/never-log-this/);
  assert.equal(f.last().lastSuccess,at(1,5));
  assert.deepEqual(f.count.kv,baseline);
});
