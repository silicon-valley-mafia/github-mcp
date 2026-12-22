import test from 'node:test';
import assert from 'node:assert/strict';
import {makeGh,createHandler} from '../aggregator.mjs';
import {makeTokenPool} from '../token-pool.mjs';
import {runWithContext} from '../call-context.mjs';
import {conditionalRest,responseText} from '../conditional.mjs';

const path='/repos/demo/repo/contents/file';
test('304 restores pagination and entity metadata, not stale quota or request headers',async()=>{
  const link='<https://api.github.com/repos/demo/repo/issues?page=2>; rel="next"';
  const entity={link,etag:'"page1"','last-modified':'Mon, 21 Dec 2026 10:00:00 GMT',
    'content-type':'application/json','content-disposition':'inline; filename="issues.json"'};
  const rest=conditionalRest(async(_,init)=>new Headers(init.headers).has('if-none-match')
    ? new Response(null,{status:304,headers:{'x-ratelimit-remaining':'41'}})
    : new Response('[]',{headers:{...entity,'x-ratelimit-remaining':'42','x-github-request-id':'old'}}));
  const get=()=>rest.request('https://api.github.com/repos/demo/repo/issues',{headers:{authorization:'Bearer fixture'}});
  assert.equal(await responseText(await get()),'[]');
  const replay=await get();
  assert.equal(replay.status,200);
  for(const [name,value] of Object.entries(entity))assert.equal(replay.headers.get(name),value);
  assert.equal(replay.headers.get('x-ratelimit-remaining'),'41');
  assert.equal(replay.headers.has('x-github-request-id'),false);
  assert.equal(await replay.text(),'[]');
});

test('Headers input survives validation without modifying caller headers, directly and through pool routing',async()=>{
  for(const pooled of [false,true]){
    const headers=new Headers({authorization:'Bearer fixture',accept:'application/vnd.github.raw',
      'x-github-api-version':'2022-11-28','x-fixture':'preserved'});
    let calls=0;
    const send=async(_,init)=>{
      const actual=new Headers(init.headers);
      for(const [k,v] of headers)assert.equal(actual.get(k),v);
      assert.equal(actual.get('if-none-match'),calls++?'"one"':null);
      return calls===1?new Response('ok',{headers:{etag:'"one"'}}):new Response(null,{status:304});
    };
    const get=pooled?makeTokenPool({primary:'fixture',env:{},fetchImpl:send}).fetch:conditionalRest(send).request;
    for(let i=0;i<2;i++)assert.equal(await responseText(await get('https://api.github.com'+path,{headers})),'ok');
    assert.equal(headers.has('if-none-match'),false);
    assert.equal(calls,2);
  }
});

function fake() {
  const log=[];
  const state={tag:'W/"one"',body:'{"v":1}',headers:{}};
  const pool=makeTokenPool({primary:'fixture-one',reservePat:'fixture-two',env:{},fetchImpl:async(url,init)=>{
    const h=new Headers(init.headers);
    const tag=h.get('if-none-match');
    log.push({tag,method:init.method,secondary:h.get('authorization')==='Bearer fixture-two'});
    if(state.override)return state.override();
    const headers={...state.headers};
    if(state.tag)headers.etag=state.tag;
    if(tag && tag===state.tag)return new Response(null,{status:304,headers});
    return new Response(state.body,{headers});
  }});
  const gh=makeGh('fixture',pool.fetch,{retries:0});
  return {state,log,pool,gh,get:(opts={},url=path)=>gh('GET',url,undefined,opts)};
}

test('real pool partitions by selected credential, Accept and complete URL; changed ETag replaces bytes',async()=>{
  const {get,state,log}=fake();
  await get();
  await get({accept:'application/vnd.github.raw'});
  await get({},path+'?ref=dev');
  state.body='{"v":2}';
  const reserve=()=>runWithContext({tokenChoice:'reserve'},()=>get());
  assert.equal((await reserve()).data.v,2);
  assert.equal((await reserve()).data.v,2);
  assert.equal((await get()).data.v,1);
  assert.deepEqual(log.map(r=>r.secondary),[false,false,false,true,true,false]);
  assert.deepEqual(log.map(r=>r.tag),[null,null,null,null,state.tag,state.tag]);
  state.tag='"two"';
  assert.equal((await get()).data.v,2);
  assert.equal((await get()).data.v,2);
  assert.equal(log.at(-1).tag,state.tag);
});

test('no-store, missing validator, oversized responses and evicted entries always fetch fresh',async()=>{
  for(const meta of [{headers:{'cache-control':'private, no-store'}},{tag:null},{body:'x'.repeat(524289)}]){
    const {get,state,log}=fake();
    Object.assign(state,meta);
    await get();await get();
    assert.equal(log[1].tag,null);
  }
  for(const [size,n] of [[10,128],[524288,16]]){
    const {get,state,log}=fake();
    state.body='x'.repeat(size);
    await get();
    for(let i=0;i<n;i++)await get({},path+'?page='+i);
    await get();
    assert.equal(log.at(-1).tag,null);
  }
});

test('raw bytes preserved across text and raw readers, including limits; no stale-on-error',async()=>{
  const {get,state}=fake();
  state.body=Buffer.from([239,187,191,255,1,2]);
  await get();
  const b=await get({raw:true});
  assert.deepEqual(b,state.body);
  b.fill(0);
  assert.deepEqual(await get({raw:true}),state.body);
  await assert.rejects(get({raw:true,maxRawBytes:2}),/size limit/);
  state.override=()=>new Response('denied',{status:403});
  await assert.rejects(get(),/403/);
  state.override=()=>{throw Error('offline')};
  await assert.rejects(get(),/offline/);
});

test('REST writes invalidate across credentials; overlapping 304 is discarded and refetched',async()=>{
  const {get,gh,state,log}=fake();
  await get();
  let release;
  state.override=()=>new Promise(resolve=>{release=resolve});
  const read=get();
  while(!release)await new Promise(r=>setImmediate(r));
  delete state.override;
  await runWithContext({tokenChoice:'reserve'},()=>gh('PATCH','/repos/Demo/Repo/issues/1',{}));
  state.body='{"v":3}';
  release(new Response(null,{status:304}));
  assert.equal((await read).data.v,3);
  assert.deepEqual(log.map(x=>x.tag),[null,state.tag,null,null]);
  await get();
  assert.equal(log.at(-1).tag,null);
});

test('external official mutation fences the same cache, including on an uncertain outcome',async()=>{
  const {get,pool,log}=fake();
  const handler=createHandler({runnerKey:'fixture',tools:{},invalidateReads:pool.invalidateReads,
    callOfficialImpl:async(_url,_token,msg)=>{
      if(msg.method==='tools/list')return {result:{tools:[{name:'issue_write'}]}};
      throw Error('uncertain');
    }});
  await get();
  const msg={id:1,method:'tools/call',params:{name:'issue_write',arguments:{owner:'demo',repo:'repo'}}};
  await handler.http({method:'POST',url:'/mcp',headers:{'x-runner-key':'fixture'},
    async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(msg))}},{writeHead(){},end(){}});
  await get();
  assert.deepEqual(log.map(x=>x.tag),[null,null]);
});

test('an in-flight 200 cannot repopulate the cache after a write',async()=>{
  const {get,gh,state,log}=fake();
  let release;
  state.override=()=>new Promise(resolve=>{release=resolve});
  const pending=get();
  while(!release)await new Promise(r=>setImmediate(r));
  delete state.override;
  await gh('PUT',path,{message:'fixture'});
  release(new Response('old',{headers:{etag:state.tag}}));
  await pending;
  assert.equal((await get()).data.v,1);
  assert.equal(log.at(-1).tag,null);
  await gh('DELETE',path);
  await get();
  assert.equal(log.at(-1).tag,null);
});
