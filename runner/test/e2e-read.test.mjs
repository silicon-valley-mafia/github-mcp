import test from 'node:test';
import assert from 'node:assert/strict';
import {withE2eReads} from '../e2e-read.mjs';
import {baseEffect} from '../../worker/src/profiles.js';
import {createHandler} from '../aggregator.mjs';
import {withCallContext} from '../call-context.mjs';
import {provision} from '../../scripts/provision-e2e-key.mjs';
import {readFileSync} from 'node:fs';

const key='synthetic-read-only',runnerKey='synthetic-normal',runId='12';
const auth={'x-e2e-tunnel-key':key,'x-mcp-test':'1'};
async function request(name,args,options={}){
  const headers={...auth,...options.headers};
  const bytes=Buffer.from(JSON.stringify({jsonrpc:'2.0',id:1,method:options.method||'tools/call',
    params:{name,arguments:args},extra:'not forwarded'}));
  const req={method:options.verb||'POST',url:options.url||'/mcp',headers,
    async *[Symbol.asyncIterator](){yield bytes.subarray(0,20);yield bytes.subarray(20)}};
  const result={};
  const gate=withE2eReads(async inner=>{
    result.called=true;
    result.headers=inner.headers;
    for await(const part of inner)result.rpc=JSON.parse(part.toString());
  },{key,runnerKey,runId,hasTool:()=>true,...options.config});
  await gate(req,{writeHead(code){result.status=code},end(text){result.body=JSON.parse(text)}});
  return result;
}
for(const [kind,name,args] of [
  ['official write','create_or_update_file',{path:'a.txt'}],
  ['official delete','delete_file',{path:'a.txt'}],
  ['official workflow','push_files',{files:[{path:'.github/workflows/test.yml',content:'x'}]}],
  ['custom write','append_text',{path:'a.txt'}],
  ['custom delete','delete_branch',{branch:'other'}],
  ['custom workflow','commit_files',{files:[{path:'.github/workflows/test.yml',text:'x'}]}],
  ['custom file delete','commit_files',{files:[{path:'a',delete:true}]}],
  ['REST write','github_api',{method:'PUT',path:'/repos/example/repo/contents/a'}],
  ['CLI write','gh_run',{args:['release','create','test']}],
  ['wrapper','github',{tool:'create_branch',arguments:{}}],
  ['conditional write','download_folder',{save_to:{repo:'example'}}],
  ['workflow re-run','wait_for_checks',{rerun_cancelled:1}],
  ['dry-run wrapper','commit_files',{dry_run:true}],
  ['App tool','full_app',{command:'get-a-repository'}]
]){
  test(`tunnel refuses ${kind} before dispatch`,async()=>{
    const r=await request(name,args,{headers:{'x-mcp-workflows':'1','x-mcp-code-guard':'off','x-mcp-unwrap':'1'}});
    assert.equal(r.status,403);
    assert.match(r.body.error,/read-only/);
    assert.ok(!r.called);
  });
}
test('only marked authenticated reads reach the pipeline, without caller policy headers',async()=>{
  for(const name of ['get_issue','list_files']){
    const r=await request(name,{owner:'fixture'},{headers:{'x-mcp-workflows':'1','x-mcp-code-guard':'off',
      'x-mcp-tokens':'*','x-mcp-task':'1','x-mcp-unwrap':'1','x-mcp-conn':'admin','x-mcp-full-app':'test'}});
    assert.ok(r.called);
    assert.equal(r.rpc.params.name,name);
    assert.equal(r.rpc.extra,undefined);
    assert.equal(r.headers['x-mcp-read-only'],'1');
    assert.equal(r.headers['x-mcp-test'],'1');
    assert.equal(r.headers['x-mcp-tokens'],'-');
    assert.equal(r.headers['x-mcp-conn'],'e2e-read');
    for(const k of ['x-mcp-workflows','x-mcp-code-guard','x-mcp-task','x-mcp-unwrap','x-mcp-full-app','x-e2e-tunnel-key'])
      assert.equal(r.headers[k],undefined);
  }
  for(const opt of [{headers:{'x-mcp-test':undefined}},{headers:{'x-mcp-test':'0'}},
    {headers:{'x-e2e-tunnel-key':'wrong'}},{headers:{'x-runner-key':runnerKey}},
    {config:{key:''}},{config:{key:runnerKey}},{config:{runId:'local'}},
    {url:'/storage/rotate'},{url:'/files/x'},{url:'/audit'},{method:'tools/list'}]){
    const r=await request('list_files',{},opt);
    assert.ok(!r.called && [401,403].includes(r.status));
  }
  assert.deepEqual((await request('',{},{url:'/status',verb:'GET'})).body,{run_id:runId});
});
test('missing catalogue and unknown names fail closed even for read-like prefixes',async()=>{
  assert.equal(baseEffect('unknown_tool'),'write');
  for(const name of ['get_unknown','read_unknown','list_unknown','search_unknown']){
    assert.equal(baseEffect(name),'read');
    for(const hasTool of [undefined,()=>false]){
      const r=await request(name,{},{config:{hasTool}});
      assert.equal(r.status,403);
      assert.ok(!r.called);
    }
  }
});
test('ordinary traffic remains on the original authenticated pipeline',async()=>{
  const req={headers:{'x-runner-key':runnerKey}};
  await withE2eReads(incoming=>assert.equal(incoming,req),{key,runnerKey,runId})(req,{});
});
test('real runner RPC handler receives reads only; rejected calls never reach either tool backend',async()=>{
  const invoked=[];
  const handler=createHandler({runnerKey,token:'synthetic',tools:{
    list_files:async()=>{invoked.push('custom');return {files:[]}},
    append_text:async()=>{invoked.push('write');return {}}
  },callOfficialImpl:async(_url,_token,msg)=>{
    if(msg.method==='tools/list')return {id:msg.id,result:{tools:[{name:'get_me',inputSchema:{type:'object',properties:{}}}]}};
    invoked.push(msg.params.name);
    return {jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:'fixture'}]}};
  }});
  const ingress=withE2eReads(withCallContext(handler.http),{key,runnerKey,runId,hasTool:handler.hasTool});
  assert.equal(handler.hasTool('get_me'),false);
  // Populate discovery exactly as runner registration does.
  await handler.http({method:'POST',url:'/mcp',headers:{'x-runner-key':runnerKey},
    async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({id:2,jsonrpc:'2.0',method:'tools/list'}))}},
    {writeHead(){},end(){}});
  assert.equal(handler.hasTool('get_me'),true);
  for(const [name,status] of [['list_files',200],['get_me',200],['get_unknown',403],['append_text',403],['delete_file',403]]){
    const body=Buffer.from(JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:{}}}));
    let code;
    await ingress({method:'POST',url:'/mcp',headers:auth,async *[Symbol.asyncIterator](){yield body}},
      {writeHead(n){code=n},end(){}});
    assert.equal(code,status);
  }
  assert.deepEqual(invoked,['custom','get_me']);
  handler.refreshDiscovery([{name:'get_replacement'}]);
  assert.equal(handler.hasTool('get_me'),false);
  assert.equal(handler.hasTool('get_replacement'),true);
});
test('mocked provisioning is repo-scoped, 32 bytes, stdin only and never overwrites',async()=>{
  const env={GITHUB_REF:'refs/heads/main',GITHUB_REPOSITORY:'fixture/repo',GH_APP_ID:'1',GH_APP_PRIVATE_KEY:'fixture'};
  let exists=false,writes=0;
  const deps={sign:()=>'fixture',random:size=>{assert.equal(size,32);return Buffer.alloc(size,7)},
    send:async(path,init)=>{
      if(path.endsWith('/installation'))return Response.json({id:42});
      if(path.endsWith('/access_tokens')){
        assert.deepEqual(JSON.parse(init.body),{repositories:['repo'],permissions:{secrets:'write'}});
        return Response.json({token:'synthetic'});
      }
      return Response.json({},{status:exists?200:404});
    },
    run:(cmd,args,opts)=>{
      assert.equal(cmd,'gh');
      assert.deepEqual(args,['secret','set','E2E_TUNNEL_KEY','--repo','fixture/repo']);
      assert.equal(opts.input.length,64);
      assert.equal(opts.env.GH_APP_PRIVATE_KEY,undefined);
      writes++;exists=true;
      return {status:0};
    }};
  await provision(env,deps);
  await provision(env,deps);
  assert.equal(writes,1);
  await assert.rejects(provision({...env,GITHUB_REF:'refs/heads/test'},deps));
});
test('no general runner credential in the six selectable suites',()=>{
  for(const suffix of ['','-tools','-safety','-gh','-git','-load']){
    const yaml=readFileSync(new URL(`../../.github/workflows/e2e${suffix}.yml`,import.meta.url),'utf8');
    assert.doesNotMatch(yaml,/RUNNER_KEY/);
    assert.match(yaml,/secrets\.E2E_TUNNEL_KEY/);
  }
});
