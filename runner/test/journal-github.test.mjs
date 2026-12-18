import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {makeSinkAuth} from '../sink-auth.mjs';
import {publishBatch} from '../journal-github.mjs';

const stream='0123456789abcdef'.repeat(2), name='owner/private', token='fixture-only-no-output-8826';
const destination={kind:'github',repo_id:42,full_name:name,branch:'ops/logs'};
const day='github-mcp-audit/2026-12/2026-12-18.jsonl',tomorrow=day.replace('18.jsonl','19.jsonl');
const marker=`.mcp-receipts/v1/${stream}/1-2.json`,segment=`runner-logs/2026-12/pc/${stream}/1-2.jsonl`;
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
  const active=destination.branch, root='/repos/'+name;
  function put(map,value){const sha=id();map.set(sha,value);return sha;}
  function snapshot(branch=active){return trees.get(commits.get(refs.get(branch)).tree);}
  function advance(files={},branch=active){
    const parent=refs.get(branch),tree=new Map(parent?snapshot(branch):[]);
    for(const [p,b] of Object.entries(files))tree.set(p,put(blobs,Buffer.from(b)));
    const sha=put(commits,{tree:put(trees,tree),parent});refs.set(branch,sha);return sha;
  }
  const initial=advance(),unrelated=advance({'keep.txt':'untouched'},'main');
  const f={refs,initial,unrelated,advance,active,commits,trees,seen:[],writes:[],patches:[],logs:[],invalid:[],
    get:p=>blobs.get(snapshot().get(p)),paths:()=>[...snapshot().keys()].sort(),
    repo:{id:42,private:true,full_name:name}};
  function answer(method,url,headers,raw){
    const u=new URL(url,'https://api.github.com'),p=u.pathname,body=raw?JSON.parse(raw):null;
    const denied=[403,{message:'upstream echoed '+token}];
    if(new Headers(headers).get('authorization')!=='Bearer '+token){f.invalid.push('identity');return denied;}
    f.seen.push([method,p,u.search]);if(method!=='GET')f.writes.push(p);
    if(p==='/repositories/42' && method==='GET')return [200,f.repo];
    if(p===root && method==='GET')return [200,f.named??f.repo];
    if(!p.startsWith(root+'/')){f.invalid.push('route');return denied;}
    const route=p.slice(root.length);
    if(method==='GET'){
      if(route==='/git/ref/heads/'+active)return [200,{object:{sha:refs.get(active)}}];
      if(route.startsWith('/git/commits/')){
        const c=commits.get(route.split('/').at(-1));return [200,{tree:{sha:c.tree}}];
      }
      if(route.startsWith('/git/trees/') && u.search==='?recursive=1'){
        const map=trees.get(route.split('/').at(-1));
        return [200,{truncated:!!f.truncated,tree:[...map].map(([path,sha])=>({path,sha,type:'blob',mode:'100644'}))}];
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
        res.writeHead(out[0]);res.end(Buffer.isBuffer(out[1])?out[1]:JSON.stringify(out[1]));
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
    return new Response(Buffer.isBuffer(out[1])?out[1]:JSON.stringify(out[1]),{status:out[0]});
  }
  const clients={};
  f.publish=async(b=batch())=>{
    const client=clients[b.sink]??=makeSinkAuth({sink:b.sink,repo:name,repoId:42,enabled:true,
      env:{MCP_AUDIT_UPLOAD_AUTH:'token',MCP_TAIL_UPLOAD_AUTH:'token',AUDIT_LOG_TOKEN:token,LOG_KEEP_TOKEN:token},
      legacyGh:()=>{f.invalid.push('pool');throw Error('pool');},fetchImpl:transport,log:m=>f.logs.push(m)});
    const result=await publishBatch(client.gh,b);
    assert.ok(!JSON.stringify([result,f.logs]).includes(token));return result;
  };
  return f;
}
function scenario(title,fn){
  for(const wire of [false,true])test(`projection ${wire?'HTTP':'local'}: ${title}`,{timeout:30000},async t=>{
    const f=await fixture(t,wire);await fn(f);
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
  assert.deepEqual(f.paths(),[marker,day]);assert.deepEqual(f.get(day),Buffer.from(prior+line+line));
  assert.deepEqual(JSON.parse(f.get(marker)),expected(b));assert.equal(f.writes.length,5);
});
scenario('UTC midnight splits two day files in one commit',async f=>{
  const b=batch('audit',true);assert.equal((await f.publish(b)).state,'published');
  assert.equal(f.get(day).toString(),'{"tool":"1"}\n');assert.equal(f.get(tomorrow).toString(),'{"tool":"2"}\n');
  assert.deepEqual(JSON.parse(f.get(marker)),{...expected(b),paths:[day,tomorrow]});assert.equal(f.patches.length,1);
});
scenario('tail segment is immutable and replay writes nothing',async f=>{
  const b=batch('tail');assert.equal((await f.publish(b)).state,'published');const n=f.writes.length;
  assert.deepEqual(f.paths(),[marker,segment]);assert.deepEqual(f.get(segment),b.bytes);
  assert.deepEqual(JSON.parse(f.get(marker)).paths,[segment]);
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
  assert.ok(f.seen.some(([,p,q])=>p.endsWith(marker)&&q==='?ref='+r.commit_sha));
});
scenario('lost PATCH and a later writer reconcile at the current head',async f=>{
  f.fault=()=> 'advance';const r=await f.publish();assert.equal(r.state,'published');
  assert.notEqual(f.patches[0].sha,r.commit_sha);assert.equal(r.commit_sha,f.refs.get(f.active));
  assert.equal(f.get(day).toString(),line+line+other);assert.equal(f.patches.length,1);
  assert.ok(f.seen.some(([,p,q])=>p.endsWith(marker)&&q==='?ref='+r.commit_sha));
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
