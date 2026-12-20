import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import worker from '../src/index.js';
import {signingRoot,signingStatus} from '../src/signing-key.js';
import {sign,verify} from '../src/oauth.js';
import {makeState,readState,confirmGate} from '../src/confirm.js';
import {seal,unseal} from '../src/files.js';
import {sealToken,openToken} from '../src/extra-tokens.js';

const legacy={RUNNER_KEY:'transport-fixture-only-0123456789'};
const separate={...legacy,SIGNING_KEY_MODE:'separate',MCP_SIGNING_KEY:'independent-fixture-only-12345678'};
test('default and explicit runner_key match pre-switch bytes; separate keys invalidate old tokens',async()=>{
  const obj={user:'sample',e:20000};
  const payload='gma.'+Buffer.from(JSON.stringify(obj)).toString('base64url');
  const key=createHash('sha256').update('github-mcp oauth v1\n'+legacy.RUNNER_KEY).digest();
  const expected=payload+'.'+createHmac('sha256',key).update(payload).digest('base64url');
  const next=signingRoot(separate);
  for(const env of [legacy,{...separate,SIGNING_KEY_MODE:'runner_key'},{...separate,SIGNING_KEY_MODE:undefined}]) {
    assert.equal(signingRoot(env),legacy.RUNNER_KEY);
    assert.equal(await sign(env,'gma',obj),expected);
    assert.deepEqual(await verify(env,'gma',expected),obj);
  }
  assert.notEqual(await sign(separate,'gma',obj),expected);
  assert.equal(await verify(separate,'gma',expected),null);
  const token=await sign(separate,'gma',obj);
  assert.deepEqual(await verify({...separate,RUNNER_KEY:'other-transport'},'gma',token),obj);
  assert.equal(await verify(legacy,'gma',token),null);
  const state=await makeState(legacy.RUNNER_KEY,'a','delete_file',{},1000);
  assert.equal(await readState(next,state,'a','delete_file',{},1001),'bad');
  for(const label of ['put','get','state']) {
    const old=await seal(legacy.RUNNER_KEY,label,obj);
    assert.deepEqual(await unseal(signingRoot(legacy),label,old,1000),obj);
    assert.equal(await unseal(next,label,old,1000),null);
  }
  const record=await sealToken(legacy.RUNNER_KEY,'sample');
  assert.equal(await openToken(signingRoot(legacy),record),'sample');
  await assert.rejects(openToken(next,record));
  assert.equal(await openToken(next,await sealToken(next,'new')),'new');
});

test('no downgrade for invalid mode or missing, weak or reused Worker key',async()=>{
  for(const env of [{...legacy,SIGNING_KEY_MODE:'separate'},{...separate,MCP_SIGNING_KEY:'short'},
    {...separate,MCP_SIGNING_KEY:legacy.RUNNER_KEY},{...legacy,SIGNING_KEY_MODE:'typo'}]) {
    assert.ok(signingStatus(env).error);
    assert.throws(()=>signingRoot(env));
    await assert.rejects(sign(env,'gma',{}));
    assert.equal(await verify(env,'gma',await sign(legacy,'gma',{})),null);
    await assert.rejects(confirmGate({env,name:'delete_file'}));
    for (const path of ['/oauth/authorize','/mcp','/mcp/files/sample']) {
      const r=await worker.fetch(new Request('https://worker.example'+path),env,{waitUntil(){}});
      assert.equal(r.status,503);
    }
  }
});
