import test from 'node:test';
import assert from 'node:assert/strict';
import {rateRow,rateSummary,sampleRate,countRate} from '../rate.mjs';
import {makeTokenPool} from '../token-pool.mjs';
import {makeExtraTokens} from '../extra-tokens.mjs';
import {buildHandler} from '../server.mjs';
import {withCallContext} from '../call-context.mjs';
import {makeLineHandler} from '../local-core.mjs';

const headers=(n,resource='core')=>new Headers({'x-ratelimit-limit':'5000','x-ratelimit-remaining':String(n),
  'x-ratelimit-reset':'1800','x-ratelimit-resource':resource});
test('distinct core windows, shared accounts, expired observations and rolling calls',()=>{
  const a={},b={},meta={kind:'pat',account:'Example',name:'primary'};
  countRate(a,0);countRate(b,1000);
  sampleRate(a,headers(100),0);sampleRate(b,headers(0),1000);
  sampleRate(b,headers(90,'search'),2000);
  const r=rateSummary([rateRow(a,meta,1100),rateRow(b,{...meta,name:'other',account:'example'},1100)]);
  assert.equal(r.totals.buckets,1);
  assert.equal(r.totals.remaining,0);
  assert.equal(r.totals.used_this_hour,5000);
  assert.equal(r.totals.runner_calls_last_hour,2);
  assert.equal(r.identities[0].minutes_to_reset,30);
  assert.equal(r.identities[0].reset_at,'1970-01-01T00:30:00.000Z');
  assert.equal(rateRow(a,meta,1800000).remaining,null);
  assert.equal(rateRow(a,meta,3600000).runner_calls_last_hour,0);
  assert.equal(rateRow(b,meta,3600000).runner_calls_last_hour,1);
  assert.equal(rateSummary([rateRow({},meta,1)]).totals.limit,null);
});

test('unseen core fields stay null and observed runner traffic is independent',()=>{
  const record={};
  countRate(record,0);
  sampleRate(record,headers(10,'graphql'),0);
  const row=rateRow(record,{name:'full',kind:'extra_app',app_id:'6220612',app_name:'svm-mcp-full'},0);
  assert.equal(row.seen,false);
  assert.equal(row.runner_calls_last_hour,1);
  for(const field of ['limit','account','remaining','used_this_hour','minutes_to_reset','reset_at','observed_at'])
    assert.equal(row[field],null,field);
  assert.equal(rateSummary([row]).totals.seen,false);
  sampleRate(record,headers(0),1000);
  const fresh=rateRow(record,{name:'full',kind:'extra_app'},1000);
  assert.equal(fresh.remaining,0);
  assert.equal(fresh.seen,true);
});

test('actual server_info exposes rates without new GitHub requests; status stays unchanged',async t=>{
  let calls=0;
  const fetchImpl=async(url,init)=>{
    calls++;
    const extra=init.headers.authorization==='Bearer extra-test-token';
    const data=url.endsWith('/user')?{login:extra?'helper':'main'}:url.includes('user/repos')?[]:{};
    return Response.json(data,{headers:headers(extra?4500:4100)});
  };
  const now=()=>1000;
  const extras=makeExtraTokens({envText:'helper=extra-test-token',local:true,now,fetchImpl});
  const pool=makeTokenPool({primary:'main-test-token',env:{},extras,now,fetchImpl});
  await pool.init();
  const runnerKey='fixture-runner-key';
  const h=buildHandler({runnerKey,token:'main-test-token',pool,remote:null});
  t.after(()=>h.downloads.close());
  const serve=withCallContext(h.http),before=calls;
  let reply;
  await makeLineHandler({serve,runnerKey,conn:'local',write:r=>{reply=r;}})(JSON.stringify({
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'server_info',arguments:{}}}));
  const result=JSON.parse(reply.result.content[0].text);
  assert.deepEqual(result.rate.identities.map(x=>x.remaining),[4100,4500]);
  assert.equal(result.rate.totals.remaining,8600);
  assert.equal(result.tokens.sources[0].name,'primary');
  for(const admin of [false,true]){
    let response;
    await h.http({async *[Symbol.asyncIterator](){},method:'GET',url:'/status',headers:{'x-runner-key':runnerKey,...(admin?{'x-mcp-admin-rate':'1'}:{})}},
      {writeHead(s){assert.equal(s,200)},end(text){response=JSON.parse(text)}});
    assert.deepEqual(response.rate,admin?pool.rate():undefined);
  }
  assert.equal(calls,before);
  assert.doesNotMatch(JSON.stringify(result.rate),/test-token|fixture-runner-key/);
});
