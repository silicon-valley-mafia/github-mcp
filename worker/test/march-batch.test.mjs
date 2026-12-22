import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{_resetMemory} from '../src/index.js';
import {keyId} from '../src/profiles.js';
import {marchBatch} from '../src/march-batch.js';

const keys=['one','two','three'].map(k=>'synthetic-client-'+k);
const env={MCP_KEY:keys.join(','),RUNNER_KEY:'synthetic-runner-only',AUDIT:'off',ALLOWED_OWNERS:'demo'};
const request=(body,version='2025-06-18',key=keys[1])=>new Request('https://worker.invalid/mcp',{
  method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json','mcp-protocol-version':version},
  body:JSON.stringify(body)
});
const call=(id,name,args={})=>({id,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}});
async function fixture(t){
  _resetMemory();
  const counts={forward:0,put:0};
  const values={runner:{url:'https://fixture-only.trycloudflare.com',run_id:'7',at:Date.now()},
    profiles:{seeded:'x',version:1,connections:{[await keyId(keys[1])]:{tier:'full'}}}};
  const state={async get(k,type){
    return values[k] ? type==='json'?structuredClone(values[k]):JSON.stringify(values[k]) : null;
  },async put(){counts.put++}};
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(url,values.runner.url+'/mcp');
    const m=JSON.parse(init.body);
    counts.forward++;
    return Response.json({jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:'ok'}]}});
  });
  return {counts,values,send:(...a)=>worker.fetch(request(...a),{...env,STATE:state},{waitUntil(){}})};
}

test('March 2025 small reads: 20 independent results via five authenticated Worker requests',async t=>{
  const {send,counts,values}=await fixture(t);
  const batch=[1,2,3,4].map(i=>call(i,'get_issue',{owner:'demo',repo:'repo',issue_number:i}));
  const version='2025-03-26';
  for(let n=0;n<5;n++){
    const replies=await (await send(batch,version)).json();
    assert.deepEqual(replies.map(r=>r.id),[1,2,3,4]);
    assert.ok(replies.every(r=>r.result.content[0].text==='ok'));
  }
  assert.equal(counts.forward,20);
  for(const invalid of [[],[...batch,call(5,'get_issue')],[batch[0],batch[0]],
    [batch[0],call(5,'delete_file')],[batch[0],call(5,'github')],[call(1,'get_issue',{text:'x'.repeat(17000)})]])
    assert.equal((await send(invalid,version)).status,400);
  for (const other of ['2024-11-05','2025-06-18','2025-11-25','2026-07-28','2027-01-01']) {
    const r=await send(batch,other);
    assert.equal(r.status,400);
    assert.deepEqual(await r.json(),{jsonrpc:'2.0',id:null,error:{code:-32600,message:'Batch requests are not supported'}});
  }
  assert.equal((await send(batch,version,'incorrect')).status,401);
  assert.equal(counts.forward,20);
  assert.equal(counts.put,0);
  _resetMemory();
  values.profiles.connections[await keyId(keys[1])].deny_tools=['get_issue'];
  const denied=await (await send(batch,version)).json();
  assert.ok(denied.every(r=>r.result?.isError || r.error));
  assert.equal(counts.forward,20);
});

test('serial bounded reads keep per-member IDs and errors without replay',async()=>{
  const calls=[];
  const replies=await marchBatch([1,2,3,4].map(id=>call(id,'get_issue')),async({id})=>{
    calls.push(id);
    if(id===1)return Response.json({id,result:'x'.repeat(262145)});
    if(id===2)return Response.json({id:42,result:'wrong id'});
    if(id===3)return Response.json({id,error:{code:-32602,message:'bad input'}},{status:400});
    return new Response('data: {"jsonrpc":"2.0","id":4,"result":"ok"}\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  assert.deepEqual(calls,[1,2,3,4]);
  assert.deepEqual(replies.map(r=>r.id),calls);
  assert.deepEqual(replies.map(r=>r.error?.code??r.result),[-32603,-32603,-32602,'ok']);
});
