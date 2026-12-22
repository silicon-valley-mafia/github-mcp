import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {readFileSync} from 'node:fs';
import {createSideTunnel} from '../e2e-side.mjs';
import {addExtraTools,runnerKeyMatches} from '../server.mjs';
import {CUSTOM_TOOLS} from '../aggregator.mjs';
import {effectOf} from '../../worker/src/profiles.js';

const key='fixture-side', runnerKey='fixture-primary', runId='42';
const origin='https://fixture-only.trycloudflare.com';
const read={'x-mcp-test':'1','x-e2e-tunnel-key':key};
const control={...read,'x-runner-key':runnerKey,'x-e2e-run':runId,'x-e2e-connection':'a'.repeat(16)};

async function request(handler,headers,url='/mcp',name='get_issue',args={}) {
  const result={};
  await handler({headers,url,method:url==='/status'?'GET':'POST',
    async *[Symbol.asyncIterator](){
      yield Buffer.from(JSON.stringify({id:1,method:'tools/call',params:{name,arguments:args}}));
    }}, Object.assign(new EventEmitter(),{
      writeHead(status){this.statusCode=result.status=status;return this},
      end(body){if(body)result.data=JSON.parse(body);this.emit('finish')}
    }));
  return result;
}

function fixture() {
  const servers=[],children=[],calls=[],timers=new Set();
  const clock={
    setTimeout(fn,ms){const timer={fn,ms};timers.add(timer);return timer},
    clearTimeout(timer){timers.delete(timer)}
  };
  const side=createSideTunnel(async(req,res)=>{
    calls.push(req);
    res.writeHead(200).end();
  },{key,runnerKey,runId,keyOk:runnerKeyMatches(runnerKey),hasTool:n=>n!=='get_unknown'},{
    clock,
    listen(handler){
      const server=Object.assign(new EventEmitter(),{
        handler,listen(port,host,ready){this.bind=[port,host];ready()},
        address(){return {port:12345}},
        close(){this.closed=true},closeAllConnections(){this.drained=true}
      });
      servers.push(server);
      return server;
    },
    spawnProcess(command,args,options){
      const child=Object.assign(new EventEmitter(),{
        command,args,options,stderr:new PassThrough(),kill(signal){this.signal=signal}
      });
      children.push(child);
      return child;
    }
  });
  return {servers,children,calls,timers,side,
    open:(headers=control)=>request(side.control,headers,'/e2e/open'),
    connect(){
      const stream=children.at(-1).stderr;
      stream.write(origin.slice(0,12));
      stream.write(origin.slice(12)+' |\n');
      stream.write('Registered tunnel connection\n');
    }};
}

test('lazy, authenticated, run-bound, single flight; hard TTL closes only side resources',async()=>{
  const f=fixture();
  for(const field of Object.keys(control)){
    const h={...control};delete h[field];
    assert.equal((await f.open(h)).status,403);
    assert.equal((await f.open({...control,[field]:'invalid'})).status,403);
  }
  assert.equal(f.servers.length+f.children.length+f.timers.size,0);
  const a=f.open(),b=f.open();
  assert.equal(f.children.length,1);
  assert.equal(f.servers.length,1);
  assert.deepEqual(f.servers[0].bind,[0,'127.0.0.1']);
  const {maxConnections,headersTimeout,requestTimeout}=f.servers[0];
  assert.deepEqual([maxConnections,headersTimeout,requestTimeout],[32,10000,30000]);
  const {command,args,options}=f.children[0];
  assert.equal(command,'/usr/bin/setpriv');
  assert.deepEqual(args,['--pdeathsig','KILL','./bin/cloudflared','tunnel','--no-autoupdate',
    '--url','http://127.0.0.1:12345','--http-host-header','127.0.0.1:12345']);
  assert.deepEqual(options.stdio,['ignore','ignore','pipe']);
  assert.deepEqual(Object.keys(options.env).sort(),['PATH','RUNNER_TRACKING_ID']);
  assert.equal((await request(f.servers[0].handler,read)).status,503);
  f.connect();
  assert.deepEqual((await a).data,{origin,run:runId});
  assert.deepEqual(await a,await b);
  const [expiry]=f.timers;
  assert.equal(expiry.ms,1200000);
  assert.deepEqual(await f.open(),await a);
  assert.ok(f.timers.has(expiry));
  expiry.fn();
  assert.ok(f.servers[0].closed && f.servers[0].drained);
  assert.equal(f.children[0].signal,'SIGKILL');
  assert.equal(f.timers.size,0);
  assert.equal((await request(f.servers[0].handler,read)).status,503);
  const reopened=f.open();
  f.children[0].emit('exit');
  f.connect();
  assert.equal((await reopened).status,200);
  f.side.stop();
  assert.ok(f.servers[1].closed);
  assert.equal((await f.open()).status,403);
});

test('three minutes idle: only successful reads and probes reset idle, never the hard deadline',async()=>{
  const f=fixture(),ready=f.open();
  f.connect();
  await ready;
  const handler=f.servers[0].handler;
  const [hard,initial]=f.timers;
  assert.equal(initial.ms,180000);
  assert.equal((await request(handler,{})).status,401);
  assert.equal((await request(handler,read,'/mcp','delete_file')).status,403);
  await f.open();
  assert.deepEqual([...f.timers],[hard,initial]);
  assert.equal((await request(handler,read,'/status')).status,200);
  assert.ok(!f.timers.has(initial));
  const probe=[...f.timers][1];
  assert.equal((await request(handler,read)).status,200);
  assert.ok(!f.timers.has(probe) && f.timers.has(hard));
  const idle=[...f.timers][1];
  assert.equal(idle.ms,180000);
  idle.fn();
  assert.ok(f.servers[0].closed && f.servers[0].drained);
  assert.equal(f.children[0].signal,'SIGKILL');
  assert.equal(f.timers.size,0);
});

test('one Stop fences both listeners; only a newer authenticated open restores primary',async t=>{
  const f=fixture(),ready=f.open();
  f.connect();await ready;
  const primary=()=>request(f.side.primary,read);
  assert.equal((await primary()).status,200);
  const now=Date.parse('2026-12-22T02:00:00Z');
  t.mock.method(Date,'now',()=>now);
  const stamp=ms=>new Date(now+ms).toISOString();
  for(const ms of [86400000,0]){
    const r=await request(f.side.control,{'x-runner-key':runnerKey,'x-e2e-stop':stamp(ms)},'/e2e/close');
    assert.equal(r.status,200);
  }
  assert.equal((await primary()).status,403);
  assert.equal((await request(f.servers[0].handler,read)).status,403);
  const h={...control,'x-e2e-primary':'1','x-e2e-policy':stamp(60001)};
  assert.equal((await f.open({...h,'x-e2e-policy':stamp(60000)})).status,403);
  assert.equal((await f.open({...h,'x-e2e-run':'99'})).status,403);
  assert.equal((await primary()).status,403);
  assert.deepEqual((await f.open(h)).data,{run:runId,primary:true});
  assert.equal((await primary()).status,200);
  assert.equal(f.children.length,1);
});

test('policy close cannot weaken a simultaneous emergency Stop',async()=>{
  const f=fixture(),at=new Date().toISOString();
  const h={'x-runner-key':runnerKey,'x-e2e-stop':at};
  await request(f.side.control,h,'/e2e/close');
  await request(f.side.control,{...h,'x-e2e-fence':'policy','x-e2e-connections':'a'.repeat(16)},'/e2e/close');
  assert.equal((await f.open({...control,'x-e2e-policy':at,'x-e2e-primary':'1'})).status,403);
});

test('emergency close interrupts opening and serving, rejects stale opens; runner stop is permanent',async()=>{
  for(const serving of [false,true]){
    const f=fixture(),ready=f.open();
    if(serving){f.connect();await ready}
    const at=new Date().toISOString();
    const close=h=>request(f.side.control,h,'/e2e/close');
    assert.equal((await close({...read,'x-e2e-stop':at})).status,403);
    assert.ok(!f.servers[0].closed);
    assert.equal((await close({'x-runner-key':runnerKey,'x-e2e-stop':at})).status,200);
    assert.equal((await ready).status,serving?200:503);
    assert.ok(f.servers[0].closed && f.servers[0].drained);
    assert.equal(f.children[0].signal,'SIGKILL');
    assert.equal(f.timers.size,0);
    assert.equal((await f.open({...control,'x-e2e-policy':at})).status,403);
    const resumed={...control,'x-e2e-policy':new Date(Date.parse(at)+1000).toISOString()};
    const next=f.open(resumed);
    f.connect();
    assert.equal((await next).status,200);
    f.side.stop();
    assert.ok(f.servers[1].closed && f.servers[1].drained);
    assert.equal(f.children[1].signal,'SIGKILL');
    assert.equal((await f.open(resumed)).status,403);
  }
});

test('timeout, process error, early exit and shutdown fail closed without diagnostics leaking',async()=>{
  for(const failure of ['timeout','error','exit','stop']){
    const f=fixture(),pending=f.open();
    f.children[0].stderr.write(origin+' |\n');
    const [startup]=f.timers;
    assert.equal(startup.ms,30000);
    if(failure==='timeout')startup.fn();
    else if(failure==='stop')f.side.stop();
    else f.children[0].emit(failure,new Error(origin));
    assert.deepEqual(await pending,{status:503,data:{}});
    assert.equal(f.timers.size,0);
    assert.ok(f.servers[0].closed);
  }
});

test('exclusive ingress rejects ordinary credentials, admin routes, wrappers, git and matrix mutations',async()=>{
  const f=fixture(),ready=f.open();
  f.connect();
  await ready;
  const handler=f.servers[0].handler;
  for(const h of [{},{'x-runner-key':runnerKey},{authorization:'Bearer fixture-client'},
    {'x-mcp-key':'fixture-client'},control,{...read,authorization:'Bearer fixture-client'},
    ...['',runnerKey,'fixture-client','fixture-admin','wrong'].map(k=>({...read,'x-e2e-tunnel-key':k})),
    {...read,'x-mcp-test':'0'}]){
    for(const url of ['/status','/mcp'])assert.ok([401,403].includes((await request(handler,h,url)).status));
  }
  for(const url of ['/admin','/storage/rotate','/audit','/files/x','/e2e/open','/usage'])
    assert.equal((await request(handler,read,url)).status,403);
  addExtraTools();
  const matrix=readFileSync(new URL('../e2e-tools.mjs',import.meta.url),'utf8');
  const names=new Set([...CUSTOM_TOOLS.map(t=>t.name),
    ...Array.from(matrix.matchAll(/["']([a-z][a-z0-9_]*_[a-z0-9_]+)["']/g),m=>m[1])]);
  const denied=[...names].filter(n=>effectOf(n,{})!=='read'||n.startsWith('git_'));
  assert.ok(denied.includes('commit_files') && denied.includes('delete_file') && denied.includes('create_or_update_file'));
  for(const [name,args] of [...denied.map(n=>[n,{}]),['github'],['github_call'],['github_tools'],
    ['get_unknown'],['git_run',{args:['status']}],['actions_cleanup',{dry_run:false}],
    ['github_api',{method:'PUT',path:'/repos/a/b/contents/file'}],['gh_run',{args:['release','create','test']}],
    ['commit_files',{files:[{path:'.github/workflows/test.yml',text:'x'}]}],
    ['wait_for_checks',{rerun_cancelled:1}],['download_folder',{save_to:{repo:'fixture'}}]]){
    assert.equal((await request(handler,read,'/mcp',name,args)).status,403,name);
  }
  assert.equal(f.calls.length,0);
  assert.deepEqual((await request(handler,read,'/status')).data,{run_id:runId});
  assert.equal((await request(handler,read)).status,200);
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].headers['x-mcp-read-only'],'1');
  f.side.stop();
});
