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
import { makeRedactor } from '../redact.mjs';

const start=Date.UTC(2026,11,18,12), ids={audit:'101',tail:'202'}, installs={audit:'111',tail:'222'};
const repos={audit:'owner-a/audit',tail:'owner-b/tail'}, perms={contents:'write',metadata:'read'};
const keys=Object.fromEntries(Object.keys(ids).map(k=>[k,generateKeyPairSync('rsa',{modulusLength:2048})]));
const local=fileURLToPath(new URL('../local.mjs',import.meta.url));
function fixture(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'sink-app-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  const env={}, state={now:start, mints:[], requests:[], issued:[], jwts:[], blobs:[], rawKeys:[], logs:[], invalid:[], edit:null, deny:null};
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
      const s=Object.keys(installs).find(k=>installs[k]===mint[1]);
      if(!s)return [404,{}];
      const [h,b,sig]=String(bearer).split('.'), payload=JSON.parse(Buffer.from(b,'base64url'));
      const good=JSON.parse(Buffer.from(h,'base64url')).alg==='RS256' && payload.iss===ids[s] &&
        payload.iat===Math.floor(state.now/1000)-60 && payload.exp===Math.floor(state.now/1000)+540 &&
        verify('RSA-SHA256',Buffer.from(h+'.'+b),keys[s].publicKey,Buffer.from(sig,'base64url'));
      if(!good || method!=='POST' || JSON.stringify(body.repositories)!==JSON.stringify([s]) ||
          Object.keys(body).sort().join()!=='permissions,repositories' ||
          JSON.stringify(Object.entries(body.permissions||{}).sort())!==JSON.stringify(Object.entries(perms).sort())){
        state.invalid.push('mint');return [403,{}];
      }
      state.jwts.push(bearer);state.mints.push(s);
      if(state.mintFailure)return [state.mintFailure,{message:'upstream-echo '+bearer}];
      const token=`fixture-installation-${s}-${state.mints.length}`, expiry=new Date(state.now+3600000).toISOString();
      state.issued.push({s,token});
      const grant={token,expires_at:expiry,permissions:{...perms},repository_selection:'selected',repositories:[{full_name:repos[s]}]};
      return [201,state.edit?state.edit(grant):grant];
    }
    const who=state.issued.find(o=>o.token===bearer)?.s || (bearer==='fixture-tool-identity'?'tools':'unknown');
    state.requests.push([method,name,who]);
    if(name==='/user' && who==='tools')return [200,{login:'tool-owner',id:1}];
    if(name==='/rate_limit' && who==='tools')return [200,{resources:{core:{limit:5000,remaining:4900,reset:0}}}];
    if(name==='/repos/tool-owner/result' && method==='GET' && who==='tools')return [200,{private:true}];
    if(name==='/search/repositories' && who==='tools')return [200,{total_count:1,items:[{full_name:'tool-owner/result',description:'echo '+state.rawKeys[0].split('\n')[1],html_url:'https://github.com/tool-owner/result'}]}];
    const sink=Object.keys(repos).find(s=>name==='/repos/'+repos[s]||name.startsWith('/repos/'+repos[s]+'/'));
    if(who!==sink || !sink){state.invalid.push(`${method} ${name} (${who})`);return [403,{}];}
    const route=name.slice(('/repos/'+repos[sink]).length);
    const denied=state.deny?.(method,route,sink);
    if(denied)return [denied,{message:'upstream-echo '+bearer+' '+state.jwts.at(-1)}];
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
  const mem=async(url,init)=>{const [s,d]=answer(init.method,url,init.headers,init.body);return new Response(JSON.stringify(d),{status:s});};
  async function listen(){
    const srv=http.createServer(async(req,res)=>{try{
      const chunks=[];for await(const c of req)chunks.push(c);
      const [s,d]=answer(req.method,req.url,req.headers,Buffer.concat(chunks).toString());res.writeHead(s,{'content-type':'application/json'});res.end(JSON.stringify(d));
    }catch{res.writeHead(500);res.end('{}');}});
    await new Promise((ok,no)=>srv.once('error',no).listen(0,'127.0.0.1',ok));
    t.after(()=>new Promise(r=>{srv.closeAllConnections();srv.close(r);}));
    return 'http://127.0.0.1:'+srv.address().port;
  }
  const client=(sink='audit',transport=mem,opts={})=>makeSinkAuth({sink,repo:repos[sink],enabled:true,env,fetchImpl:transport,
    now:()=>state.now,legacyGh:()=>{throw Error('tool pool used');},log:m=>state.logs.push(m),...opts});
  return {dir,env,state,answer,mem,listen,client};
}

for(const wire of [false,true]){
  const label=wire?'loopback HTTP':'in-process';
  test(`${label} App grant: signed claims, least privilege, expiry and single-flight rotation`,async t=>{
    const f=fixture(t),s=f.state,origin=wire?await f.listen():null;
    const fetchImpl=wire?(u,i)=>fetch(origin+new URL(u).pathname,i):f.mem;
    const c=f.client('audit',fetchImpl),root='/repos/'+repos.audit;
    assert.deepEqual(c.status(),{auth:'app',state:'ready',app_id:ids.audit,installation_id:installs.audit,token_expires_at:null});
    await Promise.all(Array.from({length:8},()=>c.gh('GET',root)));
    assert.equal(s.mints.length,1);assert.deepEqual(s.invalid,[]);
    assert.equal(c.status().token_expires_at,new Date(start+3600000).toISOString());
    fs.unlinkSync(f.env.MCP_AUDIT_UPLOAD_PRIVATE_KEY_FILE); // the subsequent mints must not re-read it
    s.now=start+55*60000-1;await c.gh('GET',root);assert.equal(s.mints.length,1);
    s.now++;await Promise.all(Array.from({length:8},()=>c.gh('GET',root)));assert.equal(s.mints.length,2);
    let first=true;s.deny=()=>{if(first){first=false;return 401;}};
    await c.gh('GET',root);assert.equal(s.mints.length,3);assert.equal(c.status().state,'ready');
    const red=makeRedactor({env:{REDACT_PATTERNS:'off'},extraSecrets:c.secrets});
    for(const secret of [...s.rawKeys.slice(0,1),...s.jwts,...s.issued.map(x=>x.token)])assert.ok(!red.redact(secret,'test').includes(secret));
    assert.ok(s.requests.every(r=>r[2]==='audit'));
  });
  test(`${label} App denials: wrong installation, invalid scope, expiry and bounded 401/403`,async t=>{
    const f=fixture(t),s=f.state,origin=wire?await f.listen():null;
    const tx=wire?(u,i)=>fetch(origin+new URL(u).pathname,i):f.mem,root='/repos/'+repos.tail;
    for(const [edit,code] of [
      [d=>({...d,repositories:[]}), 'app_scope'],[d=>({...d,repositories:[{full_name:'another/tail'}]}),'app_scope'],
      [d=>({...d,repositories:[...d.repositories,{full_name:'another/log'}]}),'app_scope'],
      [d=>({...d,permissions:{...perms,issues:'write'}}),'app_scope'],[d=>({...d,permissions:{contents:'read',metadata:'read'}}),'app_scope'],
      [d=>({...d,repository_selection:'all'}),'app_scope'],[d=>({...d,expires_at:'2000-01-01T00:00:00Z'}),'app_grant']]){
      s.edit=edit;const c=f.client('tail',tx);await assert.rejects(c.gh('GET',root),{code});assert.equal(c.status().state,'paused');
    }
    s.edit=null;assert.equal(s.requests.length,0);
    for(const [httpStatus,code,n] of [[404,'app_installation',1],[403,'http_403',1],[401,'http_401',2]]){
      s.mintFailure=httpStatus;const before=s.mints.length,c=f.client('tail',tx);
      for(let i=0;i<2;i++)await assert.rejects(c.gh('GET',root),{code});
      assert.equal(s.mints.length-before,n);assert.equal(s.requests.length,0);
    }
    s.mintFailure=0;
    for(const httpStatus of [401,403]){
      const before=s.mints.length,c=f.client('tail',tx);s.deny=()=>httpStatus;
      for(let i=0;i<2;i++)await assert.rejects(c.gh('GET',root),{code:`http_${httpStatus}`});
      assert.equal(s.mints.length-before,httpStatus===401?2:1);assert.equal(c.status().state,'paused');
      assert.ok(!JSON.stringify([s.logs,c.status()]).includes('upstream-echo'));
    }
    s.deny=null;s.private=false;const c=f.client('tail',tx);
    await assert.rejects(c.gh('POST',root+'/git/blobs',{}),{code:'not_private'});
    assert.ok(s.requests.every(r=>r[0]==='GET' && r[2]==='tail'));
    assert.deepEqual(s.invalid,[]);
  });
}

test('App configuration: no selector/off means no key or mint; file checks fail closed',async t=>{
  const f=fixture(t),p='MCP_AUDIT_UPLOAD_',file=f.env[p+'PRIVATE_KEY_FILE'];
  const base={...f.env},pool=()=>({data:{private:true}});
  delete f.env[p+'AUTH'];f.env[p+'PRIVATE_KEY_FILE']=file+'.missing';
  const legacy=f.client('audit',f.mem,{legacyGh:pool});assert.equal(legacy.gh,pool);
  assert.deepEqual(legacy.status(),{auth:'main',state:'ready'});
  f.env[p+'AUTH']='app';assert.equal(f.client('audit',f.mem,{enabled:false}).status().state,'off');assert.deepEqual(f.state.logs,[]);
  for(const [key,value,code] of [['APP_ID','bad','app_config'],['INSTALLATION_ID','0','app_config'],['PRIVATE_KEY_FILE','','app_config'],['PRIVATE_KEY_FILE',file+'.missing','app_key'],['PRIVATE_KEY_FILE',f.dir,'app_key']]){
    const c=f.client('audit',f.mem,{env:{...base,[p+key]:value}});await assert.rejects(c.gh('GET','/repos/'+repos.audit),{code});
    assert.equal(c.status().state,'paused');
  }
  assert.equal(f.state.logs.length,5);assert.equal(f.state.mints.length,0);assert.ok(!f.state.logs.join().includes(f.dir));
});
test('POSIX App key must be owner-only mode 0400/0600 and not a symlink',{skip:process.platform==='win32'},t=>{
  const f=fixture(t),k='MCP_AUDIT_UPLOAD_PRIVATE_KEY_FILE',name=f.env[k];
  for(const mode of [0o644,0o640,0o700,0o600,0o400]){fs.chmodSync(name,mode);assert.equal(f.client().status().state,[0o600,0o400].includes(mode)?'ready':'paused');}
  fs.symlinkSync(name,name+'.link');f.env[k]=name+'.link';assert.equal(f.client().status().code,'app_key');
});

for(const wire of [false,true])test(`${wire?'loopback HTTP':'in-process'} App stdio: both sinks commit with their own identity, no secrets in output or blobs`,async t=>{
  const f=fixture(t),s=f.state,origin=wire?await f.listen():null,pre=path.join(f.dir,'network.mjs');
  const prelude=wire?`const real=fetch;globalThis.fetch=(u,i)=>{const url=new URL(u);if(url.origin!=='https://api.github.com')throw Error('fixture only');return real(${JSON.stringify(origin)}+url.pathname+url.search,{...i,redirect:'manual'});};`:
    `let seq=0;const waiting=new Map();process.on('message',m=>{waiting.get(m.id)?.(m);waiting.delete(m.id);});globalThis.fetch=async(u,i={})=>{const id=++seq,p=new Promise(r=>waiting.set(id,r));process.send({id,u,method:i.method||'GET',headers:i.headers,body:i.body});const m=await p;return new Response(JSON.stringify(m.data),{status:m.status});};`;
  // Fixed mint clock only; don't replace timers, uploads or transports.
  fs.writeFileSync(pre,`Date.now=()=>${start};\n`+prelude);
  const env={};for(const k of ['PATH','Path','PATHEXT','SystemRoot','windir','TEMP','TMP','TMPDIR','HOME','USERPROFILE','LANG'])if(process.env[k])env[k]=process.env[k];
  Object.assign(env,f.env,{MCP_GH_PAT:'fixture-tool-identity',ALLOWED_OWNERS:'tool-owner',REMOTE_MCP_URL:'off',AUDIT_LOG_REPO:repos.audit,
    LOCAL_LOG_TAIL:'on',LOG_KEEP_REPO:repos.tail,USAGE_ROLLUP:'off',MCP_SCRATCH_DIR:f.dir,UPLOAD_DIR:path.join(f.dir,'uploads'),MCP_DATA_DIR:path.join(f.dir,'data')});
  const proc=spawn(process.execPath,['--import',pathToFileURL(pre).href,local],{env,stdio:['pipe','pipe','pipe','ipc']});
  const closed=once(proc,'close'),out=[],err=[];proc.stdout.on('data',v=>out.push(v));proc.stderr.on('data',v=>err.push(v));
  proc.on('message',m=>{try{const [status,data]=f.answer(m.method,m.u,m.headers,m.body);proc.send({id:m.id,status,data});}catch{proc.send({id:m.id,status:500,data:{}});}});
  const timer=setTimeout(()=>proc.kill('SIGKILL'),30000);
  try{
    const msgs=[['server_info',{}],['search',{query:'fixture',kinds:['repos'],limit:1}]].map(([name,args],i)=>({id:i+1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}}));
    proc.stdin.end(msgs.map(m=>JSON.stringify(m)).join('\n')+'\n');const [code]=await closed;assert.equal(code,0);
  }finally{clearTimeout(timer);if(proc.exitCode===null && proc.signalCode===null)proc.kill('SIGKILL');}
  const stdout=Buffer.concat(out).toString(),stderr=Buffer.concat(err).toString();
  const replies=stdout.trim().split('\n').map(l=>JSON.parse(l)),info=JSON.parse(replies.find(x=>x.id===1).result.content[0].text);
  assert.match(JSON.stringify(replies.find(x=>x.id===2)),/echo \[redacted: server secret\]/);assert.deepEqual(s.invalid,[]);
  assert.deepEqual([...s.mints].sort(),['audit','tail']);
  for(const sink of ['audit','tail']){
    assert.equal(info.sinks[sink].auth,'app');assert.equal(info.sinks[sink].installation_id,installs[sink]);
    const req=s.requests.filter(r=>r[1].startsWith('/repos/'+repos[sink]));
    assert.ok(req.every(r=>r[2]===sink));assert.equal(req.filter(r=>r[1]==='/repos/'+repos[sink]).length,1);
    assert.ok(req.some(r=>r[0]==='PATCH'),'published ref');assert.ok(s.blobs.some(b=>b[0]===sink));
  }
  for(const v of [...s.rawKeys,...s.rawKeys.map(k=>k.split('\n')[1]),...s.jwts,...s.issued.map(x=>x.token)])
    assert.ok(![stdout,stderr,...s.blobs.map(b=>b[1])].some(text=>text.includes(v)),'credential material in output');
});
