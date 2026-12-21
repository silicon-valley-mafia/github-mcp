import test from 'node:test';
import assert from 'node:assert/strict';
import {collectDay,quotaView,quotaTick,quotaStatus,limits,summarize} from '../src/cf-quota.js';
import {countTriggers} from '../../scripts/cf-trigger-count.mjs';
const env={GH_REPO:'fixture/service',MCP_GH_PAT:'fixture-gh',CF_ANALYTICS_TOKEN:'fixture-cf',CF_ANALYTICS_ACCOUNT:'a'.repeat(32)};
const now=Date.parse('2026-01-02T12:00:00Z'),start=now-43200000;
const snapshot=used=>({days:[{used,date:'2026-01-02',at:now}]});
test('all Free thresholds, projection, opt-in and UTC reset',()=>{
  assert.deepEqual(Object.values(limits),[100000,100000,1000,1000,1000,100000,5000000,100000]);
  for(const [key,n] of Object.entries(limits)) {
    for(const [fraction,level] of [[0.49,undefined],[0.5,'info'],[0.8,'warn']]) {
      const q=quotaView(snapshot({[key]:n*fraction}),false,now);
      assert.equal(q.alerts[0]?.level,level);
      assert.equal(q.rows.find(x=>x.key===key).projected,n*fraction*2);
    }
  }
  const high=snapshot({workers:90000});
  assert.equal(quotaView(high,false,now).saver,false);
  assert.equal(quotaView(snapshot({workers:89999}),true,now).saver,false);
  assert.equal(quotaView(high,true,now).saver,true);
  assert.equal(quotaView(high,true,now+3600001).saver,false);
  const reset=quotaView(high,true,now+43200000);
  assert.equal(reset.rows[0].used,null);assert.equal(reset.saver,false);assert.deepEqual(reset.alerts,[]);
});
function schemaResponse(query,omit=false) {
  const field=(name,type)=>({name,type:{name:type}});
  const table=(name,type)=>({...field(name,type),args:[field('filter','Filter')]});
  const types={Viewer:{fields:[field('accounts','Account')]},Account:{fields:omit?[]:[table('durableObjectsInvocationsAdaptiveGroups','Inv'),table('durableObjectsPeriodicGroups','Periodic')]},
    Filter:{inputFields:[field('datetime_geq','Time'),field('datetime_lt','Time')]},
    Inv:{fields:[field('sum','InvSum'),field('dimensions','Dims')]},Periodic:{fields:[field('sum','SqlSum'),field('dimensions','Dims')]},
    InvSum:{fields:[field('requests','Int')]},SqlSum:{fields:[field('rowsRead','Int'),field('rowsWritten','Int')]},Dims:{fields:[field('scriptName','String')]}};
  if(query.includes('__schema'))return Response.json({data:{__schema:{queryType:{fields:[field('viewer','Viewer')]}}}});
  return Response.json({data:Object.fromEntries([...query.matchAll(/(t\d+):__type\(name:"(\w+)"\)/g)].map(([,key,name])=>[key,types[name]]))});
}
test('missing DO datasets are terminal unsupported, not a failed date',async()=>{
  const d=await collectDay(env,async(url,init)=>{
    const {query}=JSON.parse(init.body);
    if(query.includes('__'))return schemaResponse(query,true);
    assert.doesNotMatch(query,/durableObjects/);
    return analytics(url,init);
  },start,now);
  assert.deepEqual(d.unsupported,['objects','rowsRead','rowsWritten']);
  assert.equal(d.error,undefined);
  assert.equal(quotaView({days:[d]},false,now).rows.at(-1).state,'unsupported');
});
const sample=rows=>Response.json({data:{viewer:{accounts:[{sample:rows}]}}});
async function analytics(url,init) {
  assert.equal(url,'https://api.cloudflare.com/client/v4/graphql');
  assert.equal(init.headers.authorization,'Bearer fixture-cf');
  const {query,variables}=JSON.parse(init.body);
  if(query.includes('__schema')||query.includes('__type('))return schemaResponse(query);
  assert.equal(variables.from.slice(11),'00:00:00Z');
  assert.ok(Date.parse(variables.to)-Date.parse(variables.from)<=86400000);
  if(query.includes('kvOperationsAdaptiveGroups')) {
    if(query.includes('scriptName')) return Response.json({errors:[{message:'unknown field scriptName'}]});
    return sample(['read','write','delete','list'].map((actionType,i)=>({dimensions:{actionType},sum:{requests:i+1}})));
  }
  if(query.includes('durableObjectsPeriodicGroups')) return sample([{dimensions:{scriptName:'alpha'},sum:{rowsRead:7,rowsWritten:9}}]);
  return sample(['alpha','beta'].map(scriptName=>({dimensions:{scriptName},sum:{requests:23}})));
}
test('account totals and script detail; unsupported attribution never duplicates KV',async()=>{
  const d=await collectDay(env,analytics,start,now);
  assert.deepEqual(d.used,{workers:46,reads:1,writes:2,deletes:3,lists:4,objects:46,rowsRead:7,rowsWritten:9});
  assert.deepEqual(d.accountOnly,['kv']);assert.equal(d.scripts[0].used.workers,23);assert.equal(d.scripts[0].used.reads,undefined);
  assert.equal(summarize('kv',[{dimensions:{actionType:'unknown'},sum:{requests:4}}],d),false);
  assert.equal(summarize('workers',Array(1000).fill({}),d),false);
});
test('permission errors show the permission, never raw detail or false zeroes',async()=>{
  for(const send of [async()=>new Response('private',{status:403}),async()=>Response.json({errors:[{message:'forbidden private'}]})]) {
    const day=await collectDay(env,send,start,now);
    assert.match(day.error,/Account Analytics:Read/); assert.doesNotMatch(JSON.stringify(day),/private/);assert.deepEqual(day.used,{});
  }
  assert.match((await quotaStatus({},now)).error,/Account Analytics:Read/);
});
test('daily private log file, no KV; seven days before today cross the year; never write publicly',async()=>{
  let left=46,body,privateRepo=true;
  const net={left:()=>left,fetch:async(url,init)=>{
    left--;
    if(url.includes('cloudflare.com')) return analytics(url,init);
    assert.equal(init.headers.authorization,'Bearer fixture-gh');
    if(url.endsWith('/LOG_KEEP_REPO')) return Response.json({value:'fixture/log'});
    if(url.endsWith('/repos/fixture/log')) return Response.json({private:privateRepo,visibility:'private',full_name:'fixture/log'});
    assert.ok(url.endsWith('/contents/usage/cloudflare/2026-01-02.json'));
    if(init.method==='PUT') {body=JSON.parse(atob(JSON.parse(init.body).content));return Response.json({});}
    return body ? Response.json({type:'file',content:btoa(JSON.stringify(body)),sha:'abc',size:2000}) : new Response(null,{status:404});
  }};
  await quotaTick(env,net,now);
  assert.ok(left>=4);assert.equal(body.days[0].date,'2026-01-02');
  // With the Free budget, backfill can finish on the next tick.
  assert.ok(body.days.some(d=>d.date==='2025-12-31'));
  assert.doesNotMatch(JSON.stringify(body),/fixture-gh|fixture-cf/);
  left=46;
  await quotaTick(env,net,now+1800000);
  assert.equal(body.days.length,8);
  assert.equal(body.days[7].date,'2025-12-26');
  privateRepo=false;body=null;left=46;
  await assert.rejects(quotaTick(env,net,now));assert.equal(body,null);
  left=0;await quotaTick(env,net,now);assert.equal(left,0);
});
test('account schedule inventory counts all scripts, refuses incomplete replies',async()=>{
  const get=async url=>Response.json({success:true,result:url.endsWith('schedules')?{schedules:[{},{}]}:[{id:'a'},{id:'b'}]});
  assert.equal(await countTriggers({},get),4);
  await assert.rejects(countTriggers({},async()=>new Response(null,{status:403})));
});
