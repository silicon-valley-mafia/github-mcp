import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {createServer} from 'node:http';
import {PcAuditInboxStore} from '../src/pc-audit-inbox.js';
import {InboxArchive} from '../src/pc-inbox-archive.js';
const sqlite=await import('node:sqlite').catch(()=>null);
const check=(name,fn)=>test('archive: '+name,{skip:!sqlite && 'requires node:sqlite'},fn);
const pat={repo:'fixture/one',auth:'pat',secret:'PC_INBOX_PAT_ONE'};
const app={repo:'fixture/two',auth:'app'};
const digest=(a,b)=>createHash(a).update(b).digest('hex');
async function fixture(t,targets=[pat]) {
  const db=new sqlite.DatabaseSync(':memory:');
  const f={now:Date.UTC(2026,11,20),files:new Map(),calls:[],writes:0,alarm:null};
  const storage={
    sql:{exec(q,...args){const rows=db.prepare(q).all(...args);return {toArray:()=>rows};}},
    transactionSync(fn){db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}
      catch(e){db.exec('ROLLBACK');throw e;}},
    get:()=>structuredClone(f.state),put:(_,s)=>{f.state=structuredClone(s);},
    getAlarm:()=>f.alarm,setAlarm:n=>{f.alarm=n;},deleteAlarm:()=>{f.alarm=null;}
  };
  const env=f.env={PC_PROVIDER:'on',PC_AUDIT_INBOX:'on',PC_INBOX_ARCHIVE:'on',
    PC_INBOX_ARCHIVE_TARGETS:JSON.stringify(targets),PC_INBOX_PAT_ONE:'fixture-only',GH_APP_ID:'123'};
  if(targets.some(x=>x.auth==='app')) env.GH_APP_PRIVATE_KEY=generateKeyPairSync('rsa',
    {modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'});
  const handler=async(req,res)=>{
    const path=req.url.split('?')[0],auth=req.headers.authorization;
    f.calls.push([req.method,path]);
    const reply=(status,data={})=>{res.writeHead(status);res.end(JSON.stringify(data));};
    if(path==='/repos/fixture/deploy/actions/variables') {
      if(auth!=='Bearer fixture-settings')return reply(403);
      return reply(200,{variables:Object.entries(f.vars).map(([name,value])=>({name,value}))});
    }
    if(path.endsWith('/installation')) {
      if(auth.split('.').length!==3)return reply(401);
      return reply(200,{id:5});
    }
    let text='';
    for await(const chunk of req) text+=chunk;
    if(path==='/app/installations/5/access_tokens') {
      const body=JSON.parse(text);
      if(body.permissions.contents!=='write'||body.repositories.length!==1)return reply(403);
      return reply(201,{token:'app-'+body.repositories[0]});
    }
    const repo=path.split('/').slice(2,4).join('/');
    if(auth!=='Bearer '+(repo===pat.repo?'fixture-only':'app-'+repo.split('/')[1]))return reply(401);
    if(repo===f.fail)return reply(500);
    if(!path.includes('/contents/'))return reply(200,{full_name:repo,private:f.visibility!=='public',
      visibility:f.visibility||'private'});
    if(req.method==='PUT') {
      if(f.files.has(path))return reply(422);
      f.files.set(path,Buffer.from(JSON.parse(text).content,'base64'));
      f.writes++;
      if(f.drop){f.drop=false;res.destroy();return;}
      return reply(f.conflict||201);
    }
    const bytes=f.files.get(path);
    if(!bytes)return reply(404);
    const sha=digest('sha1',Buffer.concat([Buffer.from(`blob ${bytes.length}\0`),bytes]));
    return reply(200,{type:'file',size:bytes.length,encoding:'base64',sha:f.badSha?'0'.repeat(40):sha,
      content:(f.corrupt?Buffer.alloc(bytes.length):bytes).toString('base64')});
  };
  t.after(()=>db.close());
  let http;
  if(process.env.GITHUB_ACTIONS==='true') {
    const server=createServer(handler);
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.close();server.closeAllConnections();});
    http=(url,init)=>fetch(`http://127.0.0.1:${server.address().port}`+url.slice('https://api.github.com'.length),init);
  } else http=async(url,init)=>{
    let status,response;
    await handler({...init,url:url.slice('https://api.github.com'.length),
      async *[Symbol.asyncIterator](){if(init.body)yield init.body;}},
      {writeHead:n=>{status=n;},end:b=>{response=new Response(b,{status});},destroy(){throw Error('lost');}});
    return response;
  };
  f.open=()=>{
    f.store=new PcAuditInboxStore(storage,{},()=>f.now);
    f.engine=new InboxArchive(storage,f.store,env,http,()=>f.now);
  };
  f.open();
  f.add=(i=1,pad=0)=>{
    const at=new Date(f.now).toISOString();
    const r=f.store.submit({id:i.toString(16).padStart(32,'0'),at,
      body:{at,conn:'a'.repeat(16),tool:'t'+i,decision:'deny',code:'denied',path:'x'.repeat(pad)}});
    assert.ok(r.ok);
  };
  f.fire=async()=>{f.now=f.alarm;f.alarm=null;await f.engine.alarm();};
  return f;
}
check('role uses logs fallback, pins failed seal across restart and follows next rotation',async t=>{
  const f=await fixture(t,[{role:'pc_inbox',auth:'app'}]);
  Object.assign(f.env,{GH_REPO:'fixture/deploy',MCP_GH_PAT:'fixture-settings'});
  f.vars={LOG_KEEP_REPO:'fixture/two'};
  f.add();f.drop=true;
  await f.engine.schedule(true);await f.fire();
  assert.deepEqual(JSON.parse(f.store.archiveSeal()).repos,['fixture/two']);
  f.vars.PC_INBOX_REPO='fixture/three';
  f.open();await f.fire();
  assert.equal(f.store.status().rows,0);
  assert.equal(f.calls.filter(([,p])=>p.endsWith('/variables')).length,1);
  assert.ok([...f.files.keys()].every(p=>p.startsWith('/repos/fixture/two/contents/pc-inbox/')));
  f.add(2);await f.engine.schedule(true);await f.fire();
  assert.equal(f.state.results[0].repo,'fixture/three');
  assert.equal(f.calls.filter(([,p])=>p.endsWith('/variables')).length,2);
});
check('off and idle cost nothing; age defaults to seven days, zero disables age',async t=>{
  const f=await fixture(t);
  await f.engine.schedule();assert.equal(f.alarm,null);
  f.add();delete f.env.PC_INBOX_ARCHIVE;
  await f.engine.schedule(true);await f.engine.alarm();assert.equal(f.alarm,null);
  f.env.PC_INBOX_ARCHIVE='on';f.env.PC_INBOX_ARCHIVE_DAYS='0';
  await f.engine.schedule();assert.equal(f.alarm,null);
  delete f.env.PC_INBOX_ARCHIVE_DAYS;
  await f.engine.schedule();assert.equal(f.alarm,f.now+7*86400000);
  assert.equal(f.calls.length,0);
  await f.fire();assert.equal(f.store.status().rows,0);assert.equal(f.alarm,null);
});
check('750 records trigger without request-path network; bounded continuation',async t=>{
  const f=await fixture(t);
  for(let i=1;i<=750;i++) f.add(i);
  await f.engine.schedule();assert.equal(f.alarm,f.now);assert.equal(f.calls.length,0);
  await f.fire();assert.equal(f.store.status().rows,622);
  assert.equal(f.alarm,f.now);assert.ok(f.calls.length<=40);
  await f.fire();assert.equal(f.store.status().rows,494);assert.ok(f.alarm>f.now);
});
check('manual split at 256 KiB; PAT and two Apps verify every part and manifest before release',async t=>{
  const f=await fixture(t,[pat,app,{...app,repo:'fixture/three'}]);
  for(let i=1;i<=129;i++)f.add(i,1890);
  await f.engine.schedule(true);
  const release=f.store.release.bind(f.store);
  f.store.release=(...args)=>{
    assert.equal(f.files.size,9);
    for(const path of f.files.keys())assert.equal(f.calls.filter(([m,p])=>p===path).at(-1)[0],'GET');
    return release(...args);
  };
  await f.fire();
  assert.ok(f.calls.length<=40);
  assert.equal(f.state.results.filter(x=>x.result==='verified').length,3);
  assert.ok(f.calls.length<=36);
  assert.ok(f.state.last.last<129);
  for(const [path,bytes] of f.files) {
    assert.match(path,/\/pc-inbox\/2026\/12\/20\//);
    assert.ok(bytes.length<=262144);
    if(path.endsWith('-manifest.json')) {
      const manifest=JSON.parse(bytes);
      assert.equal(manifest.parts.length,2);
      for(const p of manifest.parts)assert.equal(p.sha256,digest('sha256',f.files.get(path.split('pc-inbox/')[0]+p.path)));
    }
  }
  f.store.release=release;
  await f.fire();assert.equal(f.store.status().rows,0);
});
for(const visibility of ['public','internal'])check('refuse '+visibility+' before any write',async t=>{
  const f=await fixture(t);f.visibility=visibility;f.add();
  await f.engine.schedule(true);await f.fire();
  assert.equal(f.writes,0);assert.equal(f.state.error,'not_private');assert.equal(f.store.status().rows,1);
});
check('partial failure pins seal and targets, keeps records and backs off',async t=>{
  const f=await fixture(t,[pat,app]);f.fail=app.repo;f.add();
  await f.engine.schedule(true);await f.fire();
  const seal=f.store.archiveSeal();
  assert.equal(f.store.status().rows,1);assert.equal(f.writes,2);
  assert.equal(f.alarm-f.now,60000);
  assert.deepEqual(f.state.results.map(x=>x.result),['verified','http_500']);
  const {stream,first,last,sha256}=JSON.parse(seal);
  assert.equal(f.store.release({stream,through:last,receipt:{first,last,sha256}}).code,'archive_pending');
  f.env.PC_INBOX_ARCHIVE_TARGETS=JSON.stringify([pat]);await f.fire();
  assert.equal(f.state.error,'seal_changed');assert.equal(f.alarm-f.now,120000);
  f.env.PC_INBOX_ARCHIVE_TARGETS=JSON.stringify([pat,app]);f.fail=null;
  f.open();await f.fire();assert.equal(f.writes,4);assert.equal(f.store.status().rows,0);
  assert.equal((await f.engine.status()).failures,2);
});
check('interruption before release and lost create answer reuse exact files after restart',async t=>{
  const f=await fixture(t);f.add();f.drop=true;
  await f.engine.schedule(true);await f.fire();assert.equal(f.writes,1);
  const seal=f.store.archiveSeal();f.open();f.add(2);
  f.store.release=()=>{throw Error('interrupted');};
  await f.fire();assert.equal(f.writes,2);assert.equal(f.store.archiveSeal(),seal);
  f.open();await f.fire();
  assert.equal(f.writes,2);assert.equal(f.store.status().rows,1);assert.equal(f.store.archiveSeal(),null);
});
for(const fault of ['badSha','corrupt'])check('mismatched '+fault+' blocks release',async t=>{
  const f=await fixture(t);f.add();f[fault]=true;
  await f.engine.schedule(true);await f.fire();
  assert.equal(f.state.error,'divergent');assert.equal(f.store.status().rows,1);
});
for(const code of [409,422])check(code+' identical racing create requires read-back',async t=>{
  const f=await fixture(t);f.add();f.conflict=code;
  await f.engine.schedule(true);await f.fire();assert.equal(f.store.status().rows,0);
  assert.equal(f.calls.length,7);
});
check('targets are bounded, credentials never fall back, no token in status',async t=>{
  const f=await fixture(t,[pat,app,app,app]);f.add();
  await f.engine.schedule(true);await f.fire();
  assert.equal(f.state.error,'invalid_config');assert.equal(f.calls.length,0);
  f.env.PC_INBOX_ARCHIVE_TARGETS=JSON.stringify([pat]);
  delete f.env.PC_INBOX_PAT_ONE;f.env.MCP_GH_PAT='not-an-archive-credential';
  await f.fire();assert.equal(f.calls.length,0);assert.equal(f.state.error,'credential');
  assert.equal(f.store.status().rows,1);
  assert.doesNotMatch(JSON.stringify(await f.engine.status()),/not-an-archive|PRIVATE KEY|PC_INBOX_PAT/);
});
