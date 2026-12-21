import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import worker from '../src/index.js';

// Synthetic vector issued once by main eb384033 (Actions run 50700702037).
// Never regenerate on test runs. Add a new vector rather than replacing this one.
test('OAuth compatibility: eb384033 grant works without approval, metadata or re-sign-in',async t=>{
  const v=JSON.parse(readFileSync(new URL('./fixtures/oauth-eb384033.json',import.meta.url),'utf8'));
  t.mock.method(Date,'now',()=>v.now+1000);
  const net=t.mock.method(globalThis,'fetch',async()=>{throw Error('offline test');});
  const key='oauth_grant:'+v.grant.gid;
  const kv=new Map([[key,JSON.stringify(v.grant)]]);
  const STATE={get:async(k,type)=>!kv.has(k)?null:type==='json'?JSON.parse(kv.get(k)):kv.get(k),
    put:async(k,value)=>kv.set(k,value),delete:async k=>kv.delete(k)};
  const env={STATE,OAUTH:'on',RUNNER_KEY:v.RUNNER_KEY,MCP_KEY:'public-fixture-only-12345678',GH_REPO:'fixture/test',AUDIT:'off'};
  const post=(path,body,headers)=>worker.fetch(new Request(v.origin+path,{method:'POST',headers,body}),env,{waitUntil(){}});
  const ping=async token=>{
    const r=await post('/mcp',JSON.stringify({jsonrpc:'2.0',id:1,method:'ping',params:{}}),{'content-type':'application/json',authorization:`Bearer ${token}`});
    assert.equal(r.status,200); assert.deepEqual((await r.json()).result,{});
  };
  await ping(v.access_token);
  const r=await post('/oauth/token',new URLSearchParams({grant_type:'refresh_token',client_id:v.grant.client_id,refresh_token:v.refresh_token}),{'content-type':'application/x-www-form-urlencoded'});
  assert.equal(r.status,200);
  const next=await r.json();
  assert.ok(next.refresh_token && next.refresh_token!==v.refresh_token);
  assert.equal((await STATE.get(key,'json')).conn,v.grant.conn);
  await ping(next.access_token);
  assert.equal(net.mock.callCount(),0);
});
