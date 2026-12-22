import test from 'node:test';
import assert from 'node:assert/strict';
import {makeTokenPool} from '../token-pool.mjs';

const api='https://api.github.com', url=api+'/repos/o/r/issues';
const post={method:'POST'};
test('G6: 30 queued writes, one active, GET and GraphQL query bypass the queue',async t=>{
  let time=0,active=0,peak=0,release,started;
  const held=new Promise(r=>release=r),ready=new Promise(r=>started=r);
  const starts=[],reads=[];
  const pool=makeTokenPool({primary:'fixture',env:{},now:()=>time,sleep:async ms=>{time+=ms},
    fetchImpl:async(u,init)=>{
      if(init.method==='POST' && !init.body?.includes('query {')){
        starts.push(time);
        peak=Math.max(peak,++active);
        started();await held;
        active--;
      }else reads.push(time);
      return Response.json({});
    }});
  const calls=Array.from({length:30},(_,i)=>i===29
    ?pool.fetch(api+'/graphql',{...post,body:JSON.stringify({query:'mutation { change }'})})
    :pool.fetch(url,post));
  await ready;
  try{
    await Promise.all([pool.fetch(url),pool.fetch(api+'/graphql',{...post,body:JSON.stringify({query:'query { viewer { login } }'})})]);
    assert.deepEqual(reads,[0,0]);
  }finally{release()}
  const done=await Promise.all(calls);
  t.diagnostic(JSON.stringify({starts,peak,reads,completed:done.filter(r=>r.ok).length}));
  assert.equal(done.filter(r=>r.ok).length,30);
  assert.equal(peak,1);
  assert.deepEqual(starts,Array.from({length:30},(_,i)=>1000*i));
});

for(const status of [403,429])test(`G6: ${status} delays queued writes only on the affected credential`,async()=>{
  let time=100000,started,release;
  const ready=new Promise(r=>started=r),held=new Promise(r=>release=r);
  const seen=[];
  const pool=makeTokenPool({primary:'fixture',env:{TOKEN_RESERVE_SWITCH_AT:'off'},now:()=>time,
    sleep:async ms=>{time+=ms},extras:{
      resolve:async({repo})=>repo==='other'?{token:'second',name:'other'}:null,noteReply(){}},
    fetchImpl:async(u,init)=>{
      seen.push([u.includes('/other/'),time]);
      if(seen.length!==1)return Response.json({});
      started();await held;
      return new Response('secondary rate limit',{status,headers:{
        'x-ratelimit-reset':'107',...(status===403?{'retry-after':'3'}:{})}});
    }});
  const pending=pool.fetch(url,post);
  await ready;
  const next=pool.fetch(url,post);
  await pool.fetch(api+'/repos/o/other/issues',post);
  release();
  const first=await pending;
  assert.equal(first.status,status);
  await next;
  assert.deepEqual(seen,[[false,100000],[true,100000],[false,status===403?103000:107000]]);
});

test('G6: a failed write is not replayed and the FIFO continues',async()=>{
  let time=0;
  const seen=[];
  const pool=makeTokenPool({primary:'fixture',env:{},now:()=>time,sleep:async ms=>{time+=ms},
    fetchImpl:async(u,init)=>{
      seen.push([init.body,time]);
      if(init.body==='first')throw Error('offline');
      return Response.json({});
    }});
  const [a,b]=await Promise.allSettled(['first','second'].map(body=>pool.fetch(url,{...post,body})));
  assert.equal(a.status,'rejected');
  assert.equal(b.status,'fulfilled');
  assert.deepEqual(seen,[['first',0],['second',1000]]);
});
