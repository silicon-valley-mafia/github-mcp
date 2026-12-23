import test from 'node:test';
import assert from 'node:assert/strict';
import {makeTokenPool} from '../token-pool.mjs';
import {makeExtraTokens} from '../extra-tokens.mjs';
import {makeConnectApp,withConnect} from '../connect-app.mjs';
import {buildHandler} from '../server.mjs';
import {withCallContext,runWithContext} from '../call-context.mjs';
import {makeLineHandler} from '../local-core.mjs';
import {decide} from '../local-rules.mjs';
import {normalizeProfile} from '../../worker/src/profiles.js';
import {sampleRate} from '../rate.mjs';

test('server_info owner, full, read-write, read-only, scoped PAT, App and Connect totals',async t=>{
  const env={ALLOWED_OWNERS:'di-kun,account-xt,silicon-valley-mafia'};
  const extra=makeExtraTokens({env,local:true});
  const app={kind:'app',name:'fullapp',appId:'6220612',slug:'svm-mcp-full',login:'fixture[bot]',enabled:true,
    repos:new Map(),insts:new Map(),seen:[],approved:new Set(),users:new Map(),scope:[],use:'off'};
  extra._list.set(app.name,app);
  const pat={name:'helper',login:'account-xt',enabled:true,scope:['account-xt/visible'],use:'full',
    repos:new Map([['account-xt/visible',{}],['account-xt/private',{}]])};
  extra._list.set('helper',pat);
  const sample=(x,n)=>sampleRate(x,{'x-ratelimit-limit':5000,'x-ratelimit-remaining':n,'x-ratelimit-reset':2000000000},100);
  sample(pat,400);
  for(const [id,login] of [['90001','account-xt'],['90002','silicon-valley-mafia']]){
    const x={id,login,perms:{issues:'write'},token:'secret-'+id};
    app.insts.set(id,x);app.approved.add(id+':'+login);
    app.repos.set(login+'/visible',{inst:id});sample(x,login==='account-xt'?100:200);
  }
  const accounts=['di-kun','account-xt','silicon-valley-mafia'];
  const connect=makeConnectApp({appId:'6158491',appKey:'fixture',workerUrl:'https://fixture.invalid',runnerKey:'runner-fixture',
    ownOwners:()=>['silicon-valley-mafia'],jwt:()=> 'synthetic',mask:()=>{},local:true,
    fetchImpl:async url=>{
      if(url.includes('/app/installations?'))return Response.json(accounts.map((login,i)=>({id:80001+i,account:{login},permissions:{contents:'read'}})));
      if(url.endsWith('/runner/connect'))return Response.json({approved:[{id:'80001',account:'di-kun'},{id:'80003',account:'silicon-valley-mafia'}]});
      if(url.endsWith('/access_tokens'))return Response.json({token:'synthetic-installation'},{status:201});
      if(url.includes('/installation/repositories'))return Response.json({repositories:[{full_name:'di-kun/visible'}]});
      return Response.json({});
    }});
  await connect.init();sample(connect._insts.get('80001'),300);
  const pool=makeTokenPool({primary:'fixture-token',env,extras:withConnect(extra,connect)});
  pool.observe('primary',{'x-ratelimit-limit':'5000','x-ratelimit-remaining':'500'},200,'');
  const runnerKey='fixture-runner';
  const h=buildHandler({runnerKey,token:'fixture-token',pool,remote:null});
  t.after(()=>h.downloads.close());
  const serve=withCallContext(h.http);
  const read=async(profile,all,view)=>{
    if(profile)serve.localRules={decide:(id,m)=>decide({connections:{[id]:normalizeProfile(profile)},default_tier:'read-only',all},id,m)};
    else delete serve.localRules;
    let reply;
    await makeLineHandler({serve,runnerKey,conn:'local',write:r=>{reply=r;}})(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'server_info',arguments:{view},_meta:{'x-mcp-info-owner':'1','x-mcp-rate-scope':'*'}}}));
    return JSON.parse(reply.result.content[0].text);
  };
  for(const p of [null,{tier:'full',repos:['di-kun/visible'],token_access:['main']}]){
    const result=await read(p);
    assert.equal(result.rate.identities.length,7);
    assert.equal(result.rate.identities.filter(x=>x.app_id==='6158491').length,3);
    assert.equal(result.rate.identities.filter(x=>x.app_id==='6220612').length,2);
    assert.deepEqual(result.tokens.extra.connect_app.installations.map(x=>String(x.id)),['80001','80002','80003']);
    assert.deepEqual(result.tokens.extra.tokens.find(x=>x.name==='helper').scope,pat.scope);
    assert.doesNotMatch(JSON.stringify(result),/secret-900/);
  }
  const check=async(p,names,remaining,all)=>{
    const result=await read(p,all);
    assert.deepEqual(result.rate.identities.map(x=>x.name),names);
    assert.equal(result.rate.totals.remaining,remaining);
    const selected=await read(p,all,['summary','rate','apps','tokens','logs','health','usage','tools']);
    assert.deepEqual(selected.rate,result.rate);
    assert.equal(selected.rate_totals.remaining,remaining);
    assert.deepEqual(selected.apps,result.rate.identities.filter(x=>x.kind!=='pat'));
    assert.deepEqual([...selected.tokens.sources,...selected.tokens.extra.tokens],result.rate.identities);
    assert.equal(selected.lowest_remaining?.remaining??null,names.length?Math.min(...result.rate.identities.map(x=>x.remaining)):null);
    assert.doesNotMatch(JSON.stringify(selected),/90001|80001|installation_id|permissions|secret-900|private|audit_log|runner_calls_last_hour/);
    assert.doesNotMatch(JSON.stringify(result),/installation_id|90001|80001|private|secret-900|runner_calls_last_hour|allowed_owners|silicon-valley-mafia/);
  };
  const {apps}=await read(null,null,'apps');
  assert.equal(apps.length,5);
  assert.equal(apps.find(x=>x.app_id==='6220612').permissions.issues,'write');
  assert.equal(apps.find(x=>x.account==='di-kun').installation_id,'80001');
  assert.doesNotMatch(JSON.stringify(apps),/secret-900/);
  for(const pin of ['user','reserve'])await runWithContext({tokenChoice:pin,tokens:'*'},async()=>{
    for(const owner of ['di-kun','account-xt']){
      const target={owner,repo:'visible'};
      assert.equal(await pool.extraFor(target),null);
      assert.equal(pool.ruleToken(target),null);
    }
    const scope={pin,repos:[['di-kun/visible','account-xt/visible']]};
    const names=()=>pool.visibleRate(scope).identities.map(x=>x.name);
    const primary=pin==='user'?['primary']:[];
    assert.deepEqual(names(),primary);
    scope.fullApp={name:'fullapp',owners:['account-xt']};
    assert.deepEqual(names(),[...primary,'fullapp']);
  });
  await check({tier:'read-only',repos:['di-kun/*']},['primary'],500);
  await check({tier:'read-only',repos:['unrelated/repo']},[],null);
  await check({tier:'read-write',repos:['di-kun/visible']},['primary','app:di-kun'],800);
  await check({tier:'read-write',repos:['account-xt/visible']},['primary','helper'],900);
  await check({tier:'read-write',repos:['account-xt/private'],token_access:['helper']},[],null);
  await check({tier:'read-only',repos:['account-xt/*'],token_access:['fullapp:account-xt']},['fullapp'],100);
  await check({tier:'read-write',repos:['di-kun/*'],token_choice:'user'},['primary'],500);
  await check({tier:'read-only',repos:['account-xt/*'],token_access:['app:*']},[],null);
  await check({tier:'read-write',repos:['account-xt/*'],token_access:['helper']},[],null,{tier:'read-only',repos:['account-xt/private']});
});
