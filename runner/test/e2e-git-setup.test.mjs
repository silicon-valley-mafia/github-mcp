import test from 'node:test';
import assert from 'node:assert/strict';
import {setupCall,SetupInfraError,serverFailure} from '../e2e-git-setup.mjs';
const failure={result:{isError:true,content:[{text:'failed to create repository: POST https://api.github.com/user/repos: 500  []'}]}};
test('setup: retry GitHub 5xx three times with increasing backoff, mark infra and still fail on exhaustion',async()=>{
  const sleeps=[], notes=[]; let calls=0;
  await assert.rejects(setupCall('create_repository',async()=>{calls++;return failure;},{sleep:async n=>sleeps.push(n),note:s=>notes.push(s)}),SetupInfraError);
  assert.equal(calls,4); assert.deepEqual(sleeps,[1000,2000,4000]);
  assert.ok(notes.every(s=>s.startsWith('infra: create_repository HTTP 500')));
});
test('setup: retry transport, JSON status and MCP errors but not 4xx or arbitrary failures',async()=>{
  const replies=[{httpStatus:502},{result:{content:[{text:'{"status":503}'}]}},{error:{message:'http 504: timeout'}},{status:200}];
  assert.deepEqual(await setupCall('read',()=>replies.shift(),{sleep:async()=>{}}),{status:200});
  for(const error of ['HTTP 403','POST https://api.github.com/user/repos: 422','timeout after 500 ms']) assert.equal(serverFailure({error:{message:error}}),null);
  assert.equal(serverFailure({result:{content:[{text:'HTTP 500'}]}}),null);
  await assert.rejects(setupCall('open',()=>{throw Error('refused');}),/refused/);
});
test('setup: a confirmed create after a lost response is not replayed',async()=>{
  let calls=0;
  const result=await setupCall('create_repository',()=>{calls++;return failure;},{sleep:async()=>{},reconcile:async()=>({created:true})});
  assert.equal(calls,1); assert.equal(result.created,true);
});
