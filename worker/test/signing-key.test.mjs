import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import worker from '../src/index.js';
import {signingRoot,signingStatus} from '../src/signing-key.js';
import {sign,verify} from '../src/oauth.js';
import {makeState,readState,confirmGate} from '../src/confirm.js';
import {seal,unseal} from '../src/files.js';
import {sealToken,runnerTokens} from '../src/extra-tokens.js';

const legacy={RUNNER_KEY:'transport-fixture-only-0123456789'};
const separate={...legacy,SIGNING_KEY_MODE:'separate',MCP_SIGNING_KEY:'independent-fixture-only-12345678'};
test('default and explicit runner_key match pre-switch bytes; separate keys invalidate old tokens',async()=>{
  const obj={user:'sample',e:20000,exp:20000};
  const payload='gma.'+Buffer.from(JSON.stringify(obj)).toString('base64url');
  const key=createHash('sha256').update('github-mcp oauth v1\n'+legacy.RUNNER_KEY).digest();
  const expected=payload+'.'+createHmac('sha256',key).update(payload).digest('base64url');
  const next=signingRoot(separate);
  for(const env of [legacy,{...separate,SIGNING_KEY_MODE:'runner_key'},{...separate,SIGNING_KEY_MODE:undefined}]) {
    assert.equal(signingRoot(env),legacy.RUNNER_KEY);
    assert.equal(await sign(env,'gma',obj),expected);
    assert.deepEqual(await verify(env,'gma',expected,1000),obj);
  }
  assert.notEqual(await sign(separate,'gma',obj),expected);
  assert.equal(await verify(separate,'gma',expected,1000),null);
  const token=await sign(separate,'gma',obj);
  assert.deepEqual(await verify({...separate,RUNNER_KEY:'other-transport'},'gma',token,1000),obj);
  assert.equal(await verify(legacy,'gma',token,1000),null);
  const state=await makeState(legacy.RUNNER_KEY,'a','delete_file',{},1000);
  assert.equal(await readState(next,state,'a','delete_file',{},1001),'bad');
  for(const label of ['put','get','state']) {
    const old=await seal(legacy.RUNNER_KEY,label,obj);
    assert.deepEqual(await unseal(signingRoot(legacy),label,old,1000),obj);
    assert.equal(await unseal(next,label,old,1000),null);
  }
  assert.equal(signingRoot({...legacy,SIGNING_KEY_MODE:''}),legacy.RUNNER_KEY);
});

test('changing signing mode preserves legacy stored PAT, App and device credentials without migration',async()=>{
  const stored = value => sealToken(legacy.RUNNER_KEY,value);
  const records = {tokens:[{name:'fixture-pat',...await stored('old-pat')},
    {name:'fixture-app',kind:'app',app_id:'123',...await stored('old-app'),approved:{},user_signin:true,
      user_tokens:{alice:{access:await stored('old-user')}}}]};
  const STATE={get:async key=>key==='extra_tokens'?structuredClone(records):null};
  for(const config of [legacy,separate,{...separate,MCP_SIGNING_KEY:undefined}]) {
    const env={...config,STATE};
    const result=await runnerTokens(env);
    assert.equal(result.errors,undefined);
    assert.equal(result.tokens[0].token,'old-pat');
    assert.equal(result.tokens[1].key,'old-app');
    assert.equal(result.tokens[1].users.alice.token,'old-user');
    const response=await worker.fetch(new Request('https://worker.example/runner/tokens',{
      headers:{'x-runner-key':legacy.RUNNER_KEY}}),env,{waitUntil(){}});
    assert.equal(response.status,200);
    assert.deepEqual((await response.json()).tokens,result.tokens);
  }
});

test('no downgrade for invalid mode or missing, weak or reused Worker key',async()=>{
  for(const env of [{...legacy,SIGNING_KEY_MODE:'separate'},{...separate,MCP_SIGNING_KEY:'short'},
    {...separate,MCP_SIGNING_KEY:legacy.RUNNER_KEY},{...legacy,SIGNING_KEY_MODE:'typo'}]) {
    assert.ok(signingStatus(env).error);
    assert.throws(()=>signingRoot(env));
    await assert.rejects(sign(env,'gma',{}));
    assert.equal(await verify(env,'gma',await sign(legacy,'gma',{})),null);
    assert.equal((await confirmGate({env,name:'delete_file'})).error.code,-32603);
    for (const path of ['/oauth/authorize','/mcp','/mcp/files/sample']) {
      const r=await worker.fetch(new Request('https://worker.example'+path),env,{waitUntil(){}});
      assert.equal(r.status,503);
    }
  }
});
