import test from 'node:test';
import assert from 'node:assert/strict';
import {appFetch} from '../src/app-key.js';
import {manifestStart,convertManifest} from '../src/app-manifest.js';
import {deviceStart,devicePoll,storeUserToken,refreshUserTokens,userTokensView,userTokensForRunner,DEVICE_KV} from '../src/app-device.js';
import {sealToken} from '../src/extra-tokens.js';
import {signingRoot,signingStatus} from '../src/signing-key.js';
import {appOwnerProblem,accountVisible,catalog,effectiveCommand,parseFullAppPolicy,policyProblem,graphqlCommand,patternMatches,fullAppHeader,parseFullAppHeader} from '../src/full-app.js';
import {checkCall,normalizeProfile} from '../src/profiles.js';
import {PATTERNS} from '../src/secret-patterns.js';
import worker from '../src/index.js';
import {home} from '../src/admin-next/home.js';

function fixture(){
  const map=new Map();
  return {RUNNER_KEY:'synthetic-runner-key',STATE:{put:(k,v)=>map.set(k,v),get:k=>JSON.parse(map.get(k)??'null'),delete:async k=>map.delete(k)}};
}
test('6j: default runner signing validates trimmed strings and never falls back to a different root',()=>{
  const env=fixture();
  assert.deepEqual(signingStatus(env),{mode:'runner_key',error:null});
  assert.equal(signingRoot({...env,RUNNER_KEY:` ${env.RUNNER_KEY}\n`}),env.RUNNER_KEY);
  for(const RUNNER_KEY of [undefined,42,'',' '.repeat(16),'a'.repeat(15)+' ']){
    const bad={RUNNER_KEY,MCP_SIGNING_KEY:'unused-signing-secret'};
    assert.match(signingStatus(bad).error,/RUNNER_KEY.*16/);
    assert.throws(()=>signingRoot(bad),/Signing blocked/);
  }
  const separate={...env,SIGNING_KEY_MODE:'separate',MCP_SIGNING_KEY:` ${env.RUNNER_KEY}\n`};
  assert.throws(()=>signingRoot(separate),/independent/);
  assert.equal(signingRoot({...separate,MCP_SIGNING_KEY:' 1234567890123456 '}),'1234567890123456');
});

test('6j: bad default deployment refuses signing routes and gives admins a repair message',async()=>{
  const env={...fixture(),RUNNER_KEY:'short'};
  const r=await worker.fetch(new Request('https://example.test/mcp'),env,{waitUntil(){}});
  assert.equal(r.status,503);
  assert.doesNotMatch(await r.text(),/short/);
  const data=await home(env,{},()=>[],x=>x);
  assert.ok(data.alerts.some(a=>/Signing blocked.*RUNNER_KEY.*16/.test(a.text)));
});

test('6j: explicit GraphQL names required with category or permission denies; direct deny wins',()=>{
  for(const deny of ['perm:members','cat:repos'])for(const write of [true,false]){
    const cmd=graphqlCommand(write);
    for(const allow of ['','+graphql-*','+kind:G']){
      const policy=parseFullAppPolicy(`5 -${deny} ${allow}`);
      assert.match(policyProblem(policy,cmd),/explicitly allow/i);
      const profile=normalizeProfile({tier:'full',full_app:policy,workflow_writes:'on'});
      assert.equal(checkCall(profile,'full_app',{graphql:write?'mutation { x }':'{ x }'},Date.now(),{fullApp:{on:true}}).code,'full_app_policy');
    }
    assert.equal(policyProblem(parseFullAppPolicy(`5 -${deny} +${cmd.name}`),cmd),null);
    assert.match(policyProblem(parseFullAppPolicy(`5 -${deny} +${cmd.name} -graphql-*`),cmd),/deny pattern/);
  }
});

test('6j: normalize repeated wildcards and bound command and owner patterns',()=>{
  assert.deepEqual(parseFullAppPolicy('3 +get-**** -**-secret**').allow,['get-*']);
  assert.equal(parseFullAppPolicy('5 -*a*b*c*d*'),undefined);
  assert.equal(parseFullAppPolicy({max_risk:5,allow:['*a*b*c*d*']}),undefined);
  assert.equal(accountVisible(['*a*b*c*d*'],'abcd'),false);
  assert.equal(accountVisible(['Ex***am*le'],'example'),true);
  assert.equal(accountVisible(['ab*bc'],'abc'),false);
  assert.equal(policyProblem(parseFullAppPolicy('5 +up*date*rep*ory'),catalog().get('update-a-repository')),null);
});

test('6j: reject new oversized patterns; existing denies match all and allows match none',()=>{
  const command=catalog().get('update-a-repository');
  for(const pattern of ['*****','*a*b*c*d*']){
    assert.equal(parseFullAppPolicy(`5 -${pattern}`),undefined);
    assert.equal(patternMatches(pattern,command,true),true);
    assert.equal(patternMatches(pattern,command,false),false);
    for(const field of ['allow','deny']){
      const rule={max_risk:5,allow:[],deny:[],[field]:[pattern]};
      assert.equal(parseFullAppPolicy(rule),undefined);
      for(const saved of [rule,`5 ${field==='deny'?'-':'+'}${pattern}`]){
        const policy=normalizeProfile({tier:'full',full_app:saved}).full_app;
        const wire=parseFullAppHeader(fullAppHeader({on:true,app:'example'},policy));
        for(const p of [policy,wire.policy]){
          assert.match(policyProblem(p,command),field==='deny'?/deny pattern/:/not in .*allow/);
        }
      }
    }
  }
});

test('6j: verify template destination, including leftover params; ignore caller visibility hints',()=>{
  const params={template_owner:'me',template_repo:'base'};
  const command='create-a-repository-using-a-template';
  for(const args of [{params,body:{owner:'elsewhere'}},{params:{...params,owner:'elsewhere'}}])
    assert.match(appOwnerProblem(['me'],{command,...args}),/ALLOWED_OWNERS/);
  assert.equal(appOwnerProblem(['me','team'],{command,params,body:{owner:'TEAM'}}),null);
  for(const field of ['allow_forking','is_template']){
    const c=catalog().get('update-a-repository');
    const args={params:{owner:'me',repo:'base'},publicRepo:true,body:{description:'new',[field]:true}};
    assert.equal(effectiveCommand(c,args).risk,5);
    assert.equal(effectiveCommand(c,args,true).risk,3);
    assert.equal(effectiveCommand(c,{...args,body:{...args.body,visibility:'public'}},true).risk,5);
  }
});

test('6j: manifest defaults public, allows private and refuses redirects with a 10 s abort signal',async t=>{
  const env=fixture();
  for(const flag of [undefined,true,false]){
    const result=await manifestStart(env,{name:'test',app_name:'example',public:flag},{origin:'https://example.test'});
    assert.equal(result.manifest.public,flag??true);
  }
  const timeout=t.mock.method(AbortSignal,'timeout',()=>new AbortController().signal);
  const redirect=async(url,init)=>{
    assert.equal(init.redirect,'manual');assert.ok(init.signal instanceof AbortSignal);
    return new Response(null,{status:307});
  };
  await assert.rejects(appFetch(redirect,'https://example.test',{redirect:'follow'}),/redirect/);
  await assert.rejects(convertManifest('example-code',redirect),/redirect/);
  assert.deepEqual(timeout.mock.calls.map(c=>c.arguments[0]),[10000,10000]);
});

test('6j: do not poll at capacity; revoke dropped token and retain state on lookup or persistence failure',async()=>{
  const env=fixture(),t={name:'fixture',client_id:'client',client_secret:await sealToken(env.RUNNER_KEY,'fixture-secret')};
  let lookup=false,calls=0,revoked=0;
  const fetchImpl=async(url,o)=>{
    calls++;assert.equal(o.redirect,'manual');assert.ok(o.signal);
    if(url.endsWith('/device/code'))return Response.json({device_code:'inert'});
    if(url.endsWith('/access_token'))return Response.json({access_token:'new-value'});
    if(url.endsWith('/user'))return lookup?Response.json({login:'guest'}):new Response(null,{status:401});
    assert.equal(o.method,'DELETE');assert.equal(url,'https://api.github.com/applications/client/token');
    assert.equal(JSON.parse(o.body).access_token,'new-value');revoked++;
    throw Error('revocation unavailable');
  };
  await deviceStart(env,{},t,{fetchImpl});
  t.user_tokens=Object.fromEntries(Array.from({length:20},(_,i)=>[i,{}]));
  assert.equal((await devicePoll(env,{},t,{fetchImpl})).status,400);assert.equal(calls,1);
  t.user_tokens={};
  assert.equal((await devicePoll(env,{},t,{fetchImpl})).status,400);assert.equal(revoked,1);
  lookup=true;
  await assert.rejects(devicePoll(env,{},t,{fetchImpl,save:async()=>{throw Error('not saved')}}),/not saved/);
  assert.equal(revoked,2);assert.ok(env.STATE.get(DEVICE_KV(t.name)));
  await devicePoll(env,{},t,{fetchImpl,save:async()=>assert.ok(env.STATE.get(DEVICE_KV(t.name)))});
  assert.equal(env.STATE.get(DEVICE_KV(t.name)),null);
});

test('6j: refresh warning preserves access until expiry and clears on success',async()=>{
  const env=fixture(),t={name:'fixture',client_id:'fixture',client_secret:await sealToken(env.RUNNER_KEY,'secret')};
  await storeUserToken(env,t,'me',{access_token:'old-value',refresh_token:'inert',expires_in:600});
  const expires=t.user_tokens.me.expires;
  assert.equal(await refreshUserTokens(env,t,{fetchImpl:async()=>Response.json({error:'invalid_grant'})}),true);
  assert.equal(userTokensView(t)[0].refresh_failed,true);
  assert.deepEqual((await userTokensForRunner(env,t)).me,{token:'old-value',expires});
  await refreshUserTokens(env,t,{fetchImpl:async()=>Response.json({access_token:'new-value'})});
  assert.ok(!userTokensView(t)[0].refresh_failed);
  assert.equal((await userTokensForRunner(env,t)).me.token,'new-value');
});

test('6j: shared credential patterns distinguish npm, Stripe, PGP, JWT and long App tokens from base64',()=>{
  const clean=value=>PATTERNS.reduce((text,[,pattern])=>text.replace(pattern,'[hidden]'),value);
  const encode=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt=[encode({alg:'RS256'}),encode({sub:'example'}),'x'.repeat(43)].join('.');
  for(const value of ['npm_'+'x'.repeat(36),'sk_live_'+'x'.repeat(24),'rk_test_'+'x'.repeat(32),
    '-----BEGIN PGP PRIVATE KEY BLOCK-----\nexample\n-----END PGP PRIVATE KEY BLOCK-----',jwt,
    'ghs_'+'x'.repeat(5000),'ghu_'+'x'.repeat(5000)])assert.equal(clean(value),'[hidden]');
  for(const data of [encode({key:'value'}),Buffer.alloc(5000,254).toString('base64'),'eyJ0ZXN0IjoxfQ==','plain.text.example'])
    assert.equal(clean(data),data);
});
