import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {makeSinkAuth} from '../sink-auth.mjs';
import {publishBatch} from '../journal-github.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {generateKeyPairSync} from 'node:crypto';
import {auditEventFor} from '../local-core.mjs';
import {makeAuditLog} from '../audit.mjs';
import {openJournalBatch} from '../journal-batch.mjs';
import {journalAvailable} from '../journal-store.mjs';
import {spawnSync} from 'node:child_process';

const stream='0123456789abcdef'.repeat(2), name='owner/private', token='fixture-only-no-output-8826';
const destination={kind:'github',repo_id:42,full_name:name,branch:'ops/logs'};
const day='github-mcp-audit/2026-12/2026-12-18.jsonl',tomorrow=day.replace('18.jsonl','19.jsonl');
// marker = the legacy flat receipt (still read while a stream has no frontier.json); shard and
// checkpoint = what a publication writes now (hardening B, R1).
const marker=`.mcp-receipts/v1/${stream}/1-2.json`,shard=`.mcp-receipts/v1/${stream}/00000000/1-2.json`;
const checkpoint=`.mcp-receipts/v1/${stream}/frontier.json`,segment=`runner-logs/2026-12/pc/${stream}/1-2.jsonl`;
const line='{"tool":"same"}\n', prior='{"other":1}\n', other='{"other":2}\n';
function batch(sink='audit',midnight=false){
  const rows=[1,2].map(seq=>({at:midnight&&seq===2?'2026-12-19T00:00:00.000Z':'2026-12-18T23:59:59.999Z',
    body:{tool:midnight?String(seq):'same'},kind:'event',seq,sink,stream}));
  const bytes=Buffer.from(rows.map(r=>JSON.stringify(r)+'\n').join(''));
  return {stream,sink,first:1,last:2,bytes,sha256:createHash('sha256').update(bytes).digest('hex'),destination};
}
const expected=b=>({stream,first:1,last:2,sha256:b.sha256,paths:[day],schema:1});

// Immutable Git objects; only updating a ref makes staged files visible.
async function fixture(t,wire){
  let serial=0;
  const id=()=>(++serial).toString(16).padStart(40,'0');
  const commits=new Map(),trees=new Map(),blobs=new Map(),refs=new Map();
  const active=destination.branch, root='/repositories/42',dirs=new Map();
  function put(map,value){const sha=id();map.set(sha,value);return sha;}
  function snapshot(branch=active){return trees.get(commits.get(refs.get(branch)).tree);}
  function advance(files={},branch=active){
    const parent=refs.get(branch),tree=new Map(parent?snapshot(branch):[]);
    for(const [p,b] of Object.entries(files))tree.set(p,put(blobs,Buffer.from(b)));
    const sha=put(commits,{tree:put(trees,tree),parent});refs.set(branch,sha);return sha;
  }
  const initial=advance(),unrelated=advance({'keep.txt':'untouched'},'main');
  const f={refs,initial,unrelated,advance,active,commits,trees,seen:[],writes:[],patches:[],logs:[],invalid:[],walk:[],modes:{},meta:0,mints:0,cap:10000,
    get:p=>blobs.get(snapshot().get(p)),paths:()=>[...snapshot().keys()].sort(),
    repo:{id:42,private:true,full_name:name}};
  function answer(method,url,headers,raw){
    const u=new URL(url,'https://api.github.com'),p=u.pathname,body=raw?JSON.parse(raw):null;
    const denied=[403,{message:'upstream echoed '+token}];
    const auth=new Headers(headers).get('authorization');
    if(p==='/app/installations/123/access_tokens' && f.app){
      f.mint=body;f.mints++;
      if(method!=='POST'||!auth?.startsWith('Bearer eyJ'))f.invalid.push('App JWT');
      return [201,{token,expires_at:new Date(Date.now()+3600000).toISOString(),
        repositories:[f.repo],permissions:{contents:'write',metadata:'read'}}];
    }
    if(auth!=='Bearer '+(f.current??token)){f.invalid.push('identity');return denied;}
    f.seen.push([method,p,u.search]);if(method!=='GET')f.writes.push(p);
    const limited=f.limit?.(method,p);if(limited)return limited;
    if(p===root && method==='GET'){
      if(f.rotate && !f.current){f.current=f.env.AUDIT_LOG_TOKEN='rotated-'+token;return [401,{}];}
      if(f.deny)return [f.deny,{message:token}];
      return [200,f.meta++===0?f.repo:f.named??f.repo];
    }
    if(!p.startsWith(root+'/')){f.invalid.push('route');return denied;}
    const route=p.slice(root.length);
    if(method==='GET'){
      if(route==='/git/ref/heads/'+active)return f.noBranch?[404,{}]:[200,{object:{sha:refs.get(active)}}];
      if(route.startsWith('/git/commits/')){
        const c=commits.get(route.split('/').at(-1));return [200,{tree:{sha:c.tree}}];
      }
      if(route.startsWith('/git/trees/')){
        const key=route.split('/').at(-1),[map,prefix]=dirs.get(key)??[trees.get(key),''];
        if(u.searchParams.has('recursive')){
          // Like GitHub: the whole subtree in path order, cut off at a fixed number of entries.
          const all=[],known=new Set();
          for(const file of [...map.keys()].filter(k=>k.startsWith(prefix)).sort()){
            const parts=file.slice(prefix.length).split('/');
            for(let i=1;i<parts.length;i++){
              const dir=parts.slice(0,i).join('/');
              if(!known.has(dir)){known.add(dir);all.push({path:dir,sha:put(dirs,[map,prefix+dir+'/']),type:'tree',mode:'040000'});}
            }
            all.push({path:parts.join('/'),sha:map.get(file),type:'blob',mode:f.modes[file]??'100644'});
          }
          return [200,{truncated:all.length>f.cap,tree:all.slice(0,f.cap)}];
        }
        if(u.search)return [200,{truncated:true,tree:[]}];
        f.walk.push(prefix);
        const tree=new Map();
        for(const [file,sha] of map){
          if(!file.startsWith(prefix))continue;
          const sub=file.slice(prefix.length),leaf=sub.split('/')[0];
          if(tree.has(leaf))continue;
          if(sub.includes('/')){
            const child=put(dirs,[map,prefix+leaf+'/']);
            tree.set(leaf,{path:leaf,sha:child,type:'tree',mode:'040000'});
          }else tree.set(leaf,{path:leaf,sha,type:'blob',mode:f.modes[file]??'100644'});
        }
        return [200,{truncated:f.truncated===true||f.truncated===prefix,tree:[...tree.values()]}];
      }
      if(route.startsWith('/contents/')){
        const c=commits.get(u.searchParams.get('ref')),key=decodeURIComponent(route.slice(10));
        if(!c){f.invalid.push('unpinned read');return denied;}
        const bytes=blobs.get(trees.get(c.tree).get(key));return bytes?[200,bytes]:[404,{}];
      }
    }
    if(method==='POST'){
      if(route==='/git/blobs'){
        if(f.refuse)return denied;
        if(body.encoding!=='base64')f.invalid.push('blob encoding');
        return [201,{sha:put(blobs,Buffer.from(body.content,'base64'))}];
      }
      if(route==='/git/trees'){
        if(!trees.has(body.base_tree))f.invalid.push('base tree');
        const map=new Map(trees.get(body.base_tree));
        for(const e of body.tree){
          if(!blobs.has(e.sha)||e.mode!=='100644'||e.type!=='blob')f.invalid.push('bad tree entry');
          map.set(e.path,e.sha);
        }
        return [201,{sha:put(trees,map)}];
      }
      if(route==='/git/commits'){
        if(!trees.has(body.tree)||body.parents.length!==1||!commits.has(body.parents[0]))f.invalid.push('commit');
        return [201,{sha:put(commits,{tree:body.tree,parent:body.parents[0]})}];
      }
    }
    if(method==='PATCH' && route==='/git/refs/heads/'+active){
      f.patches.push(body);
      if(body.force!==false){f.invalid.push('force');return denied;}
      const action=f.fault?.(f.patches.length);
      if(typeof action==='number')return [action,{message:token}];
      if(commits.get(body.sha)?.parent!==refs.get(active))return [409,{}];
      refs.set(active,body.sha);
      if(action==='408')return [408,{message:token}];
      if(action==='lost')return null;
      if(action==='advance'){advance({[day]:f.get(day).toString()+other});return [503,{message:token}];}
      return [200,{object:{sha:body.sha}}];
    }
    f.invalid.push(method+' '+route);return [404,{}];
  }
  let origin;
  if(wire){
    const server=http.createServer(async(req,res)=>{
      try{
        const chunks=[];for await(const c of req)chunks.push(c);
        const out=answer(req.method,req.url,req.headers,Buffer.concat(chunks).toString());
        if(!out){res.destroy();return;}
        res.writeHead(out[0],out[2]??{});res.end(Buffer.isBuffer(out[1])?out[1]:JSON.stringify(out[1]));
      }catch{f.invalid.push('fixture');res.writeHead(500);res.end('{}');}
    });
    await new Promise((ok,no)=>server.once('error',no).listen(0,'127.0.0.1',ok));
    t.after(()=>new Promise(done=>{server.closeAllConnections();server.close(done);}));
    origin='http://127.0.0.1:'+server.address().port;
  }
  async function transport(url,init){
    const u=new URL(url);
    if(u.origin!=='https://api.github.com'||init.redirect!=='error'){f.invalid.push('transport');throw Error('fixture only');}
    if(wire)return fetch(origin+u.pathname+u.search,init);
    const out=answer(init.method,url,init.headers,init.body);
    if(!out)throw Error('socket lost '+token);
    return new Response(Buffer.isBuffer(out[1])?out[1]:JSON.stringify(out[1]),{status:out[0],headers:out[2]});
  }
  const clients={};
  f.publish=async(b=batch())=>{
    const client=clients[b.sink]??=makeSinkAuth({sink:b.sink,repo:name,repoId:42,enabled:true,
      env:Object.assign({MCP_AUDIT_UPLOAD_AUTH:'token',MCP_TAIL_UPLOAD_AUTH:'token',AUDIT_LOG_TOKEN:token,LOG_KEEP_TOKEN:token},f.env),
      legacyGh:()=>{f.invalid.push('pool');throw Error('pool');},fetchImpl:transport,log:m=>f.logs.push(m)});
    const result=await publishBatch(client.gh,b);
    assert.ok(!JSON.stringify([result,f.logs]).includes(token));return result;
  };
  f.transport=transport;
  // The fixture's own view, outside the client under test.
  f.ask=async url=>(await transport('https://api.github.com'+url,{method:'GET',redirect:'error',
    headers:{authorization:'Bearer '+(f.current??token)}})).json();
  return f;
}
function scenario(title,fn,{skip=false,offline=false}={}){
  for(const wire of [false,true])test(`projection ${wire?'HTTP':'local'}: ${title}`,{timeout:30000,skip},async t=>{
    const f=await fixture(t,wire);await fn(f,t);
    if(offline){assert.deepEqual(f.seen,[]);assert.deepEqual(f.invalid,[]);return;}
    assert.deepEqual(f.invalid,[]);assert.ok(f.seen.length>0);
    assert.deepEqual(f.seen[0],['GET','/repositories/42','']);
    assert.ok(f.patches.every(p=>p.force===false));
  });
}
const halted={state:'halted',code:'receipt_divergent'};
scenario('one commit contains exact audit multiplicity and schema-1 receipt',async f=>{
  const base=f.advance({[day]:prior}),b=batch(),r=await f.publish(b);
  assert.deepEqual(r,{state:'published',code:'published',commit_sha:f.refs.get(f.active)});
  assert.equal(f.commits.get(r.commit_sha).parent,base);assert.equal(f.patches.length,1);
  assert.deepEqual(f.paths(),[shard,checkpoint,day]);assert.deepEqual(f.get(day),Buffer.from(prior+line+line));
  assert.deepEqual(JSON.parse(f.get(shard)),expected(b));assert.equal(f.writes.length,6);
  assert.equal(f.get(checkpoint).toString(),JSON.stringify({schema:1,through:2,sha256:b.sha256,receipts:1})+'\n');
});
scenario('R5 missing final LF gets exactly one separator',async f=>{
  f.advance({[day]:'{}'});
  assert.equal((await f.publish(batch())).state,'published');
  assert.deepEqual(f.get(day),Buffer.from('{}\n'+line+line));
});
scenario('UTC midnight splits two day files in one commit',async f=>{
  const b=batch('audit',true);assert.equal((await f.publish(b)).state,'published');
  assert.equal(f.get(day).toString(),'{"tool":"1"}\n');assert.equal(f.get(tomorrow).toString(),'{"tool":"2"}\n');
  assert.deepEqual(JSON.parse(f.get(shard)),{...expected(b),paths:[day,tomorrow]});assert.equal(f.patches.length,1);
});
scenario('tail segment is immutable and replay writes nothing',async f=>{
  const b=batch('tail');assert.equal((await f.publish(b)).state,'published');const n=f.writes.length;
  assert.deepEqual(f.paths(),[shard,checkpoint,segment]);assert.deepEqual(f.get(segment),b.bytes);
  assert.deepEqual(JSON.parse(f.get(shard)).paths,[segment]);
  assert.equal((await f.publish(b)).state,'already_published');assert.equal(f.writes.length,n);
});
scenario('audit replay returns already_published without another append',async f=>{
  assert.equal((await f.publish()).state,'published');const n=f.writes.length;
  assert.equal((await f.publish()).state,'already_published');assert.equal(f.writes.length,n);
  assert.equal(f.get(day).toString(),line+line);
});
scenario('socket loss after applied PATCH reconciles the receipt',async f=>{
  f.fault=()=> 'lost';const r=await f.publish();assert.equal(r.state,'published');
  assert.equal(r.commit_sha,f.patches[0].sha);assert.equal(f.patches.length,1);assert.equal(f.get(day).toString(),line+line);
  assert.ok(f.seen.some(([,p,q])=>p.endsWith(shard)&&q==='?ref='+r.commit_sha));
});
scenario('lost PATCH and a later writer reconcile at the current head',async f=>{
  f.fault=()=> 'advance';const r=await f.publish();assert.equal(r.state,'published');
  assert.notEqual(f.patches[0].sha,r.commit_sha);assert.equal(r.commit_sha,f.refs.get(f.active));
  assert.equal(f.get(day).toString(),line+line+other);assert.equal(f.patches.length,1);
  assert.ok(f.seen.some(([,p,q])=>p.endsWith(shard)&&q==='?ref='+r.commit_sha));
});
for(const code of [409,422])scenario(`${code} rebuild preserves a concurrent same-day append`,async f=>{
  f.advance({[day]:prior});let winner;
  f.fault=n=>{if(n===1){winner=f.advance({[day]:prior+other});return code;}};
  const r=await f.publish();assert.equal(r.state,'published');assert.equal(f.patches.length,2);
  assert.equal(f.commits.get(r.commit_sha).parent,winner);assert.equal(f.get(day).toString(),prior+other+line+line);
});
scenario('same range with another digest halts before writes',async f=>{
  f.advance({[day]:line+line,[marker]:JSON.stringify({...expected(batch()),sha256:'0'.repeat(64)})});
  assert.deepEqual(await f.publish(),halted);assert.equal(f.writes.length,0);
});
scenario('overlapping receipt halts before writes',async f=>{
  f.advance({[marker.replace('1-2','1-3')]:JSON.stringify({...expected(batch()),last:3})});
  assert.deepEqual(await f.publish(),halted);assert.equal(f.writes.length,0);
});
scenario('receipt without data or with a missing copy halts',async f=>{
  f.advance({[marker]:JSON.stringify(expected(batch()))});assert.deepEqual(await f.publish(),halted);
  f.advance({[day]:line});assert.deepEqual(await f.publish(),halted);assert.equal(f.writes.length,0);
});
scenario('public repository halts before writes',async f=>{
  f.repo.private=false;assert.deepEqual(await f.publish(),{state:'halted',code:'dest_mismatch'});assert.equal(f.writes.length,0);
});
scenario('wrong repository ID halts before writes',async f=>{
  f.repo.id=43;assert.deepEqual(await f.publish(),{state:'halted',code:'dest_mismatch'});assert.equal(f.writes.length,0);
});
scenario('only target branch moves; unrelated branch stays identical',async f=>{
  const tree=f.commits.get(f.unrelated).tree;assert.equal((await f.publish()).state,'published');
  assert.notEqual(f.refs.get(f.active),f.initial);assert.equal(f.refs.get('main'),f.unrelated);
  assert.equal(f.commits.get(f.refs.get('main')).tree,tree);assert.equal(f.refs.size,2);
});
scenario('five conflicts return retry without visible partial state',async f=>{
  f.fault=()=>409;assert.deepEqual(await f.publish(),{state:'retry',code:'retry_exhausted'});
  assert.equal(f.patches.length,5);assert.equal(f.refs.get(f.active),f.initial);assert.deepEqual(f.paths(),[]);
});
scenario('upstream credential echo stays out of logs and result',async f=>{
  f.refuse=true;const r=await f.publish();assert.deepEqual(r,{state:'halted',code:'http_403'});
  assert.equal(f.logs.length,1);assert.ok(!JSON.stringify([f.logs,r]).includes('upstream echoed'));assert.equal(f.patches.length,0);
});
scenario('unset receipt never overwrites an existing immutable segment',async f=>{
  f.advance({[segment]:'existing'});assert.deepEqual(await f.publish(batch('tail')),halted);assert.equal(f.writes.length,0);
});
scenario('truncated tree is not evidence that a receipt is absent',async f=>{
  f.truncated=true;assert.deepEqual(await f.publish(),{state:'retry',code:'incomplete_tree'});assert.equal(f.writes.length,0);
});
scenario('unapplied 503 retries from fresh head when receipt is absent',async f=>{
  f.fault=n=>n===1?503:undefined;assert.equal((await f.publish()).state,'published');
  assert.equal(f.patches.length,2);assert.equal(f.get(day).toString(),line+line);
});
scenario('original audit time wins over delayed journal admission',async f=>{
  const b=batch(),rows=b.bytes.toString().trimEnd().split('\n').map(s=>JSON.parse(s));
  for(const row of rows)row.body.at='2026-12-20T01:00:00+05:30';
  b.bytes=Buffer.from(rows.map(r=>JSON.stringify(r)+'\n').join(''));
  b.sha256=createHash('sha256').update(b.bytes).digest('hex');
  assert.equal((await f.publish(b)).state,'published');assert.equal(f.get(day),undefined);
  assert.equal(f.get(tomorrow).toString(),(JSON.stringify(rows[0].body)+'\n').repeat(2));
});
scenario('name recycled after ID resolution halts before the first blob',async f=>{
  f.named={...f.repo,id:99};assert.deepEqual(await f.publish(),{state:'halted',code:'dest_mismatch'});
  assert.equal(f.writes.length,0);
});
scenario('matching receipt with a substituted target path is divergent',async f=>{
  f.advance({[day]:line+line,[marker]:JSON.stringify({...expected(batch()),paths:[tomorrow]})});
  assert.deepEqual(await f.publish(),halted);assert.equal(f.writes.length,0);
});
scenario('later contiguous range publishes identical events without content dedup',async f=>{
  const b=batch();assert.equal((await f.publish(b)).state,'published');
  const rows=b.bytes.toString().trimEnd().split('\n').map(s=>JSON.parse(s));
  b.first=3;b.last=4;b.bytes=Buffer.from(rows.map(r=>JSON.stringify({...r,seq:r.seq+2})+'\n').join(''));
  b.sha256=createHash('sha256').update(b.bytes).digest('hex');
  assert.equal((await f.publish(b)).state,'published');assert.equal(f.get(day).toString(),line.repeat(4));
  assert.equal((await f.publish()).state,'already_published');assert.equal(f.patches.length,2);
});

const folder=marker.slice(0,marker.lastIndexOf('/')+1);
const digest=b=>{b.sha256=createHash('sha256').update(b.bytes).digest('hex');return b;};
function events(...bodies){
  const b=batch();b.last=bodies.length;
  b.bytes=Buffer.from(bodies.map((body,i)=>JSON.stringify({at:'2026-12-18T00:00:00.000Z',
    body,kind:'event',seq:i+1,sink:'audit',stream})+'\n').join(''));
  return digest(b);
}
async function twice(f,code){
  for(let i=0;i<2;i++)assert.deepEqual(await f.publish(),{state:'halted',code});
  assert.equal(f.writes.length,0);
}
scenario('large archive: a recursive listing is cut off by entry count, and the walk never asks for one',async f=>{
  const elsewhere=`.mcp-receipts/v1/${'f'.repeat(32)}/1-1.json`;
  const small=f.commits.get(f.advance({[day]:prior,[elsewhere]:'other'})).tree;
  f.advance(Object.fromEntries(Array.from({length:10001},(_,i)=>['.archive/'+i,'old'])));
  assert.equal((await f.publish()).state,'published');assert.equal((await f.publish()).state,'already_published');
  assert.equal(f.paths().length,10005);assert.equal(f.get(day).toString(),prior+line+line);
  // The stream has no receipt folder before its first batch, and the replay reads the checkpoint.
  assert.deepEqual([...new Set(f.walk)].sort(),['','.mcp-receipts/','.mcp-receipts/v1/',
    'github-mcp-audit/','github-mcp-audit/2026-12/'].sort());
  assert.ok(!f.seen.some(([,p,q])=>p.includes('/git/trees/')&&q));assert.equal(f.patches.length,1);
  // Control, asked of the fixture directly: at this head a recursive listing stops at the entry limit,
  // before the receipt and the day file, so a recursive walk would have seen neither. The same request
  // on the small tree is complete: the cut comes from the size, not from the query.
  const cut=await f.ask(`/repositories/42/git/trees/${f.commits.get(f.refs.get(f.active)).tree}?recursive=1`);
  assert.equal(cut.truncated,true);assert.equal(cut.tree.length,f.cap);
  assert.ok(cut.tree.every(e=>e.path==='.archive'||e.path.startsWith('.archive/')));
  const whole=await f.ask(`/repositories/42/git/trees/${small}?recursive=1`);
  assert.equal(whole.truncated,false);
  assert.deepEqual(whole.tree.filter(e=>e.type==='blob').map(e=>e.path),[elsewhere,day]);
});
for(const [what,dir] of [['receipt',folder],['day','github-mcp-audit/2026-12/']])
  scenario(`truncated required ${what} directory fails closed`,async f=>{
    f.advance({[marker]:JSON.stringify(expected(batch())),[day]:line+line});f.truncated=dir;
    assert.deepEqual(await f.publish(),{state:'retry',code:'incomplete_tree'});assert.equal(f.writes.length,0);
  });
for(const status of [401,403])scenario(`paused ${status} stays halted on second publish`,async f=>{
  f.deny=status;await twice(f,'http_'+status);assert.equal(f.logs.length,1);
  assert.equal(f.seen.length,status===401?2:1);
});
scenario('repository ID 404 stays halted on second publish',async f=>{
  f.deny=404;await twice(f,'dest_mismatch');assert.equal(f.seen.length,1);
});
scenario('missing branch stays halted on second publish',async f=>{
  f.noBranch=true;await twice(f,'http_404');assert.equal(f.seen.filter(([,p])=>p.includes('/git/ref/')).length,2);
});
for(const [code,env] of [['missing_token',{AUDIT_LOG_TOKEN:''}],['invalid_auth',{MCP_AUDIT_UPLOAD_AUTH:'bad'}],
  ['app_config',{MCP_AUDIT_UPLOAD_AUTH:'app'}]])
  scenario(`${code} stays halted without requests`,async f=>{f.env=env;await twice(f,code);assert.equal(f.logs.length,1);},{offline:true});
for(const full_name of ['OWNER/Private','new-owner/renamed'])scenario(`same ID accepts ${full_name} without name routing`,async f=>{
  f.repo.full_name=full_name;assert.equal((await f.publish()).state,'published');
  assert.equal((await f.publish()).state,'already_published');assert.equal(f.patches.length,1);
  assert.ok(f.seen.every(([,p])=>/^\/repositories\/42(?:\/|$)/.test(p)));
});
function temp(t){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'project-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));return dir;
}
scenario('401 rotation retries with only the refreshed sink identity',async f=>{
  f.rotate=true;f.env={MCP_AUDIT_UPLOAD_AUTH:'token',AUDIT_LOG_TOKEN:token};
  const c=makeSinkAuth({sink:'audit',repo:name,repoId:42,enabled:true,env:f.env,fetchImpl:f.transport});
  const result=await publishBatch(c.gh,batch());
  assert.equal(result.state,'published');assert.equal(f.patches.length,1);assert.ok(f.current);
  assert.deepEqual(f.seen.slice(0,2).map(r=>r[1]),['/repositories/42','/repositories/42']);
});
function appFixture(f,t){
  const file=path.join(temp(t),'key.pem');
  fs.writeFileSync(file,generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs1'}),{mode:0o600});
  f.repo.full_name='owner/renamed';f.app=true;
  f.env={MCP_AUDIT_UPLOAD_AUTH:'app',MCP_AUDIT_UPLOAD_APP_ID:'100',MCP_AUDIT_UPLOAD_INSTALLATION_ID:'123',
    MCP_AUDIT_UPLOAD_PRIVATE_KEY_FILE:file,AUDIT_LOG_TOKEN:''};
}
scenario('renamed App destination mints by repository ID and verifies the grant',async(f,t)=>{
  appFixture(f,t);assert.equal((await f.publish()).state,'published');
  assert.deepEqual(f.mint,{repository_ids:[42],permissions:{contents:'write',metadata:'read'}});
  assert.equal((await f.publish()).state,'already_published');assert.equal(f.mints,1);
});
scenario('wrong App grant ID stays halted before repository access',async(f,t)=>{
  appFixture(f,t);f.repo.id=99;await twice(f,'dest_mismatch');assert.equal(f.logs.length,1);
  assert.deepEqual(f.mint.repository_ids,[42]);assert.equal(f.mints,1);
},{offline:true});
scenario('legacy audit writer and projected sorted event are byte identical',async f=>{
  const now=new Date('2026-12-18T10:00:00.000Z');
  const ev=auditEventFor({method:'tools/call',params:{name:'fetch',arguments:{owner:'a',repo:'b',branch:'main',path:'x'},
    _meta:{traceparent:'00-'+'a'.repeat(32)+'-'+'b'.repeat(16)+'-01'}}},now);
  Object.assign(ev,{outcome:'ok',ms:8,gh:2,src:'primary=2'});
  const writes=[],log=makeAuditLog({repoSpec:name,branch:'main',usage:{on:false},flushAt:0,now:()=>now,appendText:async x=>writes.push(x)});
  log.add([ev]);await log.flush();
  const sorted=Object.fromEntries(Object.keys(ev).sort().map(k=>[k,ev[k]]));
  assert.notEqual(JSON.stringify(sorted)+'\n',writes[0].text);
  assert.equal((await f.publish(events(sorted))).state,'published');
  assert.deepEqual(f.get(day),Buffer.from(writes[0].text));assert.match(writes[0].text,/^{"at":"[^"]+","conn":"local","tool":"fetch","decision":"allow"/);
});
// Sorted keys in, legacy field order out. Converting the unzoned time to UTC moves 00:00:01 to the day
// before east of Greenwich and 23:59:59 to the day after west of it; the written day must win in both.
const unzoned=at=>({at,conn:'local',decision:'allow',tool:'fetch'});
const legacyLine=at=>`{"at":"${at}","conn":"local","tool":"fetch","decision":"allow"}\n`;
for(const clock of ['00:00:01','23:59:59'])scenario(`unzoned legacy audit time ${clock} keeps its calendar date and legacy bytes`,async f=>{
  const at='2026-12-19T'+clock,ev=unzoned(at);assert.notEqual(JSON.stringify(ev)+'\n',legacyLine(at));
  assert.equal((await f.publish(events(ev))).state,'published');
  assert.deepEqual(f.paths(),[shard.replace('1-2','1-1'),checkpoint,tomorrow]);assert.equal(f.get(tomorrow).toString(),legacyLine(at));
});
// CI hosts run in UTC, where both readings give the same day. Pin the zone in a child process.
const probe=`import {projectBytes} from ${JSON.stringify(new URL('../journal-receipt.mjs',import.meta.url).href)};
const b=JSON.parse(process.env.PROJECTION_BATCH);b.bytes=Buffer.from(b.bytes,'base64');
const at=JSON.parse(b.bytes.toString().split('\\n')[0]).body.at;
console.log(JSON.stringify({offset:new Date(at).getTimezoneOffset(),converted:new Date(at).toISOString().slice(0,10),
  files:[...projectBytes(b).files].map(([p,bytes])=>[p,bytes.toString()])}));`;
for(const [zone,offset,clock,converted] of [['Asia/Kolkata',-330,'00:00:01','2026-12-18'],
  ['America/Los_Angeles',480,'23:59:59','2026-12-20']])
  test(`projection TZ=${zone}: unzoned ${clock} keeps the written day although UTC conversion gives ${converted}`,{timeout:30000},()=>{
    const at='2026-12-19T'+clock,b=events(unzoned(at)),env={...process.env,TZ:zone,
      PROJECTION_BATCH:JSON.stringify({...b,bytes:b.bytes.toString('base64')})};
    delete env.NODE_TEST_CONTEXT;
    const run=spawnSync(process.execPath,['--input-type=module'],{input:probe,env,encoding:'utf8',timeout:20000});
    assert.equal(run.status,0,run.stderr);const out=JSON.parse(run.stdout);
    // Control: the child really runs in that zone, and there a UTC conversion would file under another day.
    assert.equal(out.offset,offset);assert.equal(out.converted,converted);
    assert.deepEqual(out.files,[[tomorrow,legacyLine(at)]]);
  });
for(const kind of ['digest','sequence'])scenario(`invalid ${kind} gives invalid_batch before any request`,async f=>{
  const b=batch();
  if(kind==='digest')b.sha256='0'.repeat(64);
  else{b.bytes=Buffer.from(b.bytes.toString().replace('"seq":1','"seq":9'));digest(b);}
  assert.deepEqual(await f.publish(b),{state:'halted',code:'invalid_batch'});
},{offline:true});
scenario('malformed receipt is divergent',async f=>{
  f.advance({[marker]:'{bad',[day]:line+line});assert.deepEqual(await f.publish(),halted);assert.equal(f.writes.length,0);
});
scenario('unterminated day file gets exactly one separator',async f=>{
  f.advance({[day]:prior.trimEnd()});assert.equal((await f.publish()).state,'published');assert.equal(f.get(day).toString(),prior+line+line);
});
for(const conflict of [false,true])scenario(`same-stream 409 winner has ${conflict?'divergent':'matching'} receipt`,async f=>{
  const r=expected(batch());if(conflict)r.sha256='1'.repeat(64);let winner;
  f.fault=()=>{winner=f.advance({[day]:line+line,[marker]:JSON.stringify(r)});return 409;};
  const result=await f.publish();
  assert.deepEqual(result,conflict?halted:{state:'already_published',code:'already_published',commit_sha:winner});
  assert.equal(f.patches.length,1);assert.equal(f.writes.length,6);assert.equal(f.refs.get(f.active),winner);
  assert.equal(f.get(day).toString(),line+line);
});
scenario('applied PATCH 408 reconciles the receipt without resending',async f=>{
  f.fault=()=> '408';const r=await f.publish();assert.equal(r.state,'published');assert.equal(f.patches.length,1);
  assert.ok(f.seen.some(([,p,q])=>p.endsWith(shard)&&q==='?ref='+r.commit_sha));assert.equal(f.get(day).toString(),line+line);
});
scenario('row 7 SQLite seal publishes and replays without acknowledging locally',async(f,t)=>{
  const j=openJournalBatch({dir:path.join(temp(t),'journal'),env:{},now:()=>Date.parse('2026-12-18T00:00:00Z')});
  try{
    const id=j.bind('audit',destination),ev={at:'2026-12-18T00:00:00.000Z',conn:'local',tool:'fetch',decision:'allow'};
    j.append(id,'event',ev);const key=j.seal(id).id,b=j.read(key);
    assert.equal((await f.publish(b)).state,'published');assert.equal((await f.publish(j.read(key))).state,'already_published');
    assert.equal(f.get(day).toString(),JSON.stringify(ev)+'\n');assert.deepEqual(j.pending(id),[key]);assert.equal(f.patches.length,1);
    assert.equal(JSON.parse(f.get(`.mcp-receipts/v1/${key.replace('/','/00000000/')}.json`)).sha256,b.sha256);
  }finally{j.close();}
},{skip:!journalAvailable().ok});
for(const [label,p,mode] of [['symlink parent','github-mcp-audit','120000'],['symlink leaf',day,'120000'],
  ['executable day',day,'100755'],['symlink receipt',marker,'120000'],['blob parent','.mcp-receipts/v1','100644']])
  scenario(`${label} refuses publication`,async f=>{
    f.modes[p]=mode;f.advance({[p]:'not a regular target'});assert.deepEqual(await f.publish(),halted);assert.equal(f.writes.length,0);
  });
for(const leaf of ['3-4.json','foreign.txt'])scenario(`receipt folder refuses ${leaf}`,async f=>{
  f.advance({[folder+leaf]:'{}'});assert.deepEqual(await f.publish(),halted);assert.equal(f.writes.length,0);
});

// Rate limiting is transient: retry/rate_limited, and the sink is not paused, so the next call asks again.
const quota={'x-ratelimit-limit':'5000','x-ratelimit-remaining':'0','x-ratelimit-reset':'1797650000'};
const throttled={state:'retry',code:'rate_limited'};
async function recovers(f){
  assert.deepEqual(f.logs,[]);assert.equal(f.refs.get(f.active),f.initial);assert.deepEqual(f.paths(),[]);
  f.limit=null;assert.equal((await f.publish()).state,'published');assert.equal(f.get(day).toString(),line+line);
}
scenario('primary rate limit 403 is retry and does not pause the sink',async f=>{
  f.limit=()=>[403,{message:'API rate limit exceeded for installation ID 123. '+token},quota];
  for(const n of [1,2]){assert.deepEqual(await f.publish(),throttled);assert.equal(f.seen.length,n);}
  assert.equal(f.writes.length,0);await recovers(f);
});
scenario('secondary rate limit 403 with retry-after on a write is retry with the wait',async f=>{
  f.limit=method=>method==='POST'&&[403,{message:'You have exceeded a secondary rate limit. '+token},
    {'retry-after':'60','x-ratelimit-remaining':'4990'}];
  for(const n of [1,2]){assert.deepEqual(await f.publish(),{...throttled,retry_after:60});assert.equal(f.writes.length,n);}
  assert.equal(f.patches.length,0);await recovers(f);
});
for(const [label,status,message,headers,extra] of [
  ['secondary rate limit 403 by message only',403,'You have exceeded a secondary rate limit. Please wait.',undefined,{}],
  ['403 with only a retry-after header',403,'Forbidden',{'retry-after':'7'},{retry_after:7}],
  ['429 with retry-after',429,'Too Many Requests',{'retry-after':'30'},{retry_after:30}],
  ['429 with an oversized retry-after (bounded to one hour)',429,'slow down',{'retry-after':'86400'},{retry_after:3600}],
  ['429 with a date retry-after (no seconds exposed)',429,'slow down',{'retry-after':'Fri, 18 Dec 2026 23:59:59 GMT'},{}],
  ['429 at the exhausted primary limit',429,'API rate limit exceeded',quota,{}]])
  scenario(`${label} is retry on a read`,async f=>{
    f.limit=(method,p)=>p.includes('/git/ref/')&&[status,{message:message+' '+token},headers];
    for(const n of [1,2]){assert.deepEqual(await f.publish(),{...throttled,...extra});assert.equal(f.seen.length,2*n);}
    assert.equal(f.writes.length,0);await recovers(f);
  });
for(const status of [403,429])scenario(`rate-limited PATCH ${status} is retry without a rebuild or a visible commit`,async f=>{
  f.limit=method=>method==='PATCH'&&[status,{message:'You have exceeded a secondary rate limit. '+token},{'retry-after':'5'}];
  assert.deepEqual(await f.publish(),{...throttled,retry_after:5});
  assert.equal(f.writes.filter(p=>p.includes('/git/refs/')).length,1);assert.equal(f.patches.length,0);
  await recovers(f);assert.equal(f.patches.length,1);
});
scenario('permission 403 with quota left and no retry-after stays halted and paused',async f=>{
  f.limit=()=>[403,{message:'Resource not accessible by integration '+token},{'x-ratelimit-limit':'5000','x-ratelimit-remaining':'4999'}];
  await twice(f,'http_403');assert.equal(f.seen.length,1);assert.equal(f.logs.length,1);
});
scenario('401 stays halted even with rate-limit headers',async f=>{
  f.limit=()=>[401,{message:'Bad credentials '+token},{...quota,'retry-after':'60'}];
  await twice(f,'http_401');assert.equal(f.seen.length,2);assert.equal(f.logs.length,1);
});
scenario('429 without rate-limit evidence keeps its previous answer',async f=>{
  f.limit=(method,p)=>p.includes('/git/ref/')&&[429,{message:token}];
  assert.deepEqual(await f.publish(),{state:'retry',code:'github_request_failed'});assert.deepEqual(f.logs,[]);
});
// Existing callers address the repository by name and pass no repoId: for them nothing changes.
test('projection: a name-addressed strict sink still pauses on a rate-limit 403',async()=>{
  const logs=[],c=makeSinkAuth({sink:'audit',repo:name,enabled:true,env:{MCP_AUDIT_UPLOAD_AUTH:'token',AUDIT_LOG_TOKEN:token},
    log:m=>logs.push(m),fetchImpl:async()=>new Response(JSON.stringify({message:'API rate limit exceeded'}),
      {status:403,headers:{...quota,'retry-after':'60'}})});
  for(let i=0;i<2;i++)await assert.rejects(c.gh('GET','/repos/'+name),
    e=>e.code==='http_403'&&e.retry_after===undefined&&!Object.hasOwn(e,'rateLimit'));
  assert.deepEqual([c.status().state,c.status().code,logs.length],['paused','http_403',1]);
});

// ---- hardening B, R1: sharded receipts + frontier.json ----
function later(first,count=2){
  const b=batch();b.first=first;b.last=first+count-1;
  b.bytes=Buffer.from(Array.from({length:count},(_,i)=>JSON.stringify({at:'2026-12-18T23:59:59.999Z',
    body:{tool:'n'+(first+i)},kind:'event',seq:first+i,sink:'audit',stream})+'\n').join(''));
  return digest(b);
}
const shardOf=(first,last)=>`${folder}${String(Math.floor(first/4096)).padStart(8,'0')}/${first}-${last}.json`;
const saved=f=>JSON.parse(f.get(checkpoint));
const listed=f=>[...new Set(f.walk)].sort();
const dayDirs=['','github-mcp-audit/','github-mcp-audit/2026-12/'];
test('R1 receipt shards and checkpoint: bucket = floor(first/4096), closed checkpoint schema',async()=>{
  const {shardedReceiptPath,checkpointPath,buildCheckpoint,parseCheckpoint,receiptPath}=await import('../journal-receipt.mjs');
  const r=(first,last)=>({stream,first,last});
  assert.equal(shardedReceiptPath(r(1,2)),shard);assert.equal(receiptPath(r(1,2)),marker);    // the flat path is unchanged
  assert.equal(shardedReceiptPath(r(4095,5000)),folder+'00000000/4095-5000.json');
  assert.equal(shardedReceiptPath(r(4096,4096)),folder+'00000001/4096-4096.json');
  assert.equal(shardedReceiptPath(r(4096*123456789,4096*123456789)),folder+'123456789/505679007744-505679007744.json');
  assert.equal(checkpointPath(stream),checkpoint);
  const c={schema:1,through:7,sha256:'a'.repeat(64),receipts:3};
  assert.deepEqual(buildCheckpoint({through:7,sha256:'a'.repeat(64),receipts:3}),c);
  assert.deepEqual(parseCheckpoint(Buffer.from(JSON.stringify(c)+'\n')),c);
  for(const bad of [{...c,schema:2},{...c,extra:1},{...c,through:0},{...c,receipts:8},{...c,receipts:0},{...c,sha256:'A'.repeat(64)},
    {schema:1,through:7,sha256:c.sha256},[],null,'x'])assert.equal(parseCheckpoint(Buffer.from(JSON.stringify(bad))),null);
  assert.equal(parseCheckpoint(Buffer.from('{bad')),null);
  assert.throws(()=>buildCheckpoint({through:1,sha256:'x',receipts:1}),/invalid_checkpoint/);
});
scenario('R1 every batch writes its receipt shard and frontier.json in the same commit; later batches list no receipt folder',async f=>{
  const one=batch(),two=later(3),three=later(5,1);
  assert.equal((await f.publish(one)).state,'published');
  f.walk.length=0;f.seen.length=0;f.writes.length=0;
  assert.equal((await f.publish(two)).state,'published');
  assert.deepEqual(saved(f),{schema:1,through:4,sha256:two.sha256,receipts:2});
  assert.equal(f.writes.length,6);assert.equal(f.patches.length,2);               // day, receipt, checkpoint blobs + tree, commit, ref
  assert.deepEqual(listed(f),dayDirs);                                             // no receipt directory at all
  assert.equal(f.seen.filter(([,p])=>p.endsWith('/contents/'+checkpoint)).length,1);
  assert.equal((await f.publish(three)).state,'published');
  assert.deepEqual(saved(f),{schema:1,through:5,sha256:three.sha256,receipts:3});
  assert.deepEqual(f.paths(),[shard,shardOf(3,4),shardOf(5,5),checkpoint,day]);
  const n=f.writes.length;
  for(const b of [one,two,three])assert.equal((await f.publish(b)).state,'already_published');   // any earlier batch replays
  assert.equal(f.writes.length,n);assert.deepEqual(listed(f),dayDirs);
  assert.equal(f.get(day).toString().split('\n').length,6);
});
scenario('R1 with a checkpoint: gap, overlap, other digest, missing or malformed receipt, malformed checkpoint all halt before writes',async f=>{
  const one=batch(),two=later(3);
  assert.equal((await f.publish(one)).state,'published');assert.equal((await f.publish(two)).state,'published');
  const n=f.writes.length,good=f.get(checkpoint).toString(),head=f.refs.get(f.active);
  assert.deepEqual(await f.publish(later(6)),halted);                              // gap: 5 is missing
  assert.deepEqual(await f.publish(later(4)),halted);                              // overlaps 3-4
  assert.deepEqual(await f.publish(later(3,1)),halted);                            // inside 3-4, no such receipt
  const forged=later(3);forged.bytes=Buffer.from(forged.bytes.toString().replace('n3','x3'));digest(forged);
  assert.deepEqual(await f.publish(forged),halted);                                // same range, another digest
  const first=batch();first.bytes=Buffer.from(first.bytes.toString().replace('same','else'));digest(first);
  assert.deepEqual(await f.publish(first),halted);                                 // an older range, another digest
  assert.equal(f.writes.length,n);assert.equal(f.refs.get(f.active),head);
  f.advance({[checkpoint]:'{bad'});assert.deepEqual(await f.publish(later(5)),halted);
  f.advance({[checkpoint]:JSON.stringify({schema:1,through:4,sha256:two.sha256,receipts:2,more:1})});
  assert.deepEqual(await f.publish(later(5)),halted);
  f.advance({[checkpoint]:good,[shardOf(3,4)]:'{bad'});assert.deepEqual(await f.publish(two),halted);
  f.advance({[shardOf(3,4)]:JSON.stringify({...expected(two),first:3,last:4,paths:[tomorrow]})});
  assert.deepEqual(await f.publish(two),halted);
  assert.equal(f.writes.length,n);
});
scenario('R1 migration: flat (legacy) receipts are listed only while frontier.json is missing; the next batch writes it',async f=>{
  const one=batch(),two=later(3),three=later(5);
  f.advance({[marker]:JSON.stringify(expected(one)),[day]:line+line});             // as published before hardening B
  assert.equal((await f.publish(one)).state,'already_published');                  // legacy replay: listed, nothing written
  assert.deepEqual(f.writes,[]);assert.ok(listed(f).includes(folder));assert.equal(f.get(checkpoint),undefined);
  f.walk.length=0;
  assert.equal((await f.publish(two)).state,'published');                          // listed once more, then the checkpoint exists
  assert.ok(listed(f).includes(folder));
  assert.deepEqual(saved(f),{schema:1,through:4,sha256:two.sha256,receipts:2});
  assert.deepEqual(f.paths(),[shardOf(3,4),marker,checkpoint,day]);                // the flat receipt stays where it is
  f.walk.length=0;const n=f.writes.length;
  assert.equal((await f.publish(one)).state,'already_published');                  // legacy receipt, found without a listing
  assert.equal((await f.publish(two)).state,'already_published');
  assert.equal(f.writes.length,n);
  assert.equal((await f.publish(three)).state,'published');
  assert.deepEqual(saved(f),{schema:1,through:6,sha256:three.sha256,receipts:3});
  assert.deepEqual(listed(f),dayDirs);
  const other=batch();other.bytes=Buffer.from(other.bytes.toString().replace('same','else'));digest(other);
  assert.deepEqual(await f.publish(other),halted);                                 // legacy range with another digest
});
for(const n of [5000,8192,8193])scenario(`B-W2 first publish with ${n} flat receipts and no frontier`,async f=>{
  const files={[day]:line.repeat(n)};
  for(let i=1;i<=n;i++)files[`${folder}${i}-${i}.json`]=JSON.stringify({...expected(batch()),first:i,last:i});
  f.advance(files);
  const b=later(n+1), result=await f.publish(b);
  assert.equal(f.walk.filter(p=>p===folder).length,1);
  if(n>8192){
    assert.deepEqual(result,{state:'halted',code:'legacy_inventory_limit'});
    assert.equal(f.writes.length,0);return;
  }
  assert.equal(result.state,'published');
  assert.deepEqual(saved(f),{schema:1,through:n+2,receipts:n+1,sha256:b.sha256});
  const before=f.writes.length;f.walk.length=0;
  assert.equal((await f.publish(b)).state,'already_published');
  assert.equal(f.writes.length,before);assert.ok(!listed(f).includes(folder));
});
for(const layout of ['sharded','legacy flat'])scenario(`R1 10,000 prior receipts (${layout}): publish and replay list O(1) directories, never the receipts`,async f=>{
  const prior=10000,files={[day]:line,[checkpoint]:JSON.stringify({schema:1,through:prior,sha256:'e'.repeat(64),receipts:prior})};
  for(let i=1;i<=prior;i++)files[layout==='sharded'?shardOf(i,i):`${folder}${i}-${i}.json`]='{}';
  f.advance(files);
  const b=later(prior+1);
  assert.equal((await f.publish(b)).state,'published');
  assert.deepEqual(listed(f),dayDirs);
  assert.equal(f.seen.filter(([,p])=>p.includes('/git/trees/')).length,3);        // root, sink folder, month: nothing else
  // frontier.json, and the one exact receipt path that must not exist yet (W1)
  assert.deepEqual(f.seen.filter(([m,p])=>m==='GET'&&p.includes('/contents/.mcp-receipts/')).map(([,p])=>p.slice(p.indexOf('/contents/')+10)),
    [checkpoint,`${folder}00000002/10001-10002.json`]);
  assert.deepEqual(saved(f),{schema:1,through:prior+2,sha256:b.sha256,receipts:prior+1});
  assert.deepEqual(JSON.parse(f.get(`${folder}00000002/10001-10002.json`)),{...expected(b),first:10001,last:10002});
  assert.equal(f.paths().length,prior+3);
  f.seen.length=0;f.walk.length=0;
  assert.equal((await f.publish(b)).state,'already_published');
  assert.deepEqual(listed(f),dayDirs);assert.equal(f.seen.filter(([,p])=>p.includes('/git/trees/')).length,3);
  assert.ok(f.seen.length<=10,`requests for a replay: ${f.seen.length}`);
});
scenario('R1 a lost PATCH is reconciled through the checkpoint at the new head',async f=>{
  assert.equal((await f.publish()).state,'published');
  f.fault=n=>n===2?'lost':undefined;
  const b=later(3),r=await f.publish(b);
  assert.equal(r.state,'published');assert.equal(f.patches.length,2);assert.equal(r.commit_sha,f.patches[1].sha);
  assert.deepEqual(saved(f),{schema:1,through:4,sha256:b.sha256,receipts:2});
  assert.ok(f.seen.some(([,p,q])=>p.endsWith(shardOf(3,4))&&q==='?ref='+r.commit_sha));
});

// W1: frontier.json set back (bad restore, manual edit) must not append rows a second time.
scenario('W1 a frontier rolled back by one batch: the batch is answered already_published from its receipt, nothing is appended',async f=>{
  const one=batch(),two=later(3),three=later(5);
  assert.equal((await f.publish(one)).state,'published');const early=f.get(checkpoint).toString();
  assert.equal((await f.publish(two)).state,'published');
  const body=f.get(day).toString(),n=f.writes.length;
  const head=f.advance({[checkpoint]:early});                                      // through: 2 again
  f.seen.length=0;f.walk.length=0;
  assert.deepEqual(await f.publish(two),{state:'already_published',code:'already_published',commit_sha:head});
  assert.equal(f.writes.length,n);assert.equal(f.get(day).toString(),body);assert.equal(f.refs.get(f.active),head);
  assert.equal(f.seen.filter(([,p])=>p.endsWith(shardOf(3,4))).length,1);          // one GET for the exact receipt
  assert.deepEqual(listed(f),dayDirs);
  const forged=later(3);forged.bytes=Buffer.from(forged.bytes.toString().replace('n3','x3'));digest(forged);
  assert.deepEqual(await f.publish(forged),halted);                                // same range, other rows
  assert.deepEqual(await f.publish(three),halted);                                 // 5 does not follow "through 2": not guessed
  assert.equal(f.writes.length,n);assert.equal(f.get(day).toString(),body);
  f.advance({[checkpoint]:JSON.stringify({schema:1,through:4,sha256:two.sha256,receipts:2})+'\n'});   // repaired
  assert.equal((await f.publish(three)).state,'published');
  assert.equal(f.get(day).toString().split('\n').length,7);
});
scenario('W1 a new range costs exactly one extra read: the receipt path that must be absent',async f=>{
  assert.equal((await f.publish(batch())).state,'published');
  f.seen.length=0;
  assert.equal((await f.publish(later(3))).state,'published');
  assert.deepEqual(f.seen.filter(([m,p])=>m==='GET'&&p.includes('/contents/.mcp-receipts/')).map(([,p])=>p.slice(p.indexOf('/contents/')+10)),
    [checkpoint,shardOf(3,4)]);
});
