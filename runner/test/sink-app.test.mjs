import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { generateKeyPairSync, verify, createHash } from 'node:crypto';
import { makeSinkAuth } from '../sink-auth.mjs';
import { makeAuditLog, makeAuditAppend } from '../audit.mjs';
import { _resetRecentHeads } from '../aggregator.mjs';

const start=Date.UTC(2026,11,18,12), ids={audit:'101',tail:'202'}, installs={audit:'111',tail:'222'};
const repos={audit:'owner-a/audit',tail:'owner-b/tail'}, perms={contents:'write',metadata:'read'};
const keys=Object.fromEntries(Object.keys(ids).map(k=>[k,generateKeyPairSync('rsa',{modulusLength:2048})]));
const local=fileURLToPath(new URL('../local.mjs',import.meta.url));
function fixture(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'sink-app-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  const env={MCP_GH_PAT:'fixture-tool-identity',RESERVE_PAT:'fixture-reserve',AUDIT_LOG_TOKEN:'fixture-unused-pat'}, state={now:start, mints:[], mintBodies:[], requests:[], issued:[], jwts:[], blobs:[], rawKeys:[], logs:[], invalid:[], poolCalls:0, edit:null, deny:null};
  for(const s of ['audit','tail']){
    const p=`MCP_${s.toUpperCase()}_UPLOAD_`,file=path.join(dir,s+'.pem');
    const pem=keys[s].privateKey.export({format:'pem',type:'pkcs1'});fs.writeFileSync(file,pem,{mode:0o600});
    state.rawKeys.push(pem.trim());Object.assign(env,{[p+'AUTH']:'app',[p+'APP_ID']:ids[s],[p+'INSTALLATION_ID']:installs[s],[p+'PRIVATE_KEY_FILE']:file});
  }
  // All request identities are recorded as labels. No assertion or error prints credential bytes.
  function answer(method,url,headers,raw) {
    const u=new URL(url,'https://api.github.com'), name=u.pathname, bearer=new Headers(headers).get('authorization')?.replace(/^Bearer /,'');
    const body=raw?JSON.parse(raw):{}, mint=/^\/app\/installations\/(\d+)\/access_tokens$/.exec(name);
    if(mint){
      const [h,b,sig]=String(bearer).split('.'), payload=JSON.parse(Buffer.from(b,'base64url'));
      const s=Object.keys(ids).find(k=>ids[k]===payload.iss);
      if(!s){state.invalid.push('mint identity');return [401,{}];}
      const good=JSON.parse(Buffer.from(h,'base64url')).alg==='RS256' && payload.iss===ids[s] &&
        payload.iat===Math.floor(state.now/1000)-60 && payload.exp===Math.floor(state.now/1000)+540 &&
        verify('RSA-SHA256',Buffer.from(h+'.'+b),keys[s].publicKey,Buffer.from(sig,'base64url'));
      if(!good || method!=='POST' || JSON.stringify(body.repositories)!==JSON.stringify([s]) ||
          Object.keys(body).sort().join()!=='permissions,repositories' ||
          JSON.stringify(Object.entries(body.permissions||{}).sort())!==JSON.stringify(Object.entries(perms).sort())){
        state.invalid.push('mint');return [403,{}];
      }
      state.jwts.push(bearer);state.mints.push(s);state.mintBodies.push({method,name,body});
      if(installs[s]!==mint[1])return [404,{}];
      if(state.redirectMint)return [307,{}, {location:'/unexpected-redirect-target'}];
      if(state.mintFailure)return [state.mintFailure,{message:'upstream-echo '+bearer}];
      const token=`fixture-installation-${s}-${state.mints.length}`, expiry=new Date(state.now+3600000).toISOString();
      state.issued.push({s,token});
      const grant={token,expires_at:expiry,permissions:{...perms},repository_selection:'selected',repositories:[{full_name:repos[s]}]};
      return [201,state.edit?state.edit(grant):grant];
    }
    const generation=state.issued.findIndex(o=>o.token===bearer);
    const who=state.issued[generation]?.s || (bearer==='fixture-tool-identity'?'tools':bearer==='fixture-reserve'?'reserve':'unknown');
    state.requests.push([method,name,who,generation]);
    if(['/user','/rate_limit'].includes(name) && ['tools','reserve'].includes(who))return [200,{login:'tool-owner',id:1,resources:{core:{limit:5000,remaining:4900,reset:0}}}];
    if(name==='/repos/tool-owner/result' && method==='GET' && who==='tools')return [200,{private:true,full_name:'tool-owner/result',description:state.echo||'fixture'}];
    if(name==='/repos/tool-owner/result/readme' && who==='tools')return [404,{}];
    if(name==='/search/repositories' && who==='tools')return [200,{total_count:1,items:[{full_name:'tool-owner/result',description:'echo '+state.rawKeys[0].split('\n')[1],html_url:'https://github.com/tool-owner/result'}]}];
    const sink=Object.keys(repos).find(s=>name==='/repos/'+repos[s]||name.startsWith('/repos/'+repos[s]+'/'));
    if(who!==sink || !sink){state.invalid.push(`${method} ${name} (${who})`);return [403,{}];}
    const route=name.slice(('/repos/'+repos[sink]).length);
    const denied=state.deny?.(method,route,sink);
    if(denied)return [denied,{message:'upstream-echo '+bearer+' '+state.jwts.at(-1)+' '+state.rawKeys[0]}];
    if(!route)return [200,{full_name:repos[sink],private:state.private!==false,default_branch:'main'}];
    if(route==='/git/ref/heads/main')return [200,{object:{sha:'a'.repeat(40)}}];
    if(route==='/git/commits/'+'a'.repeat(40))return [200,{tree:{sha:'b'.repeat(40)}}];
    if(route.startsWith('/contents'))return [404,{}];
    if(route==='/git/blobs' && method==='POST'){
      const buf=Buffer.from(body.content,'base64');state.blobs.push([sink,buf.toString()]);
      return [201,{sha:createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')}];
    }
    if(route==='/git/trees' && method==='POST')return [201,{sha:'c'.repeat(40)}];
    if(route==='/git/commits' && method==='POST')return [201,{sha:'d'.repeat(40)}];
    if(route==='/git/refs/heads/main' && method==='PATCH' && body.force===false)return [200,{object:{sha:body.sha}}];
    return [404,{}];
  }
  const hold=u=>u.endsWith('/access_tokens')?state.holdMint?.():undefined;
  const mem=async(url,init)=>{
    const [s,d,headers]=answer(init.method,url,init.headers,init.body), wait=hold(url);
    if(wait && init.signal) {
      const signal=init.signal;signal.throwIfAborted();let reject;
      const abort=new Promise((_,no)=>{reject=()=>no(signal.reason);signal.addEventListener('abort',reject,{once:true});});
      try{await Promise.race([wait,abort]);}finally{signal.removeEventListener('abort',reject);}
    }else await wait;
    return new Response(JSON.stringify(d),{status:s,headers});
  };
  async function listen(){
    const srv=http.createServer(async(req,res)=>{try{
      const chunks=[];for await(const c of req)chunks.push(c);
      const [s,d,headers]=answer(req.method,req.url,req.headers,Buffer.concat(chunks).toString());await hold(req.url);res.writeHead(s,{'content-type':'application/json',...headers});res.end(JSON.stringify(d));
    }catch{res.writeHead(500);res.end('{}');}});
    await new Promise((ok,no)=>srv.once('error',no).listen(0,'127.0.0.1',ok));
    t.after(()=>new Promise(r=>{srv.closeAllConnections();srv.close(r);}));
    return 'http://127.0.0.1:'+srv.address().port;
  }
  const client=(sink='audit',transport=mem,opts={})=>makeSinkAuth({sink,repo:repos[sink],enabled:true,env,fetchImpl:transport,
    now:()=>state.now,legacyGh:()=>{state.poolCalls++;throw Error('tool pool used');},log:m=>state.logs.push(m),...opts});
  return {dir,env,state,answer,mem,listen,client};
}

// One independently reported acceptance case per behavior. HTTP cases run twice:
// as a deterministic local transport, then against a real loopback GitHub fixture.
function networkCase(name,run) {
  for(const wire of [false,true])test(`App ${wire?'HTTP':'local'}: ${name}`,{timeout:20000},async t=>{
    const f=fixture(t),s=f.state,origin=wire?await f.listen():null;
    const tx=(u,i)=>{
      if(u.endsWith('/access_tokens'))assert.equal(i.redirect,'error');
      return wire?fetch(origin+new URL(u).pathname,i):f.mem(u,i);
    };
    const client=(sink='audit',opts)=>f.client(sink,tx,opts);
    await run({f,s,client,root:'/repos/'+repos.audit});
    assert.deepEqual(s.invalid,[]);assert.equal(s.poolCalls,0);
  });
}
networkCase('RS256 signature and JWT claims',async({client,s,root})=>{
  await client().gh('GET',root);assert.equal(s.jwts.length,1);
  const [h,b,sig]=s.jwts[0].split('.'), input=Buffer.from(h+'.'+b), signature=Buffer.from(sig,'base64url');
  assert.deepEqual(JSON.parse(Buffer.from(h,'base64url')),{alg:'RS256',typ:'JWT'});
  assert.deepEqual(JSON.parse(Buffer.from(b,'base64url')),{iss:ids.audit,iat:start/1000-60,exp:start/1000+540});
  assert.ok(verify('RSA-SHA256',input,keys.audit.publicKey,signature));
  assert.ok(!verify('RSA-SHA256',input,keys.tail.publicKey,signature));
});
networkCase('exact repository and permissions in mint request',async({client,s})=>{
  for(const sink of ['audit','tail'])await client(sink).gh('GET','/repos/'+repos[sink]);
  assert.deepEqual(s.mintBodies,['audit','tail'].map(k=>({method:'POST',name:`/app/installations/${installs[k]}/access_tokens`,body:{repositories:[k],permissions:perms}})));
});
for(const [title,edits,code] of [
  ['over-broad grant pauses with app_scope',[
    d=>({...d,permissions:{...perms,issues:'write'}}),d=>({...d,permissions:{...perms,metadata:'write'}}),
    d=>({...d,repository_selection:'all'}),d=>({...d,repositories:[...d.repositories,{full_name:'x/y'}]})],'app_scope'],
  ['wrong repository pauses with app_scope',[d=>({...d,repositories:[{full_name:'another/audit'}]})],'app_scope'],
  ['missing repository or contents write is refused',[d=>({...d,repositories:[]}),d=>({...d,permissions:{...perms,contents:'read'}})],'app_scope'],
  ['expired or missing expiry is refused',[d=>({...d,expires_at:new Date(start).toISOString()}),d=>({...d,expires_at:null})],'app_grant'],
])networkCase(title,async({client,s,root})=>{
  for(const edit of edits){s.edit=edit;const c=client(),before=s.mints.length;
    await assert.rejects(c.gh('GET',root),{code});await assert.rejects(c.gh('GET',root),{code});
    assert.equal(c.status().state,'paused');assert.equal(s.mints.length-before,1);assert.equal(s.requests.length,0);
  }
});
networkCase('refresh exactly five minutes before expiry',async({client,s,root})=>{
  const c=client(),get=()=>c.gh('GET',root);await get();
  assert.equal(c.status().token_expires_at,new Date(start+3600000).toISOString());
  s.now=start+55*60000-1;await get();assert.equal(s.mints.length,1);
  s.now++;await get();assert.equal(s.mints.length,2);
  assert.deepEqual(s.requests.map(r=>r[3]),[0,0,1]);assert.equal(c.status().token_expires_at,new Date(s.now+3600000).toISOString());
});
networkCase('eight parallel refreshes share one mint',async({client,s,root})=>{
  const c=client();await c.gh('GET',root);s.now+=55*60000;
  let release,entered;const gate=new Promise(r=>release=r),arrived=new Promise(r=>entered=r);
  s.holdMint=()=>{entered();return gate;};
  const pending=Promise.all(Array.from({length:8},()=>c.gh('GET',root)));
  try{await Promise.race([arrived,pending]);assert.equal(s.mints.length,2);assert.equal(s.requests.length,1);}finally{release();}
  await pending;assert.equal(s.mints.length,2);assert.deepEqual(s.requests.slice(1).map(r=>r[3]),Array(8).fill(1));
});
for(const [status,title,n] of [[401,'401 re-mints once then pauses',2],[403,'403 pauses without re-mint',1]])
  networkCase(title,async({client,s,root})=>{
    s.deny=()=>status;const c=client();
    for(let i=0;i<2;i++)await assert.rejects(c.gh('GET',root),{code:`http_${status}`});
    assert.equal(c.status().state,'paused');assert.equal(s.mints.length,n);
    assert.deepEqual(s.requests.map(r=>r[3]),Array.from({length:n},(_,i)=>i));
    assert.equal(s.logs.length,1);assert.ok(!s.logs[0].includes('upstream-echo'));
  });
networkCase('404 wrong installation pauses before repository access',async({f,client,s,root})=>{
  f.env.MCP_AUDIT_UPLOAD_INSTALLATION_ID='999';const c=client();
  for(let i=0;i<2;i++)await assert.rejects(c.gh('GET',root),{code:'app_installation'});
  assert.equal(c.status().state,'paused');assert.deepEqual(s.mints,['audit']);assert.equal(s.requests.length,0);
  assert.deepEqual(s.mintBodies.map(m=>m.name),['/app/installations/999/access_tokens']);
});
for(const [http,code,hint] of [[422,'app_scope',/repository.*Contents: write/],[401,'http_401',/system clock/],[403,'http_403',/installation access/]]){
  networkCase(`mint ${http} pauses once with ${code}`,async({client,s,root})=>{
    s.mintFailure=http;const c=client();
    for(let i=0;i<2;i++)await assert.rejects(c.gh('GET',root),{code});
    assert.equal(c.status().state,'paused');assert.equal(c.status().code,code);
    assert.deepEqual(s.mints,['audit']);assert.equal(s.requests.length,0);assert.equal(s.logs.length,1);
    assert.ok(s.logs[0].startsWith('audit upload paused: '+code+' '));assert.match(s.logs[0],hint);
    assert.ok(!s.logs[0].includes('\n') && !s.logs[0].includes('upstream-echo') && !s.logs[0].includes(s.jwts[0]));
  });
}
networkCase('mint redirect is refused without contacting its target',async({client,s,root})=>{
  s.redirectMint=true;const c=client();await assert.rejects(c.gh('GET',root),{code:'app_mint_failed'});
  assert.deepEqual(s.mints,['audit']);assert.deepEqual(s.requests,[]);assert.equal(c.status().token_expires_at,null);
});
for(const kind of ['503','timeout'])networkCase(`mint ${kind} keeps the batch for the next flush`,async({client,s})=>{
  _resetRecentHeads();
  const c=client(),audit=makeAuditLog({repoSpec:repos.audit,branch:'main',flushAt:0,usage:{on:false},
    now:()=>new Date(start),appendText:makeAuditAppend(c.gh,c.commit)});
  audit.add([{at:new Date(start).toISOString(),tool:'recover-on-next-flush',decision:'allow'}]);
  // The timeout case holds the response past the real production fetch deadline.
  let release,timer;
  if(kind==='503')s.mintFailure=503;
  else s.holdMint=()=>new Promise(r=>{release=r;timer=setTimeout(r,15000);});
  const flush=()=>c.runUpload(()=>audit.flush());
  try{
    assert.equal((await flush()).written,0);assert.equal(audit.stats().last_error,'app_mint_failed');
    assert.ok(audit.size()>=1);assert.equal(c.status().state,'ready');assert.deepEqual(s.logs,[]);
    assert.deepEqual(s.mints,['audit']);assert.deepEqual(s.requests,[]);
  }finally{clearTimeout(timer);release?.();s.holdMint=null;s.mintFailure=0;}
  assert.ok((await flush()).written>=1);assert.equal(audit.size(),0);assert.deepEqual(s.mints,['audit','audit']);
  assert.equal(s.requests.filter(r=>r[0]==='PATCH' && r[2]==='audit').length,1);
  assert.equal(s.blobs.filter(([sink,b])=>sink==='audit' && b.includes('"tool":"recover-on-next-flush"')).length,1);
});
networkCase('public destination receives no write',async({client,s,root})=>{
  s.private=false;const c=client();await assert.rejects(c.gh('POST',root+'/git/blobs',{}),{code:'not_private'});
  assert.deepEqual(s.requests,[['GET',root,'audit',0]]);assert.equal(c.status().state,'paused');
});
networkCase('no failure borrows main, pool or reserve',async({f,client,s,root})=>{
  for(const [scenario,code] of Object.entries({key:'app_key',scope:'app_scope',expired:'app_grant',
    mint401:'http_401',mint403:'http_403',mint404:'app_installation',mint422:'app_scope',
    mint503:'app_mint_failed',repo401:'http_401',repo403:'http_403',public:'not_private'})){
    s.mintFailure=scenario.startsWith('mint')?Number(scenario.slice(4)):0;
    s.deny=()=>scenario.startsWith('repo')?Number(scenario.slice(4)):0;
    s.edit=d=>scenario==='scope'?{...d,repository_selection:'all'}:scenario==='expired'?{...d,expires_at:null}:d;
    s.private=scenario!=='public';
    const c=client('audit',scenario==='key'?{env:{...f.env,MCP_AUDIT_UPLOAD_PRIVATE_KEY_FILE:path.join(f.dir,'missing')}}:{});
    await assert.rejects(c.gh('POST',root+'/git/blobs',{}),{code},scenario);
    assert.equal(c.status().state,scenario==='mint503'?'ready':'paused',scenario);
  }
  assert.ok(s.requests.length>0);assert.ok(s.requests.every(r=>r[2]==='audit' && r[3]>=0));
  assert.equal(s.poolCalls,0);assert.equal(s.blobs.length,0);
});
networkCase('native key path is read once, including Windows',async({f,client,s,root})=>{
  const file=path.join(f.dir,'app key with spaces.pem');fs.renameSync(f.env.MCP_AUDIT_UPLOAD_PRIVATE_KEY_FILE,file);
  f.env.MCP_AUDIT_UPLOAD_PRIVATE_KEY_FILE=file;
  if(process.platform==='win32')assert.ok(file.includes('\\') && path.win32.isAbsolute(file));
  const c=client();fs.unlinkSync(file);await c.gh('GET',root);s.now+=3600000;await c.gh('GET',root);
  assert.equal(s.mints.length,2);assert.equal(c.status().state,'ready');
});

function keyCase(name,prepare,{posix=false,expected='app_key'}={}) {
  test(`App file: ${name}`,{skip:posix && process.platform==='win32'},async t=>{
    const f=fixture(t);prepare(f.env,f.dir);
    const c=f.client();assert.equal(c.status().code,expected);assert.equal(c.status().state,'paused');
    await assert.rejects(c.gh('GET','/repos/'+repos.audit),{code:expected});
    assert.equal(f.state.logs.length,1);assert.ok(!f.state.logs[0].includes(f.dir));assert.equal(f.state.mints.length,0);
  });
}
const k='MCP_AUDIT_UPLOAD_PRIVATE_KEY_FILE';
keyCase('missing key file pauses',e=>{fs.unlinkSync(e[k]);});
keyCase('symlink key pauses',(e,dir)=>{const link=path.join(dir,'linked.pem');fs.symlinkSync(e[k],link);e[k]=link;},{posix:true});
keyCase('symlink in parent directory pauses',(e,dir)=>{
  const alias=path.join(dir,'alias');fs.symlinkSync(dir,alias,'dir');e[k]=path.join(alias,path.basename(e[k]));
},{posix:true});
keyCase('hard-linked key pauses',(e,dir)=>{
  fs.linkSync(e[k],path.join(dir,'second.pem'));assert.equal(fs.statSync(e[k]).nlink,2);
},{posix:true});
keyCase('group-readable key pauses',e=>fs.chmodSync(e[k],0o640),{posix:true});
keyCase('world-readable key pauses',e=>fs.chmodSync(e[k],0o604),{posix:true});
keyCase('non-regular key pauses',(e,dir)=>{e[k]=dir;});
test('App file: wrong owner pauses even for an otherwise valid 0600 PEM',{skip:process.platform==='win32'},async t=>{
  const f=fixture(t),file=f.env[k],owner=fs.statSync(file).uid,other=owner===0?1:0;
  assert.equal(f.client().status().state,'ready');
  // Privileged runs can create a genuinely foreign-owned inode. Unprivileged runs
  // exercise the same comparison with the real fstat and a different process UID.
  if(process.getuid()===0)fs.chownSync(file,other,fs.statSync(file).gid);
  else t.mock.method(process,'getuid',()=>other);
  assert.notEqual(fs.statSync(file).uid,process.getuid());
  const c=f.client();assert.equal(c.status().code,'app_key');assert.equal(c.status().state,'paused');
  await assert.rejects(c.gh('GET','/repos/'+repos.audit),{code:'app_key'});assert.equal(f.state.mints.length,0);
});
test('App file: only owner modes 0400 and 0600 accepted',{skip:process.platform==='win32'},async t=>{
  const f=fixture(t);for(const mode of [0o400,0o600,0o640,0o644,0o700,0o660]){
    fs.chmodSync(f.env[k],mode);const c=f.client(),ok=mode===0o400||mode===0o600;
    assert.equal(c.status().state,ok?'ready':'paused');assert.equal(c.status().code,ok?undefined:'app_key');
    if(!ok)await assert.rejects(c.gh('GET','/repos/'+repos.audit),{code:'app_key'});
  }
});
test('App config: invalid IDs or missing key setting pause',t=>{
  const f=fixture(t);for(const [key,value] of [['APP_ID','bad'],['INSTALLATION_ID','0'],['PRIVATE_KEY_FILE','']]){
    const c=f.client('audit',f.mem,{env:{...f.env,['MCP_AUDIT_UPLOAD_'+key]:value}});
    assert.equal(c.status().code,'app_config');assert.equal(c.status().state,'paused');
  }assert.equal(f.state.mints.length,0);
});
test('App config: variables without selector preserve main behavior',t=>{
  const f=fixture(t),pool=()=>assert.fail('unexpected request');delete f.env.AUDIT_LOG_TOKEN;
  for(const sink of ['audit','tail']){
    const prefix=`MCP_${sink.toUpperCase()}_UPLOAD_`;delete f.env[prefix+'AUTH'];f.env[prefix+'PRIVATE_KEY_FILE']=path.join(f.dir,'absent');
    const c=f.client(sink,f.mem,{legacyGh:pool});assert.equal(c.gh,pool);assert.deepEqual(c.status(),{auth:'main',state:'ready'});
  }
  f.env.MCP_AUDIT_UPLOAD_AUTH='app';assert.equal(f.client('audit',f.mem,{enabled:false}).status().state,'off');
  assert.deepEqual(f.state.logs,[]);assert.equal(f.state.mints.length,0);
});

for(const wire of [false,true])test(`App ${wire?'HTTP':'local'}: no key, JWT or token in stdout, stderr, status or uploads`,async t=>{
  const f=fixture(t),s=f.state,origin=wire?await f.listen():null,pre=path.join(f.dir,'network.mjs');
  const prelude=wire?`const real=fetch;globalThis.fetch=(u,i)=>{const url=new URL(u);if(url.origin!=='https://api.github.com')throw Error('fixture only');return real(${JSON.stringify(origin)}+url.pathname+url.search,{...i,redirect:'manual'});};`:
    `let seq=0;const waiting=new Map();process.on('message',m=>{waiting.get(m.id)?.(m);waiting.delete(m.id);});globalThis.fetch=async(u,i={})=>{const id=++seq,p=new Promise(r=>waiting.set(id,r));process.send({id,u,method:i.method||'GET',headers:i.headers,body:i.body});const m=await p;return new Response(JSON.stringify(m.data),{status:m.status});};`;
  // Fixed mint clock only; don't replace timers, uploads or transports.
  fs.writeFileSync(pre,`Date.now=()=>${start};\n`+prelude);
  const env={};for(const k of ['PATH','Path','PATHEXT','SystemRoot','windir','TEMP','TMP','TMPDIR','HOME','USERPROFILE','LANG'])if(process.env[k])env[k]=process.env[k];
  Object.assign(env,f.env,{MCP_GH_PAT:'fixture-tool-identity',ALLOWED_OWNERS:'tool-owner',REMOTE_MCP_URL:'off',AUDIT_LOG_REPO:repos.audit,
    LOCAL_LOG_TAIL:'on',LOG_KEEP_REPO:repos.tail,AUDIT_FLUSH_AT:'10',USAGE_ROLLUP:'off',MCP_SCRATCH_DIR:f.dir,UPLOAD_DIR:path.join(f.dir,'uploads'),MCP_DATA_DIR:path.join(f.dir,'data')});
  const proc=spawn(process.execPath,['--import',pathToFileURL(pre).href,local],{env,stdio:['pipe','pipe','pipe','ipc']});
  const closed=once(proc,'close'),out=[],err=[];proc.stdout.on('data',v=>out.push(v));proc.stderr.on('data',v=>err.push(v));
  proc.on('message',m=>{try{const [status,data]=f.answer(m.method,m.u,m.headers,m.body);proc.send({id:m.id,status,data});}catch{proc.send({id:m.id,status:500,data:{}});}});
  const timer=setTimeout(()=>proc.kill('SIGKILL'),30000);
  try{
    const send=(id,name,args={})=>proc.stdin.write(JSON.stringify({id,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}})+'\n');
    const until=async predicate=>{const deadline=Date.now()+15000;while(!predicate()){assert.ok(Date.now()<deadline && proc.exitCode===null,'fixture milestone not reached');await new Promise(r=>setTimeout(r,10));}};
    const patches=()=>s.requests.filter(r=>r[0]==='PATCH' && r[2]==='audit').length;
    for(let i=0;i<10;i++)send(100+i,'server_info');
    await until(()=>patches()===1);
    // Deliberately echo all three synthetic credentials in a real tool reply. Also send
    // the installation token in an audited path; the published audit blob must scrub it.
    const tok=s.issued[0].token;
    s.echo=`jwt-canary:${s.jwts[0]} token-canary:${tok} key-canary:${s.rawKeys[0]}`;
    send(2,'fetch',{id:'tool-owner/result'});
    for(let i=0;i<9;i++)send(200+i,'server_info',{path:tok});
    await until(()=>patches()===2);
    s.deny=(method,route,sink)=>sink==='audit' && route==='/git/blobs'?403:0;
    for(let i=0;i<10;i++)send(300+i,'server_info');
    await until(()=>Buffer.concat(err).toString().includes('audit upload paused: http_403'));
    send(1,'server_info');proc.stdin.end();const [code]=await closed;assert.equal(code,0);
  }finally{clearTimeout(timer);if(proc.exitCode===null && proc.signalCode===null)proc.kill('SIGKILL');}
  const stdout=Buffer.concat(out).toString(),stderr=Buffer.concat(err).toString();
  const replies=stdout.trim().split('\n').map(l=>JSON.parse(l)),info=JSON.parse(replies.find(x=>x.id===1).result.content[0].text);
  const echoed=JSON.stringify(replies.find(x=>x.id===2));
  assert.ok(echoed.includes('jwt-canary:[redacted: server secret]') && echoed.includes('token-canary:[redacted: server secret]') && echoed.includes('key-canary:'));
  assert.equal(info.sinks.audit.code,'http_403');assert.equal(info.audit_log.last_error,'http_403');
  assert.ok(s.blobs.some(([sink,body])=>sink==='audit' && body.includes('"path":"[redacted]"')));
  assert.ok(![stdout,stderr].some(text=>text.includes('upstream-echo')));assert.deepEqual(s.invalid,[]);
  assert.deepEqual([...s.mints].sort(),['audit','tail']);
  for(const sink of ['audit','tail']){
    assert.equal(info.sinks[sink].auth,'app');assert.equal(info.sinks[sink].installation_id,installs[sink]);
    const req=s.requests.filter(r=>r[1].startsWith('/repos/'+repos[sink]));
    assert.ok(req.every(r=>r[2]===sink));assert.equal(req.filter(r=>r[1]==='/repos/'+repos[sink]).length,sink==='audit'?3:1);
    assert.ok(req.some(r=>r[0]==='PATCH'),'published ref');assert.ok(s.blobs.some(b=>b[0]===sink));
  }
  for(const v of [...s.rawKeys,...s.rawKeys.map(k=>k.split('\n')[1]),...s.jwts,...s.issued.map(x=>x.token)])
    assert.ok(![stdout,stderr,...s.blobs.map(b=>b[1])].some(text=>text.includes(v)),'credential material in output');
});
