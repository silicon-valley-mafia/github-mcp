import test from 'node:test';
import assert from 'node:assert/strict';
import {makeTokenPool} from '../token-pool.mjs';
import {makeGh} from '../aggregator.mjs';
test('20 identical authenticated GETs revalidate on every read',async()=>{
  const costs={requests:0,full:0,notModified:0,primary:0,bytes:0};
  const body=JSON.stringify({name:'fixture',content:'x'.repeat(4096)});
  const pool=makeTokenPool({primary:'fixture-token',env:{},fetchImpl:async(url,init)=>{
    const h=new Headers(init.headers);
    assert.ok(h.has('authorization'));
    costs.requests++;
    if(h.get('if-none-match')==='"v1"'){
      costs.notModified++;
      return new Response(null,{status:304,headers:{etag:'"v1"'}});
    }
    costs.full++;costs.primary++;costs.bytes+=Buffer.byteLength(body);
    return new Response(body,{headers:{etag:'"v1"','content-type':'application/json'}});
  }});
  const gh=makeGh('fixture-token',pool.fetch);
  for(let i=0;i<20;i++)assert.equal((await gh('GET','/repos/demo/repo/contents/file')).data.content.length,4096);
  console.log(JSON.stringify(costs));
  assert.deepEqual(costs,{requests:20,full:1,notModified:19,primary:1,bytes:Buffer.byteLength(body)});
});
