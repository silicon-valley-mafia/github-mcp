import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler,ghRetryStats,makeGh} from '../aggregator.mjs';
import {buildHandler} from '../server.mjs';
import {fakeExchange} from '../local-core.mjs';
import {withCallContext} from '../call-context.mjs';
import {decide} from '../local-rules.mjs';
import {normalizeProfile,toolScopeHeader} from '../../worker/src/profiles.js';
import {scratchRoot,uploadDir} from '../paths.mjs';
import {logKeepConfig,makeLogKeeper} from '../log-keeper.mjs';
import {liveLogConfig,makeLiveLog} from '../live-log.mjs';

const runnerKey='fixture';
async function call(h,name,args={},headers={}){
  const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
  const x=fakeExchange(body,{'x-runner-key':runnerKey,'x-mcp-conn':'test',...headers});
  await withCallContext(h.http)(x.req,x.res);
  return JSON.parse((await x.result()).body);
}
test('6i: restricted inventory uses all allow/deny layers, tier and App visibility across views',async t=>{
  const h=buildHandler({runnerKey,token:'fixture',remote:null});
  t.after(()=>h.downloads.close());
  const profile=normalizeProfile({tier:'read-only',allow_tools:['server_info','list_files','read_blob','commit_files','full_app'],deny_tools:['read_*']});
  const scope=toolScopeHeader([profile]);
  const get=async(headers,view)=>{
    const r=await call(h,'server_info',view?{view}:{},headers);
    assert.equal(r.result.isError,false);
    return JSON.parse(r.result.content[0].text).own_tools.sort();
  };
  for(const view of [undefined,['tools'],['full'],['rate','tools']]){
    assert.deepEqual(await get({'x-mcp-tool-scope':scope},view),['list_files','server_info']);
    assert.deepEqual(await get({'x-mcp-tool-scope':scope,'x-mcp-machine-scope':toolScopeHeader([
      normalizeProfile({tier:'full',deny_tools:['list_files']})])},view),['server_info']);
    assert.deepEqual(await get({'x-mcp-tool-scope':'bad'},view),[]);
    assert.deepEqual(await get({},view),[]);
    assert.ok((await get({'x-mcp-info-owner':'1'},view)).includes('commit_files'));
  }
  const msg={method:'tools/call',params:{name:'server_info',arguments:{}}};
  assert.deepEqual(await get({'x-mcp-tool-scope':toolScopeHeader([profile],true)}),
    ['full_app','list_files','server_info']);
  const doc={connections:{test:normalizeProfile({tier:'read-write',allow_tools:['server_info','commit_files','read_blob']})}};
  assert.deepEqual(await get(decide(doc,'test',msg).headers),['commit_files','read_blob','server_info']);
  const cap=normalizeProfile({tier:'read-only',deny_tools:['read_blob']});
  assert.deepEqual(await get(decide({...doc,all:cap},'test',msg).headers),['server_info']);
});

test('6i: system errors log detail only on runner, including hosted and outer catches',async t=>{
  const logs=[];
  t.mock.method(console,'error',line=>logs.push(line));
  const fail=()=>{throw Object.assign(Error('open /home/fixture-private/file'),{code:'ENOENT'})};
  const h=createHandler({runnerKey,tools:{list_files:fail},remote:{call:m=>m.method==='tools/list'?
    {id:m.id,result:{tools:[{name:'remote_fixture'}]}}:fail()},callOfficialImpl:(_u,_t,m)=>m.method==='tools/list'?
    {id:m.id,result:{tools:[{name:'official_fixture'}]}}:fail()});
  for(const name of ['list_files','remote_fixture','official_fixture']){
    const r=await call(h,name);
    const text=r.error?.message??r.result.content[0].text;
    assert.match(text,/System operation failed \(ENOENT\)/);
    assert.doesNotMatch(text,/fixture-private/);
  }
  assert.equal(logs.filter(line=>line.includes('fixture-private')).length,3);
});

test('6i: refusal and partial-result paths use placeholders; successful exact bytes are unchanged',async()=>{
  const detail=`${uploadDir()}/piece and ${scratchRoot()}/work`;
  const h=createHandler({runnerKey,tools:{
    list_files:()=>{throw Error('refused '+detail)},
    write_binary:()=>({outcome_unknown:true,error:detail}),
    read_blob:()=>({text:detail}),
    gh_run:()=>({exit_code:1,stderr:detail})
  }});
  for(const name of ['list_files','write_binary']){
    const r=await call(h,name);
    assert.equal(r.result.isError,true);
    assert.match(r.result.content[0].text,/<uploads>\/piece and <scratch>\/work/);
    if(name==='write_binary')assert.equal(r.result._meta.outcome_unknown,true);
  }
  const r=await call(h,'read_blob');
  assert.equal(JSON.parse(r.result.content[0].text).text,detail);
  const shell=await call(h,'gh_run');
  assert.equal(JSON.parse(shell.result.content[0].text).stderr,'<uploads>/piece and <scratch>/work');
});

test('6i: actionable retry guidance survives system codes and causes',async()=>{
  for(const unknown of [true,false]){
    const meta=unknown?{outcome_unknown:true,commit:'abc',code:'EIO'}:
      {code:'QUEUE_TIMEOUT',retry_after_s:3,cause:{code:'ETIMEDOUT'}};
    const h=createHandler({runnerKey,tools:{write_binary:()=>{
      throw Object.assign(Error(`Check before retrying: ${uploadDir()}/piece`),meta);
    }}});
    const {result}=await call(h,'write_binary');
    assert.equal(result.content[0].text,'Check before retrying: <uploads>/piece');
    if(unknown)assert.deepEqual(result._meta,{outcome_unknown:true,commit:'abc'});
    else assert.equal(result._meta.retry_after_s,3);
  }
});

test('6i: keeper, live-log and network retry diagnostics scrub before retention',async()=>{
  const token='ghp_'+'a'.repeat(36);
  const fail=async()=>{throw Object.assign(Error(`cannot read /private/fixture ${token}`),{status:503})};
  const env={LOG_KEEP_REPO:'me/logs',GITHUB_REPOSITORY:'me/r',LOG_KEEP_WORKFLOW:'runner.yml',GITHUB_RUN_ID:'12',RUNNER_LOG_FILES:'fixture'};
  const keeper=makeLogKeeper({config:logKeepConfig(env),gh:fail,commit:fail});
  await keeper.sweep();
  const live=makeLiveLog({config:liveLogConfig(env),gh:fail,commit:fail});
  await live.upload();
  for(const stats of [keeper.stats(),live.stats()]){
    assert.match(stats.last_error,/^HTTP 503:/);
    assert.doesNotMatch(stats.last_error,/fixture|ghp_/);
  }
  const gh=makeGh('fixture',fail,{sleep:async()=>{},retries:1});
  await assert.rejects(gh('GET',`/repos/o/r/contents/${token}?private=fixture`));
  assert.equal(ghRetryStats.last.why,'network');
  assert.match(ghRetryStats.last.path,/^\/repos\/o\/r\/contents\/\[redacted/);
  assert.doesNotMatch(JSON.stringify(ghRetryStats.last),/fixture|ghp_/);
  await assert.rejects(gh('GET',`${uploadDir()}/piece`));
  assert.equal(ghRetryStats.last.path,'<uploads>/piece');
});
