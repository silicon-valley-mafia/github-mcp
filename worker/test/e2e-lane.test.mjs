import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{_resetMemory} from '../src/index.js';
import {keyId} from '../src/profiles.js';
import {harness,totals} from '../../scripts/e2e-lane.mjs';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const origin='https://fixture-only.trycloudflare.com';
const config={MCP_KEY:'synthetic-client-only',RUNNER_KEY:'synthetic-runner-only',WORKER_URL:'https://fixture.invalid',E2E_WORKER_SAMPLE:'0'};
const context={'x-mcp-conn':'0123456789abcdef','x-mcp-code-guard':'off'};
const registration={available:true,origin,run:'42',context};
const auth={authorization:'Bearer '+config.MCP_KEY,'x-mcp-test':'1','content-type':'application/json'};
function params(name,args={}){
  return {method:'POST',headers:auth,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})};
}
function fixture(){
  _resetMemory();
  const store=new Map([['runner',{url:origin,run_id:'42',at:Date.now()}]]);
  const env={...config,AUDIT:'off',STATE:{
    get:async k=>store.get(k)??null,put:async(k,v)=>store.set(k,JSON.parse(v)),delete:async k=>store.delete(k)
  }};
  const send=(path,init)=>worker.fetch(new Request(config.WORKER_URL+path,init),env,{waitUntil(){}});
  return {env,store,send};
}
test('ordinary health never discovers; require both credentials and unrestricted public Actions runner',async()=>{
  const {env,store,send}=fixture();
  const headers={...auth,'x-runner-key':env.RUNNER_KEY,'x-e2e-discovery':'1'};
  const check=async h=>(await send('/health',{headers:h})).json();
  for(const field of ['authorization','x-runner-key','x-e2e-discovery']){
    const h={...headers}; delete h[field];
    assert.ok(!JSON.stringify(await check(h)).includes(origin));
  }
  const data=await check(headers);
  assert.ok(data.available && data.origin===origin);
  assert.equal(data.context['x-mcp-conn'],await keyId(env.MCP_KEY));
  assert.ok(!Object.values(data.context).includes(env.RUNNER_KEY));
  assert.ok(!('x-mcp-workflows' in data.context));
  for(const delta of [{run_id:'local'},{transport:'vpc'},{url:'https://invalid.invalid'}]){
    const f=fixture();
    Object.assign(f.store.get('runner'),delta);
    assert.equal((await (await f.send('/health',{headers})).json()).available,false);
  }
  const restricted=fixture();
  restricted.store.set('profiles',{seeded:true,connections:{[await keyId(env.MCP_KEY)]:{tier:'read-only'}}});
  assert.equal((await (await restricted.send('/health',{headers})).json()).available,false);
});
test('real Worker lane translates a simulated queue refusal into a retry hint',async t=>{
  const {send}=fixture();
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:429,headers:{'retry-after':'3'}}));
  const r=await send('/mcp',params('get_me'));
  assert.match(await r.text(),/RUNNER_BUSY/);
  assert.ok(Number(r.headers.get('retry-after'))>0);
});
function simulate(options={}){
  const log=[],calls=[];
  const route=harness({...config,...options.env},async (url,init)=>{
    const headers=new Headers(init.headers);
    if(url.endsWith('/health'))return Response.json(options.discovery??registration);
    if(url.endsWith('/status'))return Response.json({run_id:options.run??'42'});
    const direct=url.startsWith(origin);
    calls.push({direct,body:init.body,headers,redirect:init.redirect});
    if(direct && options.fail)throw Error('fixture');
    return Response.json({ok:true},{status:direct?options.status||200:200});
  },label=>log.push(label));
  return {log,calls,call:(name,args)=>route(config.WORKER_URL+'/mcp',params(name,args))};
}
test('one discovery, no dropped calls, authenticated direct requests and pinned Worker probes',async()=>{
  const f=simulate();
  await f.call('get_user');
  await Promise.all(['get_issue','get_pull_request'].map(n=>f.call(n)));
  assert.deepEqual(f.log,['worker','discovery','probe','tunnel','tunnel']);
  for(const c of f.calls.slice(1)){
    assert.equal(c.redirect,'manual');
    assert.ok(c.headers.get('x-runner-key')===config.RUNNER_KEY && !c.headers.has('authorization'));
    assert.equal(c.headers.get('x-mcp-test'),'1');
    assert.equal(c.headers.get('x-mcp-conn'),context['x-mcp-conn']);
    assert.ok(!c.headers.has('x-mcp-workflows'));
  }
  for(const name of ['github','full_app','get_me','read_file_padded','git_push','wake_runner','delete_branch'])await f.call(name);
  await f.call('append_text',{path:'.github/workflows/test.yml'});
  assert.ok(f.calls.slice(3).every(c=>!c.direct));
  assert.equal(totals(f.log,10).over,false);
  assert.equal(totals(f.log,9).over,true);
});
test('unavailable, wrong run, untrusted host, missing auth and explicit worker keep all calls',async()=>{
  for(const opt of [{discovery:{}},{discovery:{...registration,origin:'https://other.invalid'}},{run:'9'},
    {env:{RUNNER_KEY:''}},{env:{E2E_LANE:'worker'}},{env:{E2E_WORKER_SAMPLE:'1'}},{env:{E2E_WORKER_SAMPLE:'get_me,get_user'}}]){
    const f=simulate(opt);
    for(let i=0;i<4;i++)await f.call('get_user');
    assert.equal(f.calls.length,4);
    assert.ok(f.calls.every(c=>!c.direct));
    assert.ok(f.log.filter(x=>x==='discovery').length<=1);
  }
});
test('runner auth refusal falls back; uncertain writes are not replayed',async()=>{
  const f=simulate({status:401,env:{E2E_LANE:'tunnel'}});
  for(let i=0;i<3;i++)await f.call('append_text');
  assert.deepEqual(f.log,['worker','discovery','probe','tunnel','fallback','worker','worker']);
  for(const opt of [{fail:true},{status:503},{status:302}]){
    const g=simulate(opt);
    await g.call('append_text');
    await assert.rejects(g.call('append_text'),/outcome unknown/);
    assert.equal(g.calls.length,2);
    await g.call('append_text');
    assert.equal(g.calls.at(-1).direct,false);
  }
});

test('default sample and maximum tunnel keep every call and every effect class',async()=>{
  for(const [env,expected] of [[{E2E_WORKER_SAMPLE:'0.1'},6],[{E2E_LANE:'tunnel'},3]]){
    const f=simulate({env});
    for(const name of ['get_me','append_text','delete_repository','get_issue']){
      for(let i=0;i<11;i++)await f.call(name,{number:i});
    }
    assert.equal(f.calls.length,44);
    assert.equal(f.calls.filter(c=>!c.direct).length,11+expected);
    for(const i of [0,11,22,33])assert.equal(f.calls[i].direct,false);
    for(let i=0;i<44;i++)assert.equal(JSON.parse(f.calls[i].body).params.arguments.number,i%11);
  }
});

test('CLI reports counts on budget failure and redacts both credentials and endpoints',t=>{
  const dir=mkdtempSync(join(tmpdir(),'g7-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=fileURLToPath(new URL('../../scripts/e2e-client.mjs',import.meta.url));
  const env={...config,E2E_LEDGER:join(dir,'ledger'),E2E_WORKER_BUDGET:'1',GITHUB_STEP_SUMMARY:join(dir,'summary')};
  writeFileSync(env.E2E_LEDGER,'worker\ndiscovery\nprobe\ntunnel\nfallback\n');
  const report=spawnSync(process.execPath,[file,'report'],{env,encoding:'utf8'});
  assert.equal(report.status,1);
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY,'utf8'),/Worker requests 2 .*Worker fallback.*budget exceeded/);
  const secrets=[config.MCP_KEY,config.RUNNER_KEY,config.WORKER_URL,origin];
  const scrub=spawnSync(process.execPath,[file,'scrub'],{env,input:secrets.join(' '),encoding:'utf8'});
  assert.equal(scrub.status,0);
  assert.ok(secrets.every(value=>!scrub.stdout.includes(value)&&!scrub.stderr.includes(value)));
});
