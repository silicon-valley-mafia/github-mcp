import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{_resetMemory} from '../src/index.js';
import {keyId} from '../src/profiles.js';
import {auditRun,harness,totals} from '../../scripts/e2e-lane.mjs';
import {sideDns} from '../../scripts/e2e-side-dns.mjs';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const origin='https://fixture-only.trycloudflare.com';
const config={MCP_KEY:'synthetic-client-only',E2E_TUNNEL_KEY:'synthetic-tunnel-only',WORKER_URL:'https://fixture.invalid',E2E_WORKER_SAMPLE:'0'};
const registration={available:true,origin,run:'42'};
const auth={authorization:'Bearer '+config.MCP_KEY,'x-mcp-test':'1','content-type':'application/json'};
function params(name,args={}){
  return {method:'POST',headers:auth,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})};
}
function fixture(){
  _resetMemory();
  const store=new Map([['runner',{url:origin,run_id:'42',at:Date.now()}]]);
  const env={...config,RUNNER_KEY:'synthetic-normal-runner',AUDIT:'off',STATE:{
    get:async k=>store.get(k)??null,put:async(k,v)=>store.set(k,JSON.parse(v)),delete:async k=>store.delete(k)
  }};
  const send=(path,init)=>worker.fetch(new Request(config.WORKER_URL+path,init),env,{waitUntil(){}});
  return {env,store,send};
}
test('ordinary health never discovers; require both credentials and unrestricted Actions runner',async t=>{
  const {env,store,send}=fixture();
  const opens=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    opens.push([url,init.method,init.redirect,init.headers['x-e2e-primary'],init.headers['x-e2e-run']]);
    return Response.json({primary:true,run:'42'});
  });
  const headers={...auth,'x-e2e-tunnel-key':env.E2E_TUNNEL_KEY,'x-e2e-discovery':'1'};
  const check=async h=>(await send('/health',{headers:h})).json();
  for(const field of ['authorization','x-e2e-tunnel-key','x-e2e-discovery','x-mcp-test']){
    const h={...headers}; delete h[field];
    assert.ok(!JSON.stringify(await check(h)).includes(origin));
  }
  const data=await check(headers);
  assert.ok(data.available && data.origin===origin);
  assert.deepEqual(Object.keys(data).sort(),['available','origin','run']);
  assert.equal((await check({...headers,'x-e2e-tunnel-key':env.RUNNER_KEY})).available,false);
  store.set('profiles',{seeded:true,paused:{ids:[]},connections:{[await keyId(env.MCP_KEY)]:{tier:'full'}}});
  assert.equal((await check(headers)).available,false);
  env.PROFILES='off';
  assert.equal((await check(headers)).available,false);
  for(const delta of [{run_id:'local'},{transport:'vpc'},{url:'https://invalid.invalid'}]){
    const f=fixture();
    Object.assign(f.store.get('runner'),delta);
    assert.equal((await (await f.send('/health',{headers})).json()).available,false);
  }
  const restricted=fixture();
  restricted.store.set('profiles',{seeded:true,connections:{[await keyId(env.MCP_KEY)]:{tier:'read-only'}}});
  assert.equal((await (await restricted.send('/health',{headers})).json()).available,false);
  assert.deepEqual(opens,[[origin+'/e2e/open','POST','manual','1','42']]);
});
test('VPC discovery opens a side endpoint through the correct binding; client masks and uses only that endpoint',async()=>{
  const {env,store,send}=fixture();
  const main={transport:'vpc',slot:'h',url:'vpc://h/42',run_id:'42',at:Date.now()};
  store.set('runner',{...main});
  const log=[],masks=[],paths=[],direct=[];
  const ok=()=>Response.json({jsonrpc:'2.0',id:1,result:{content:[]}});
  env.RUNNER_VPC_H={fetch:async(url,init)=>{
    const path=new URL(url).pathname;
    paths.push(path);
    const h=new Headers(init.headers);
    assert.equal(h.get('x-runner-key'),env.RUNNER_KEY);
    if(path==='/mcp')return ok();
    assert.equal(path,'/e2e/open');
    assert.equal(init.method,'POST');
    assert.equal(init.redirect,'manual');
    assert.equal(h.get('x-e2e-run'),'42');
    assert.equal(h.get('x-e2e-tunnel-key'),config.E2E_TUNNEL_KEY);
    assert.equal(h.get('x-mcp-test'),'1');
    assert.ok(!h.has('authorization'));
    return Response.json({origin,run:'42'});
  }};
  const route=harness(config,async(url,init)=>{
    if(url.startsWith(config.WORKER_URL))return send(new URL(url).pathname,init);
    assert.deepEqual(masks,[origin,new URL(origin).hostname]);
    assert.equal(new URL(url).origin,origin);
    const h=new Headers(init.headers);
    assert.ok(!h.has('x-runner-key')&&!h.has('authorization'));
    assert.equal(h.get('x-e2e-tunnel-key'),config.E2E_TUNNEL_KEY);
    direct.push(new URL(url).pathname);
    if(direct.length===1)throw Error('DNS not ready');
    return url.endsWith('/status')?Response.json({run_id:'42'}):ok();
  },(k,n)=>log.push(n?`${k}:${n}`:k),v=>masks.push(v));
  for(const n of ['get_issue','list_issues','get_me']){
    const r=await route(config.WORKER_URL+'/mcp',params(n));
    assert.equal(r.status,200);
  }
  assert.deepEqual(log,['worker','discovery','probe','probe','tunnel:list_issues','worker']);
  assert.deepEqual(paths,['/mcp','/e2e/open','/mcp']);
  assert.deepEqual(direct,['/status','/status','/mcp']);
  assert.deepEqual(store.get('runner'),main);
  assert.ok(!(await (await send('/health',{})).text()).includes(origin));
});

test('VPC control unavailable, wrong run or untrusted origin fails closed; no opens before policy checks',async()=>{
  const {env,store,send}=fixture();
  store.set('runner',{transport:'vpc',url:'vpc://default/42',run_id:'42',at:Date.now()});
  const headers={...auth,'x-e2e-tunnel-key':env.E2E_TUNNEL_KEY,'x-e2e-discovery':'1'};
  const check=async h=>(await send('/health',{headers:h})).json();
  let count=0;
  for(const response of [()=>{throw Error('offline')},()=>new Response(null,{status:503}),
    ()=>Response.json({origin,run:'42'},{status:302,headers:{location:origin}}),
    ()=>Response.json({origin,run:'41'}),()=>Response.json({origin:'https://invalid.invalid',run:'42'})]){
    env.RUNNER_VPC={fetch(){count++;return response()}};
    assert.deepEqual(await check(headers),{available:false});
  }
  assert.equal(count,5);
  for(const field of ['authorization','x-e2e-tunnel-key','x-mcp-test']){
    assert.equal((await check({...headers,[field]:'wrong'})).available,false);
  }
  env.MCP_KEY=config.MCP_KEY+','+env.E2E_TUNNEL_KEY;
  assert.equal((await check(headers)).available,false);
  env.MCP_KEY=config.MCP_KEY;
  store.set('profiles',{seeded:true,paused:{ids:[]},connections:{}});
  assert.equal((await check(headers)).available,false);
  assert.equal(count,5);
});
test('real Worker lane translates a simulated queue refusal into a retry hint',async t=>{
  const {send}=fixture();
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:429,headers:{'retry-after':'3'}}));
  const r=await send('/mcp',params('get_me'));
  assert.match(await r.text(),/RUNNER_BUSY/);
  assert.ok(Number(r.headers.get('retry-after'))>0);
});
function simulate(options={}){
  const log=[],calls=[],masks=[];
  let probes=0;
  const route=harness({...config,...options.env},async (url,init)=>{
    const headers=new Headers(init.headers);
    if(url.endsWith('/health')){
      assert.ok(headers.get('x-e2e-tunnel-key')===config.E2E_TUNNEL_KEY);
      assert.ok(!headers.has('x-runner-key'));
      if(++probes>options.stopAfter)return Response.json({available:false});
      return Response.json(options.discovery??registration);
    }
    if(url.endsWith('/status'))return Response.json({run_id:options.run??'42'});
    const direct=url.startsWith(origin);
    calls.push({direct,body:init.body,headers,redirect:init.redirect});
    if(direct && options.fail)throw Error('fixture');
    return Response.json({id:1,jsonrpc:'2.0',result:{isError:direct && !!options.refuse}},{status:direct?options.status||200:200});
  },(label,name)=>log.push(name?`${label}:${name}`:label),s=>masks.push(s));
  return {log,calls,masks,call:(name,args)=>route(config.WORKER_URL+'/mcp',params(name,args))};
}
test('DoH accepts 64 KiB and cancels an oversized streamed reply before parsing',async()=>{
  for(const n of [65536,65537]){
    let cancelled=false;
    const reply=new Response(new ReadableStream({
      start(c){
        c.enqueue(Buffer.from('{"Status":0}'.padEnd(65536)));
        if(n===65536)c.close();else c.enqueue(Buffer.from(' '));
      },cancel(){cancelled=true}
    }));
    const direct=sideDns(async()=>reply,()=>assert.fail('no addresses'))(origin);
    await assert.rejects(direct(origin+'/status',{}),n===65536?/No public answer/:/too large/);
    assert.equal(cancelled,n>65536);
  }
});

test('side DNS failure: DoH resolves only the masked name, then status and reads use verified HTTPS',async()=>{
  const paths=[],queries=[],notes=[],masks=[],ledger=[];
  const host=new URL(origin).hostname;
  const send=async(url,init)=>{
    if(url.endsWith('/health'))return Response.json({...registration,side:true});
    if(url===origin+'/status')throw Object.assign(Error('fixture'),{cause:{code:'ENOTFOUND'}});
    if(url===config.WORKER_URL+'/mcp')return Response.json({id:1,result:{content:[]}});
    queries.push({url,init,masked:masks.includes(host)});
    return Response.json({Status:0,Answer:[{name:host+'.',type:1,data:'104.16.0.1'}]});
  };
  const request=(url,options,respond)=>{
    const req=new EventEmitter();
    req.end=body=>options.lookup(url.hostname,{all:true},(error,addresses)=>{
      if(error)return req.emit('error',error);
      paths.push({url,options,addresses,body});
      const data=body?{jsonrpc:'2.0',id:1,result:{content:[]}}:{run_id:'42'};
      respond(Object.assign(Readable.from([Buffer.from(JSON.stringify(data))],{objectMode:false}),
        {statusCode:200,headers:{'content-type':'application/json'}}));
    });
    return req;
  };
  const route=harness(config,send,k=>ledger.push(k),v=>masks.push(v),{
    sideDns:sideDns(send,request),sleep:async()=>{},note:s=>notes.push(s)
  });
  for(const name of ['get_issue','list_issues','get_issue'])await route(config.WORKER_URL+'/mcp',params(name));
  assert.deepEqual(ledger,['worker','discovery','probe','probe','tunnel','tunnel']);
  assert.equal(queries.length,1);
  const q=queries[0];
  assert.ok(q.masked);
  assert.equal(new URL(q.url).hostname,'1.1.1.1');
  assert.equal(new URL(q.url).searchParams.get('name'),host);
  assert.deepEqual([...new Headers(q.init.headers)],[['accept','application/dns-json']]);
  assert.equal(q.init.redirect,'error');
  assert.equal(q.init.body,undefined);
  assert.deepEqual(paths.map(x=>x.url.pathname),['/status','/mcp','/mcp']);
  for(const {url,options,addresses} of paths){
    assert.equal(url.origin,origin);
    assert.notEqual(options.rejectUnauthorized,false);
    assert.deepEqual(addresses,[{address:'104.16.0.1',family:4}]);
    assert.equal(options.headers['x-e2e-tunnel-key'],config.E2E_TUNNEL_KEY);
    assert.equal(options.headers['x-mcp-test'],'1');
    assert.ok(!options.headers.authorization&&!options.headers['x-runner-key']);
  }
  assert.deepEqual(notes,['side run 42 probe 1: DNS','side run 42 probe 2: DoH HTTP 200 ready']);
});

test('DoH remains bound to one discovered side origin across the 50-call checkpoint',async()=>{
  const second='https://other-fixture.trycloudflare.com';
  let health=0,probes=0,factories=0,reads=0;
  const ok=()=>Response.json({jsonrpc:'2.0',id:1,result:{content:[]}});
  const route=harness(config,async url=>{
    if(url.endsWith('/health')){
      health++;
      return Response.json({available:true,origin:health<3?origin:second,run:health<3?'42':'43',side:true});
    }
    if(url===origin+'/status')throw Object.assign(Error('fixture'),{code:'ENOTFOUND'});
    if(url===second+'/status')return Response.json({run_id:'43'});
    return ok();
  },()=>{},()=>{},{sleep:async()=>{},sideDns:host=>{
    factories++;
    assert.equal(host,origin);
    return async url=>{
      assert.equal(new URL(url).origin,origin);
      if(url.endsWith('/status')){probes++;return Response.json({run_id:'42'})}
      reads++;
      return ok();
    };
  }});
  for(let i=0;i<102;i++)await route(config.WORKER_URL+'/mcp',params('get_issue'));
  assert.deepEqual({health,probes,factories,reads},{health:3,probes:2,factories:1,reads:100});
});

test('unusable DoH answers never connect or leak raw errors; Worker fallback stays available',async()=>{
  for(const answer of [[],[{name:'other.invalid',type:1,data:'104.16.0.1'}],
    [{name:new URL(origin).hostname,type:1,data:'127.0.0.1'}]]){
    let connections=0;
    const log=[],notes=[];
    const send=async url=>{
      if(url.endsWith('/health'))return Response.json({...registration,side:true});
      if(url.endsWith('/status'))throw Object.assign(Error(origin),{code:'EAI_AGAIN'});
      if(url.startsWith(config.WORKER_URL))return Response.json({id:1,result:{content:[]}});
      return Response.json({Status:0,Answer:answer});
    };
    const route=harness(config,send,k=>log.push(k),()=>{},{
      sideDns:sideDns(send,()=>{connections++;throw Error('unexpected')}),sleep:async()=>{},note:s=>notes.push(s)
    });
    for(let i=0;i<3;i++)await route(config.WORKER_URL+'/mcp',params('get_issue'));
    assert.equal(connections,0);
    assert.equal(log.filter(k=>k==='worker').length,3);
    assert.equal(log.filter(k=>k==='fallback').length,1);
    assert.ok(notes.some(s=>s.includes('DoH DNS')));
    assert.ok(notes.every(s=>!s.includes(origin)));
  }
});

function readiness(answers,side=true,probeMs=0) {
  const notes=[],log=[],waits=[],routes=[];
  let now=0;
  const route=harness(config,async(url,init)=>{
    if(url.endsWith('/health'))return Response.json({...registration,side});
    if(url.endsWith('/status')){
      assert.equal(init.redirect,'error');
      now+=probeMs;
      const answer=answers.shift();
      if(answer instanceof Error)throw answer;
      return answer;
    }
    routes.push(url.startsWith(origin)?'side':'worker');
    return Response.json({jsonrpc:'2.0',id:1,result:{content:[]}});
  },label=>log.push(label),()=>{},{
    note:text=>notes.push(text),now:()=>now,
    sleep:async ms=>{waits.push(ms);now+=ms}
  });
  return {notes,log,waits,routes,async run(){
    for(let i=0;i<3;i++)await route(config.WORKER_URL+'/mcp',params('get_issue'));
  }};
}

test('side readiness survives three transient failures without another Worker discovery or replay',async()=>{
  const error=Object.assign(Error(origin+config.E2E_TUNNEL_KEY),{cause:{code:'ENOTFOUND'}});
  const f=readiness([error,new Response(origin,{status:530}),new Response(null,{status:502}),
    Response.json({run_id:'42'})]);
  await f.run();
  assert.deepEqual(f.routes,['worker','side','side']);
  assert.deepEqual(f.waits,[1000,2000,4000]);
  assert.equal(f.log.filter(v=>v==='discovery').length,1);
  assert.equal(f.log.filter(v=>v==='probe').length,4);
  assert.deepEqual(f.notes,['side run 42 probe 1: DNS','side run 42 probe 2: HTTP 530',
    'side run 42 probe 3: HTTP 502','side run 42 probe 4: HTTP 200 ready']);
});

test('readiness never retries auth, wrong identity, malformed success or non-side failures',async()=>{
  for(const [response,reason,side] of [
    [new Response(null,{status:401}),'HTTP 401',true],
    [new Response(null,{status:403}),'HTTP 403',true],
    [Response.json({run_id:'9'}),'HTTP 200 wrong run',true],
    [new Response('invalid'),'HTTP 200 invalid reply',true],
    [new Response(null,{status:503}),'HTTP 503',false]
  ]){
    const f=readiness([response],side);
    await f.run();
    assert.deepEqual(f.waits,[]);
    assert.deepEqual(f.routes,['worker','worker','worker']);
    assert.deepEqual(f.notes,[`${side?'side':'primary'} run 42 probe 1: ${reason}`]);
  }
});

test('persistent side failure has a finite probe budget and never logs raw errors',async()=>{
  const f=readiness(Array.from({length:8},()=>Object.assign(Error(origin),{cause:{code:config.MCP_KEY}})));
  await f.run();
  assert.equal(f.notes.length,8);
  assert.ok(f.notes.every(x=>x.endsWith(': transport')));
  assert.equal(f.waits.reduce((sum,n)=>sum+n,0),27000);
  assert.deepEqual(f.routes,['worker','worker','worker']);
  assert.equal(f.log.filter(v=>v==='fallback').length,1);
});

test('slow timeouts use the same readiness deadline instead of stacking eight timeouts',async()=>{
  const f=readiness(Array.from({length:8},()=>new DOMException('fixture','TimeoutError')),true,8000);
  await f.run();
  assert.deepEqual(f.waits,[1000,2000]);
  assert.deepEqual(f.notes,[1,2,3].map(n=>`side run 42 probe ${n}: timeout`));
  assert.deepEqual(f.routes,['worker','worker','worker']);
});

test('one discovery, no dropped calls, authenticated direct requests and pinned Worker probes',async()=>{
  const f=simulate();
  await f.call('get_user');
  await Promise.all(['get_issue','get_pull_request'].map(n=>f.call(n)));
  assert.deepEqual(f.log,['worker','discovery','probe','tunnel:get_issue','tunnel:get_pull_request']);
  assert.ok(f.masks.includes(origin)&&f.masks.includes(new URL(origin).hostname));
  for(const c of f.calls.slice(1)){
    assert.equal(c.redirect,'manual');
    assert.ok(c.headers.get('x-e2e-tunnel-key')===config.E2E_TUNNEL_KEY && !c.headers.has('authorization'));
    assert.ok(!c.headers.has('x-runner-key'));
    assert.equal(c.headers.get('x-mcp-test'),'1');
    assert.ok(!c.headers.has('x-mcp-code-guard'));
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
    {env:{E2E_TUNNEL_KEY:''}},{env:{E2E_LANE:'worker'}},{env:{E2E_WORKER_SAMPLE:'1'}},{env:{E2E_WORKER_SAMPLE:'get_me,get_user'}}]){
    const f=simulate(opt);
    for(let i=0;i<4;i++)await f.call('get_user');
    assert.equal(f.calls.length,4);
    assert.ok(f.calls.every(c=>!c.direct));
    assert.ok(f.log.filter(x=>x==='discovery').length<=1);
  }
});
test('30 expected errors need no extra discovery; errors count toward 50 and Stop closes the side',async()=>{
  let time=0,run='42',sideOrigin=origin,stopped=false,malformed=false;
  const log=[],reasons=[];
  const route=harness(config,async(url,init)=>{
    if(url.endsWith('/health'))return Response.json({available:!stopped,side:true,origin:sideOrigin,run});
    if(url.endsWith('/status'))return Response.json({run_id:run});
    if(url.startsWith(config.WORKER_URL))return Response.json({id:1,result:{content:[]}});
    if(stopped)throw Error('side closed');
    assert.ok(url.startsWith(sideOrigin));
    if(malformed)return Response.json({id:999,result:{isError:true}});
    return Response.json({jsonrpc:'2.0',id:1,result:{isError:true}});
  },(label,name,reason)=>{log.push(label);if(reason)reasons.push('reason:'+reason)},()=>{},{now:()=>time});
  const read=()=>route(config.WORKER_URL+'/mcp',params('get_issue'));
  const count=k=>log.filter(x=>x===k).length;
  await read();
  for(let i=0;i<30;i++)assert.equal((await (await read()).json()).result.isError,true);
  assert.equal(count('discovery'),1);
  assert.equal(count('probe'),1);
  assert.equal(count('worker'),1);
  assert.equal(count('tunnel'),30);
  time=30000;
  for(let i=0;i<20;i++)await read();
  assert.equal(count('discovery'),1);
  run='43';
  for(let i=0;i<50;i++)await read();
  assert.equal(count('probe'),2);
  sideOrigin=sideOrigin.replace('fixture-only','other-fixture');
  await read();
  assert.equal(count('probe'),3);
  malformed=true;
  await read();
  assert.equal(count('discovery'),3);
  assert.equal(count('worker'),2);
  malformed=false; stopped=true;
  await read();
  assert.equal(count('fallback'),1);
  assert.equal(count('worker'),3);
  assert.equal(count('probe'),3);
  assert.equal(count('discovery'),4);
  assert.equal(reasons.filter(x=>x==='reason:checkpoint').length,2);
  assert.ok(reasons.includes('reason:transport-error'));
  await read();
  assert.equal(count('worker'),4);
  assert.equal(count('discovery'),4);
});

test('sample and route counters reconcile without including request arguments or tool names',async()=>{
  const ledger=[];
  const route=harness({...config,E2E_WORKER_SAMPLE:''},async url=>{
    if(url.endsWith('/health'))return Response.json({...registration,side:true});
    if(url.endsWith('/status'))return Response.json({run_id:'42'});
    return Response.json({id:1,result:{content:[]}});
  },(label,name,reason)=>{
    ledger.push(name?`${label}:${name}`:label);
    if(reason)ledger.push('reason:'+reason);
  });
  for(const name of ['append_text','github','git_run','get_me',...Array(121).fill('get_issue')])
    await route(config.WORKER_URL+'/mcp',params(name,{query:'private-fixture'}));
  const result=totals([...ledger,'audit'],21);
  assert.equal(result.over,false);
  assert.match(result.text,/Worker 17, tunnel 108; Worker requests 21/);
  assert.match(result.text,/wrapper=1, git=1, restricted=1, pinned=1, first=1, sample=12/);
  assert.match(result.text,/initial=1, checkpoint=2/);
  assert.equal(ledger.filter(x=>x==='probe').length,3);
  assert.doesNotMatch(result.text,/private-fixture|get_issue/);
});

test('listener refusal or closure triggers one rediscovery then fallback even if discovery succeeds',async()=>{
  for(const opt of [{fail:true},{status:503},{status:401},{status:403},{status:410}]){
    const f=simulate({...opt,discovery:{...registration,side:true},env:{E2E_LANE:'tunnel'}});
    for(let i=0;i<3;i++)await f.call('get_issue');
    assert.deepEqual(f.log,['worker','discovery','probe','tunnel:get_issue','discovery','fallback','worker','worker']);
  }
});
test('redirect and throttling fall back without reopening the listener',async()=>{
  for(const status of [302,429,500]){
    const f=simulate({status});
    for(let i=0;i<3;i++)await f.call('get_issue');
    assert.deepEqual(f.log,['worker','discovery','probe','tunnel:get_issue','fallback','worker','worker']);
  }
});
test('client queues excess side reads without dropping calls or changing checkpoints',async()=>{
  let active=0,peak=0,total=0,discoveries=0;
  const route=harness(config,async url=>{
    if(url.endsWith('/health')){discoveries++;return Response.json({...registration,side:true})}
    if(url.endsWith('/status'))return Response.json({run_id:'42'});
    if(url.startsWith(origin)){
      total++;peak=Math.max(peak,++active);
      await new Promise(resolve=>setImmediate(resolve));
      active--;
    }
    return Response.json({id:1,result:{content:[]}});
  },()=>{});
  await Promise.all(Array.from({length:111},()=>route(config.WORKER_URL+'/mcp',params('get_issue'))));
  assert.deepEqual({peak,total,discoveries},{peak:24,total:110,discoveries:3});
});

test('concurrent reads cannot reserve past the 50-call emergency checkpoint',async()=>{
  const f=simulate({stopAfter:1});
  await Promise.all(Array.from({length:110},()=>f.call('get_issue')));
  assert.equal(f.calls.length,110);
  assert.equal(f.calls.filter(c=>c.direct).length,50);
  assert.equal(f.log.filter(v=>v==='discovery').length,2);
  assert.equal(f.calls.at(-1).direct,false);
});
test('healthy continuation checks before reads 51 and 101 without dropping requests',async()=>{
  const f=simulate({env:{E2E_LANE:'tunnel'}});
  await Promise.all(Array.from({length:102},()=>f.call('list_issues')));
  assert.equal(f.calls.length,102);
  assert.equal(f.calls.filter(c=>c.direct).length,101);
  assert.equal(f.log.filter(v=>v==='discovery').length,3);
  assert.equal(f.masks.length,6);
});
test('an absent credential requires neither discovery nor a summary request',async()=>{
  const env={E2E_TUNNEL_KEY:''};
  const f=simulate({env});
  for(let i=0;i<5;i++)await f.call('get_issue');
  await auditRun({...config,...env},f.log,()=>assert.fail('unexpected summary'));
  assert.equal(f.log.filter(x=>x==='worker').length,5);
  assert.equal(f.log.filter(x=>x==='discovery').length,0);
  assert.ok(f.log.includes('fallback'));
});
test('one authenticated receipt counts reads by tool, even after stop',async()=>{
  const {env,store,send}=fixture();
  store.set('admin',{enabled:true,log:[],sessions:[]});
  store.set('profiles',{paused:{ids:[]},connections:{}});
  const lines=['worker','discovery','probe','tunnel:get_issue','tunnel:get_issue','tunnel:list_files'];
  const settings={...env,GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'2'};
  const post=async(url,init)=>send(new URL(url).pathname,init);
  await auditRun(settings,lines,post);
  assert.equal(totals(lines,3).over,false);
  assert.equal(totals(lines,2).over,true);
  await auditRun(settings,lines,post);
  const log=store.get('admin').log;
  assert.equal(log.length,1);
  assert.equal(log[0].what,'E2E reads 123.2: get_issue=2, list_files=1');
  await assert.rejects(auditRun({...settings,E2E_TUNNEL_KEY:'invalid'},lines,post));
  await assert.rejects(auditRun(settings,['tunnel:bad name'],post));
});

test('default sample and maximum tunnel keep every call and every effect class',async()=>{
  for(const [env,expected] of [[{E2E_WORKER_SAMPLE:'0.1'},2],[{E2E_LANE:'tunnel'},1]]){
    const f=simulate({env});
    for(const name of ['get_me','append_text','delete_repository','get_issue']){
      for(let i=0;i<11;i++)await f.call(name,{number:i});
    }
    assert.equal(f.calls.length,44);
    assert.equal(f.calls.filter(c=>!c.direct).length,33+expected);
    assert.ok(f.calls.slice(0,33).every(c=>!c.direct));
    for(const i of [0,11,22,33])assert.equal(f.calls[i].direct,false);
    for(let i=0;i<44;i++)assert.equal(JSON.parse(f.calls[i].body).params.arguments.number,i%11);
  }
});

test('CLI reports counts on budget failure and redacts both credentials and endpoints',t=>{
  const dir=mkdtempSync(join(tmpdir(),'g7-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=fileURLToPath(new URL('../../scripts/e2e-client.mjs',import.meta.url));
  const env={...config,E2E_LANE:'worker',E2E_LEDGER:join(dir,'ledger'),E2E_WORKER_BUDGET:'1',GITHUB_STEP_SUMMARY:join(dir,'summary')};
  writeFileSync(env.E2E_LEDGER,'worker\ndiscovery\nprobe\ntunnel:get_issue\nfallback\n');
  const report=spawnSync(process.execPath,[file,'report'],{env,encoding:'utf8'});
  assert.equal(report.status,1);
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY,'utf8'),/Worker requests 2 .*Worker fallback.*budget exceeded/);
  const secrets=[config.MCP_KEY,config.E2E_TUNNEL_KEY,config.WORKER_URL,origin];
  const scrub=spawnSync(process.execPath,[file,'scrub'],{env,input:secrets.join(' '),encoding:'utf8'});
  assert.equal(scrub.status,0);
  assert.ok(secrets.every(value=>!scrub.stdout.includes(value)&&!scrub.stderr.includes(value)));
});
