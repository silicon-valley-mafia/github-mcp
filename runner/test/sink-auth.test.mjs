import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeSinkAuth, guardToolBlobPusher } from '../sink-auth.mjs';
import { bigBlobPusher, setBigBlobPusher } from '../big-blobs.mjs';
import { VERSION, makeGh, commitChanges, _resetRecentHeads } from '../aggregator.mjs';
import { makeAuditLog, makeAuditAppend } from '../audit.mjs';
import { makeLiveLog } from '../live-log.mjs';
import { ownSecrets } from '../redact.mjs';
import { SERVER_VERSION } from '../server.mjs';

const tokens = Object.fromEntries(['tools','audit','tail','rotated','reserve'].map(s => [s, `fixture-only-${s}-identity-1234`]));
const rpc = (id, method, params = {}) => ({ jsonrpc:'2.0', id, method, params });
const call = (id,name,args) => rpc(id,'tools/call',{name,arguments:args});
const start = fileURLToPath(new URL('../local.mjs',import.meta.url));
const sha = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
// Pure GitHub endpoint fixture shared by both transports. No caller-supplied URL is fetched.
function answer({ p, method, identity, body }, tokens, sha, denial=0) {
  const root='a'.repeat(40), tree='b'.repeat(40), next='c'.repeat(40);
  if(p==='/rate_limit') return [200,{resources:{core:{limit:5000,remaining:4900,reset:0}},rate:{limit:5000,remaining:4900,reset:0}}];
  if(p==='/user') return [200,{login:identity,id:1}];
  if(p==='/search/repositories' && identity==='tools') return [200,{total_count:1,items:[{full_name:'tool-owner/fixture',description:'searched '+tokens.audit+' '+tokens.tail,html_url:'https://github.com/tool-owner/fixture'}]}];
  const m=/^\/repos\/(audit-owner\/records|tail-owner\/logs)(\/.*)?$/.exec(p);
  if(!m || identity!==(m[1]==='audit-owner/records'?'audit':'tail')) return [403,{message:'denied '+tokens.tail}];
  const route=m[2]||'', branch=identity==='audit'?'audit-branch':'logs/pc';
  if(denial && identity==='audit' && route==='/git/blobs') return [denial,{message:'upstream-echo '+tokens.audit+' '+tokens.tail}];
  if(!route && method==='GET') return [200,{private:true,default_branch:identity==='audit'?'audit-branch':'wrong-branch'}];
  if(route==='/git/ref/heads/'+branch && method==='GET') return [200,{object:{sha:root}}];
  if(route==='/git/commits/'+root && method==='GET') return [200,{tree:{sha:tree}}];
  if(route.startsWith('/contents') && method==='GET') return [404,{message:'absent'}];
  if(route==='/git/blobs' && method==='POST') return [201,{sha:sha(Buffer.from(body.content,'base64'))}];
  if(route==='/git/trees' && method==='POST') return [201,{sha:sha(Buffer.from(JSON.stringify(body.tree)))}];
  if(route==='/git/commits' && method==='POST') return [201,{sha:next}];
  if(route==='/git/refs/heads/'+branch && method==='PATCH' && body.sha===next && body.force===false) return [200,{object:{sha:next}}];
  return [404,{message:'unexpected route'}];
}
function record(url,init,tokens){
  const value=new Headers(init.headers).get('authorization');
  const identity=Object.keys(tokens).find(k=>'Bearer '+tokens[k]===value)||'unknown';
  return {p:new URL(url).pathname,method:init.method||'GET',identity,body:init.body?JSON.parse(init.body):null};
}
async function listen(t, responder) {
  const s=http.createServer(async(req,res)=>{
    try {const b=[]; for await(const part of req)b.push(part);
      const [status,data]=await responder(record('http://127.0.0.1'+req.url,{method:req.method,headers:req.headers,body:Buffer.concat(b).toString()},tokens));
      res.writeHead(status,{'content-type':'application/json'}); res.end(JSON.stringify(data));
    } catch {res.writeHead(500);res.end('{}');}
  });
  await new Promise((ok,no)=>s.once('error',no).listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(r=>{s.closeAllConnections();s.close(r);}));
  return 'http://127.0.0.1:'+s.address().port;
}
async function child(t, wire, enabled, denial=0) {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'sink-client-')); t.after(()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5}));
  const trace=[], logFile=path.join(tmp,'requests'), preload=path.join(tmp,'fixture.mjs');
  const origin=wire?await listen(t,r=>{trace.push(r);return answer(r,tokens,sha,denial);}):null;
  const pre=wire?`const real=fetch; globalThis.fetch=(u,i)=>{const a=new URL(u);if(a.origin!=='https://api.github.com') throw Error('unexpected origin');return real(${JSON.stringify(origin)}+a.pathname+a.search,{...i,redirect:'manual'});};`:
    `import fs from 'node:fs';import {createHash} from 'node:crypto';const tokens=${JSON.stringify(tokens)},sha=${sha.toString()}; const record=${record.toString()},answer=${answer.toString()};globalThis.fetch=async(u,i={})=>{if(new URL(u).origin!=='https://api.github.com')throw Error('unexpected origin');const r=record(u,i,tokens);fs.appendFileSync(${JSON.stringify(logFile)},JSON.stringify(r)+'\\n');const [s,d]=answer(r,tokens,sha,${denial});return new Response(JSON.stringify(d),{status:s});};`;
  fs.writeFileSync(preload,pre);
  const env={};for(const k of ['PATH','Path','PATHEXT','SystemRoot','windir','TEMP','TMP','TMPDIR','HOME','USERPROFILE','LANG']) if(process.env[k])env[k]=process.env[k];
  Object.assign(env,{REMOTE_MCP_URL:'off',ALLOWED_OWNERS:'tool-owner',MCP_GH_PAT:tokens.tools,MCP_SCRATCH_DIR:tmp,UPLOAD_DIR:path.join(tmp,'uploads'),MCP_DATA_DIR:path.join(tmp,'data')});
  if(enabled)Object.assign(env,{MCP_AUDIT_UPLOAD_AUTH:'token',MCP_TAIL_UPLOAD_AUTH:'token',AUDIT_LOG_REPO:'audit-owner/records',AUDIT_LOG_BRANCH:'audit-branch',AUDIT_LOG_TOKEN:tokens.audit,LOCAL_LOG_TAIL:'on',LOG_KEEP_REPO:'tail-owner/logs',LOG_KEEP_BRANCH:'logs/pc',LOG_KEEP_TOKEN:tokens.tail,RESERVE_PAT:tokens.reserve,USAGE_ROLLUP:'off'});
  if(denial)env.AUDIT_FLUSH_AT='10';
  else delete env.AUDIT_LOG_BRANCH; // discovery and the first audit commit must share one privacy lookup
  const proc=spawn(process.execPath,['--import',pathToFileURL(preload).href,start],{env,stdio:['pipe','pipe','pipe']});
  const exited=once(proc,'close'), parts=[],errs=[];proc.stdout.on('data',x=>parts.push(x));proc.stderr.on('data',x=>errs.push(x));
  const msgs=enabled?[call(1,'server_info',{}),call(2,'search',{query:'fixture',kinds:['repos'],limit:1})]:[rpc(1,'initialize',{protocolVersion:'2025-06-18'}),rpc(2,'ping')];
  const watchdog=setTimeout(()=>proc.kill('SIGKILL'),30000);
  try {
    if(denial){
      for(let i=0;i<10;i++)proc.stdin.write(JSON.stringify(call(100+i,'server_info',{}))+'\n');
      const deadline=Date.now()+15000;
      while(!Buffer.concat(errs).toString().includes(`audit upload paused: http_${denial}`)){
        assert.ok(Date.now()<deadline && proc.exitCode===null,'the child observed the denial');
        await new Promise(r=>setTimeout(r,10));
      }
    }
    proc.stdin.end(msgs.map(m=>JSON.stringify(m)).join('\n')+'\n');
    const [code,signal]=await exited;assert.equal(signal,null);assert.equal(code,0,Buffer.concat(errs).toString());
  }finally{clearTimeout(watchdog);if(proc.exitCode===null && proc.signalCode===null)proc.kill('SIGKILL');}
  const stdout=Buffer.concat(parts).toString(),stderr=Buffer.concat(errs).toString();
  if(!wire && fs.existsSync(logFile))trace.push(...fs.readFileSync(logFile,'utf8').trimEnd().split('\n').map(l=>JSON.parse(l)));
  return {trace,stdout,stderr,tmp};
}

test('unset auth: initialize, ping and startup stderr match the main byte fixture',async t=>{
  const {stdout,stderr,tmp,trace}=await child(t,false,false);
  assert.equal(stdout,JSON.stringify({jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-06-18',capabilities:{tools:{listChanged:false}},serverInfo:{name:'custom-github-mcp-runner',version:VERSION}}})+'\n'+JSON.stringify({jsonrpc:'2.0',id:2,result:{}})+'\n');
  assert.equal(stderr,`[custom-github-mcp local] ${SERVER_VERSION} ready on stdio. Token from MCP_GH_PAT; owners: tool-owner; official tools: off; audit: off; scratch: ${tmp}\n`);
  assert.ok(trace.every(x=>!x.p.startsWith('/repos/')));
});

for(const wire of [false,true]) {
  const label=wire?'loopback HTTP':'in-process';
  test(`${label}: real stdio child commits each sink using only its own identity`,async t=>{
    const {stdout,stderr,trace}=await child(t,wire,true),replies=stdout.trimEnd().split('\n').map(l=>JSON.parse(l));
    const info=JSON.parse(replies.find(x=>x.id===1).result.content[0].text);assert.deepEqual(info.sinks,{audit:{auth:'token',state:'ready'},tail:{auth:'token',state:'ready'}});
    assert.match(JSON.stringify(replies.find(x=>x.id===2)),/tool-owner\/fixture/);
    assert.ok(trace.some(x=>x.p==='/search/repositories' && x.identity==='tools'));
    for(const [name,root,branch] of [['audit','/repos/audit-owner/records','audit-branch'],['tail','/repos/tail-owner/logs','logs/pc']]) {
      const req=trace.filter(x=>x.p===root||x.p.startsWith(root+'/'));
      assert.ok(req.length>0 && req.every(x=>x.identity===name));
      const writes=req.filter(x=>x.method!=='GET');
      for(const path of ['/git/blobs','/git/trees','/git/commits','/git/refs/heads/'+branch])assert.ok(writes.some(x=>x.p===root+path),path);
      assert.equal(req.filter(x=>x.p===root && x.method==='GET').length,1,`${name}: one privacy GET for the entire commit`);
      assert.ok(req.findIndex(x=>x.p===root)<req.indexOf(writes[0]));
      const text=writes.filter(x=>x.p.endsWith('/git/blobs')).map(x=>Buffer.from(x.body.content,'base64').toString()).join('\n');
      assert.match(text,name==='audit'?/"tool":"search"/:/local-console\.log/);
      for(const value of Object.values(tokens)) assert.ok(![stdout,stderr,text].some(s=>s.includes(value)),'credential in output');
    }
    assert.ok(trace.every(x=>x.p.startsWith('/repos/')||['/rate_limit','/user','/search/repositories'].includes(x.p)), 'only expected endpoints');
  });
  test(`${label}: a token echoed in a 401 or 403 stays out of stderr and post-failure status`,async t=>{
    for(const denial of [401,403]){
      const {stdout,stderr,trace}=await child(t,wire,true,denial);
      const reply=stdout.trimEnd().split('\n').map(l=>JSON.parse(l)).find(x=>x.id===1);
      const info=JSON.parse(reply.result.content[0].text);
      assert.deepEqual(info.sinks.audit,{auth:'token',state:'paused',code:`http_${denial}`});
      assert.equal(info.audit_log.last_error,`http_${denial}`);
      assert.ok(info.audit_log.buffered>=10);
      assert.match(stderr,new RegExp(`audit upload paused: http_${denial}`));
      assert.equal(trace.filter(x=>x.identity==='audit' && x.p.endsWith('/git/blobs')).length,denial===401?2:1);
      for(const value of [tokens.audit,tokens.tail,'upstream-echo'])assert.ok(!stdout.includes(value) && !stderr.includes(value));
    }
  });
  test(`${label}: privacy, one 401 retry, rotation, 403 pause and no pool fallback`,async t=>{
    const root='/repos/fixture/private', seen=[], env={LOG_KEEP_TOKEN:tokens.tail}; let answerNow;
    const respond=r=>{seen.push([r.method,r.identity]);return answerNow(r);};
    const origin=wire?await listen(t,respond):null;
    const transport=async(u,i)=>{if(wire)return fetch(origin+new URL(u).pathname,{...i,redirect:'manual'});const [s,d]=respond(record(u,i,tokens));return new Response(JSON.stringify(d),{status:s});};
    const make=()=>makeSinkAuth({sink:'tail',repo:'fixture/private',enabled:true,env,legacyGh:()=>assert.fail('used pool'),fetchImpl:transport});
    for(const sink of ['audit','tail']) for(const flag of [false,undefined]) {
      seen.length=0; answerNow=()=>[200,{private:flag}];
      const c=makeSinkAuth({sink,repo:'fixture/private',enabled:true,env:{AUDIT_LOG_TOKEN:tokens.audit,LOG_KEEP_TOKEN:tokens.tail},legacyGh:()=>assert.fail('used pool'),fetchImpl:transport});
      await assert.rejects(c.gh('POST',root+'/git/blobs',{})); assert.deepEqual(seen,[['GET',sink]]);
      assert.deepEqual(c.status(),{auth:'token',state:'paused',code:flag===false?'not_private':'private_unknown'});
    }
    for(const [status,n] of [[401,2],[403,1]]){seen.length=0;answerNow=()=>[status,{message:tokens.tail}];const c=make();for(let i=0;i<2;i++)await assert.rejects(c.gh('GET',root),{message:`http_${status}`});assert.deepEqual(c.status(),{auth:'token',state:'paused',code:`http_${status}`});assert.deepEqual(seen,Array(n).fill(['GET','tail']));}
    seen.length=0;answerNow=r=>{if(r.method==='GET')return [200,{private:true}];if(r.identity==='tail'){env.LOG_KEEP_TOKEN=tokens.rotated;return [401,{}];}return [201,{}];};
    const c=make();await c.gh('POST',root+'/git/blobs',{});assert.deepEqual(seen,[['GET','tail'],['POST','tail'],['GET','rotated'],['POST','rotated']]);assert.equal(c.status().state,'ready');
  });
}
test('explicit main is pinned; absent token, reserved App and ambiguous configs never issue requests',async()=>{
  const seen=[],logs=[];const make=env=>makeSinkAuth({sink:'audit',repo:'o/r',enabled:true,env,log:m=>logs.push(m),legacyGh:()=>assert.fail('used pool'),fetchImpl:async(u,i)=>{seen.push(record(u,i,tokens));return new Response('{"private":true}');}});
  for(const env of [{MCP_AUDIT_UPLOAD_AUTH:'app'},{MCP_AUDIT_UPLOAD_AUTH:'token'},{AUDIT_LOG_TOKEN:tokens.audit,MCP_AUDIT_UPLOAD_APP_ID:'1'},{MCP_AUDIT_UPLOAD_AUTH:'bogus'}]){const c=make(env);assert.equal(c.status().state,'paused');await assert.rejects(c.gh('GET','/repos/o/r'));}
  assert.equal(seen.length,0);assert.ok(logs.some(m=>m.includes('not yet supported')));
  const c=make({MCP_AUDIT_UPLOAD_AUTH:'main',MCP_GH_PAT:tokens.tools,AUDIT_LOG_TOKEN:tokens.audit});await c.gh('GET','/repos/o/r');assert.deepEqual(seen.map(r=>r.identity),['tools']);
});
test('isolated oversized uploads cannot invoke the process-wide tool git pusher',async()=>{
  let pushes=0; const prev=bigBlobPusher();setBigBlobPusher(guardToolBlobPusher(()=>{pushes++;throw Error('unexpected git');}));
  try {const c=makeSinkAuth({sink:'audit',repo:'audit-owner/records',enabled:true,env:{AUDIT_LOG_TOKEN:tokens.audit},fetchImpl:async(u,i)=>{const [s,d]=answer(record(u,i,tokens),tokens,sha);return new Response(JSON.stringify(d),{status:s});}});
    await assert.rejects(c.commit(c.gh,{owner:'audit-owner',repo:'records',branch:'audit-branch',message:'fixture',build:async()=>[{path:'large',bytes:Buffer.alloc(30*1048576)}]}),{code:'sink_requires_rest_blob'});assert.equal(pushes,0);
  }finally{setBigBlobPusher(prev);}
});

test('legacy sinks ON: exact request sequences and last_error match the unwrapped main publishers',async()=>{
  async function run(wrapped,{explicitBranch,failAudit,publicTail}) {
    _resetRecentHeads();
    const trace=[], at=new Date('2026-12-18T12:00:00Z'), now=()=>at;
    const gh=makeGh(tokens.tools,async(url,init)=>{
      const r=record(url,init,tokens), u=new URL(url);
      trace.push([r.method,u.pathname+u.search,r.identity,r.body]);
      assert.equal(r.identity,'tools');
      const audit=r.p.startsWith('/repos/audit-owner/records'), root=audit?'/repos/audit-owner/records':'/repos/tail-owner/logs';
      let out;
      if(r.p===root)out=[200,{private:audit?false:!publicTail,default_branch:audit?'audit-branch':'logs/pc'}];
      else if(failAudit && audit && r.method==='PATCH')out=[403,{message:'fixture denied audit-owner/records'}];
      else out=answer({...r,identity:audit?'audit':'tail'},tokens,sha);
      return new Response(JSON.stringify(out[1]),{status:out[0]});
    },{retries:0});
    // Control is main's wiring, not a second invocation of makeSinkAuth.
    const get=(sink,repo)=>wrapped?makeSinkAuth({sink,repo,enabled:true,env:{},legacyGh:gh}):
      {gh,commit:commitChanges,runUpload:fn=>fn()};
    const a=get('audit','audit-owner/records'), t=get('tail','tail-owner/logs');
    for(const c of [a,t]) { assert.equal(c.gh,gh); assert.equal(c.commit,commitChanges); }
    const log=makeAuditLog({repoSpec:'audit-owner/records',branch:explicitBranch?'audit-branch':'',now,usage:{on:false},
      appendText:makeAuditAppend(a.gh,a.commit),getDefaultBranch:async(o,r)=>(await a.gh('GET',`/repos/${o}/${r}`)).data.default_branch});
    log.add([{at:at.toISOString(),tool:'fixture',decision:'allow'}]);
    await a.runUpload(()=>log.flush());
    const live=makeLiveLog({gh:t.gh,runUpload:t.runUpload,requirePrivate:true,claim:true,read:()=>'diagnostic fixture',now,
      config:{enabled:true,dest:{owner:'tail-owner',repo:'logs'},folder:'runner-logs',run_id:'fixture',files:['tail'],max_bytes:4096},
      commit:({owner,repo,branch,message,files,expectedHead})=>t.commit(t.gh,{owner,repo,branch,message,expectedHead,build:async()=>files,skipUnchanged:true})});
    await live.upload('stop');
    return {trace,written:log.stats().written,error:log.stats().last_error,tail:live.stats()};
  }
  for(const settings of [{explicitBranch:true,failAudit:false,publicTail:false},{explicitBranch:false,failAudit:false,publicTail:true},{explicitBranch:true,failAudit:true,publicTail:false}]){
    const main=await run(false,settings), actual=await run(true,settings);
    assert.deepEqual(actual,main); // includes every request body, ordered method/path/query/identity, and status text
    assert.equal(actual.written,settings.failAudit?0:1,'legacy audit can still publish to the public fixture repository');
    assert.equal(actual.error,settings.failAudit?'GitHub API 403: fixture denied <audit repo>':null);
    assert.equal(actual.tail.uploads,settings.publicTail?0:1,'legacy tail still requires private');
    assert.equal(actual.trace.filter(([,p])=>p==='/repos/audit-owner/records').length,settings.explicitBranch?0:1);
    assert.equal(actual.trace.filter(([,p])=>p==='/repos/tail-owner/logs').length,1);
  }
});

test('legacy LOG_KEEP_BRANCH changes only the branch in the existing metadata response',async()=>{
  let calls=0;
  const marker=new Error('original GitHub error'), root='/repos/tail-owner/logs';
  const legacyGh=async(m,p)=>{calls++;if(p!==root)throw marker;return {status:200,data:{private:false,default_branch:'trunk'}};};
  const c=makeSinkAuth({sink:'tail',repo:'tail-owner/logs',enabled:true,env:{LOG_KEEP_BRANCH:'log-branch'},legacyGh});
  assert.equal(c.commit,commitChanges);
  assert.deepEqual(await c.gh('GET',root),{status:200,data:{private:false,default_branch:'log-branch'}});
  await assert.rejects(c.gh('GET',root+'/contents/file'),e=>e===marker);
  assert.equal(calls,2);
});

test('privacy proof belongs to one commit and credential, including parallel blob writes',async()=>{
  for(const auth of ['main','token']){
    const root='/repos/audit-owner/records', requests=[]; let privateRepo=true;
    const c=makeSinkAuth({sink:'audit',repo:'audit-owner/records',enabled:true,
      env:{MCP_AUDIT_UPLOAD_AUTH:auth,AUDIT_LOG_TOKEN:tokens.audit,MCP_GH_PAT:tokens.tools},legacyGh:()=>assert.fail('pool'),fetchImpl:async(u,i)=>{
        const r=record(u,i,tokens); requests.push(r); assert.equal(r.identity,auth==='main'?'tools':'audit');
        const [s,d]=r.p===root?[200,{private:privateRepo,default_branch:'audit-branch'}]:answer({...r,identity:'audit'},tokens,sha);
        return new Response(JSON.stringify(d),{status:s});
      }});
    const commit=()=>c.commit(c.gh,{owner:'audit-owner',repo:'records',branch:'audit-branch',message:'fixture',build:async()=>['first','second'].map(path=>({path,bytes:Buffer.from(path)}))});
    await c.runUpload(async()=>{
      await c.gh('GET',root); // the publisher's branch lookup is already a private check
      await commit();
      assert.equal(requests.filter(r=>r.p===root).length,1);
      assert.equal(requests.filter(r=>r.p.endsWith('/git/blobs') && r.method==='POST').length,2);
      requests.length=0; privateRepo=false;
      await assert.rejects(commit(),{code:'not_private'});
      assert.deepEqual(requests.map(r=>[r.method,r.p]),[['GET',root]]);
    });
  }
});

test('default ownSecrets includes the tail token and its git basic-auth form',()=>{
  const secrets=ownSecrets({LOG_KEEP_TOKEN:tokens.tail});
  assert.ok(secrets.includes(tokens.tail));
  assert.ok(secrets.includes(Buffer.from(`x-access-token:${tokens.tail}`).toString('base64')));
});
