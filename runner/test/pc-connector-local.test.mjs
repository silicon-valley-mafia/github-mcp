import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {journalAvailable,openJournalConnection} from '../journal-store.mjs';
import {PC,sameOwner} from '../pc-transport.mjs';
const entry=fileURLToPath(new URL('../local.mjs',import.meta.url));
const key='local-pc-fixture-only-'.repeat(2);
function launch(t,extra={},args=[]) {
  const env={...process.env,MCP_HTTP_PORT:'',MCP_GH_PAT:'fixture-only',ALLOWED_OWNERS:'probe',REMOTE_MCP_URL:'off',
    LOCAL_LOG_TAIL:'off',AUDIT_SINK:'off',MCP_AUDIT_DURABLE:'0',MCP_TAIL_DURABLE:'0',...extra};
  if(!extra.MCP_PC_CONNECT)delete env.MCP_PC_CONNECT;
  const child=spawn(process.execPath,[...args,entry],{env,stdio:['pipe','pipe','pipe'],timeout:45000});
  const exit=once(child,'exit');let stderr='',stdout='';
  child.stderr.on('data',s=>stderr+=s);child.stdout.on('data',s=>stdout+=s);
  async function kill(){if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL');await exit;}
  t.after(kill);return {child,exit,kill,err:()=>stderr,out:()=>stdout};
}
for(const mode of ['stdio','http'])test(`pc-connect: off ${mode} unchanged protocol bytes`,{timeout:60000},async t=>{
  async function run(value){
    const p=launch(t,{MCP_PC_CONNECT:value,MCP_PC_URL:'invalid',MCP_HTTP_PORT:mode==='http'?'0':'',MCP_HTTP_HOST:'127.0.0.1',MCP_KEY:key});
    if(mode==='stdio') {p.child.stdin.end('{\n');assert.equal((await p.exit)[0],0,p.err());return p.out();}
    for(let i=0;i<1000;i++) {
      const url=p.err().match(/http:\/\/127\.0\.0\.1:\d+\/mcp/);
      if(url){const res=await fetch(url[0],{method:'POST',headers:{authorization:'Bearer '+key},body:'{'});
        assert.equal(res.status,200);const body=await res.text();await p.kill();return body;}
      await new Promise(r=>setTimeout(r,20));
    }
    assert.fail(p.err());
  }
  const a=await run(undefined);assert.equal(JSON.parse(a).error.code,-32700);assert.equal(await run('0'),a);
});

for(const durable of [false,true])test(`pc-connect: real child register/call/reply, SIGKILL expiry, no Actions, durable=${durable}`,
  {timeout:60000,skip:durable&&!journalAvailable().ok&&'requires unflagged node:sqlite'},async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pc-connect-'))),dir=path.join(root,'db');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
  let owner,expires,clock=0,dispatched=false,resolve,actions=0;
  const reply=new Promise(r=>resolve=r),live=()=>clock<expires?owner:null;
  const server=http.createServer(async(req,res)=>{
    if(req.url!=='/pc/connect') {actions++;res.writeHead(404);res.end();return;}
    if(req.method!=='POST'||req.headers.authorization!=='Bearer '+key){res.writeHead(403);res.end();return;}
    let body='';for await(const part of req)body+=part;
    const m=JSON.parse(body),{v,boot_id,generation,connection_id}=m,id={v,boot_id,generation,connection_id};
    const send=(type,fields={})=>res.end(JSON.stringify({...id,type,...fields}));
    if(m.type==='register'){owner=id;expires=clock+PC.leaseMs;return send('registered');}
    if(!sameOwner(live(),m)){res.writeHead(409);res.end();return;}
    if(m.type==='poll') {
      if(dispatched)return;dispatched=true;
      return send('call',{call_id:'abc',request:{jsonrpc:'2.0',id:9,method:'tools/call',params:{name:'server_info',arguments:{}}}});
    }
    if(m.type==='reply')resolve(m);
    if(m.type==='heartbeat')expires=clock+PC.leaseMs;
    if(m.type==='unregister')owner=null;
    send('ack');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  // Allow the private destination lookup, route any Actions traffic to the
  // counting fixture, and prevent any real external request from this child.
  const preload=`const real=globalThis.fetch;globalThis.fetch=async (url,init)=>{
    const u=new URL(url);if(u.origin===${JSON.stringify(origin)})return real(url,init);
    if(u.pathname.includes('/actions/'))return real(${JSON.stringify(origin)}+'/actions/');
    if(u.pathname==='/repos/owner/private')return Response.json({private:true,id:42,full_name:'owner/private',default_branch:'main'});
    throw Error('offline');};`;
  const p=launch(t,{MCP_PC_CONNECT:'1',MCP_PC_URL:origin,MCP_PC_TOKEN:key,MCP_PC_CONNECTION_ID:'test-pc',
    MCP_JOURNAL_DIR:dir,MCP_UPLOAD_BATCH_MIN_AGE_S:'0',...(durable?{MCP_AUDIT_DURABLE:'1',AUDIT_SINK:'file',
      AUDIT_FILE_DIR:path.join(root,'audit'),LOCAL_LOG_TAIL:'on',LOG_KEEP_REPO:'owner/private',MCP_TAIL_DURABLE:'1',
      MCP_TAIL_UPLOAD_AUTH:'token',LOG_KEEP_TOKEN:'fixture-only-token-7731'}:{})},['--import','data:text/javascript;base64,'+Buffer.from(preload).toString('base64')]);
  const m=await Promise.race([reply,p.exit.then(()=>null)]);assert.ok(m,p.err());
  assert.equal(m.generation,1);assert.equal(m.connection_id,'test-pc');assert.equal(m.call_id,'abc');
  assert.equal(m.response?.id,9);assert.ok(m.response.result);assert.ok(!JSON.stringify(m).includes(key));
  assert.ok(live());await p.kill();assert.ok(live());clock+=60000;assert.equal(live(),null);
  assert.equal(actions,0);assert.equal(p.out(),'');assert.ok(!p.err().includes(key));
  if(durable) {
    const read=folder=>{const db=openJournalConnection({dir:folder});try{return db.stmt('SELECT body FROM records').all().map(r=>JSON.parse(r.body));}finally{db.close();}};
    const lines=read(path.join(dir,'tail'));assert.equal(lines.filter(l=>l.includes(' message method=tools/call ')).length,1);
    const audit=read(dir);const folder=path.join(root,'audit','github-mcp-audit');
    if(fs.existsSync(folder))for(const file of fs.readdirSync(folder,{recursive:true}).filter(f=>f.endsWith('.jsonl')))
      audit.push(...fs.readFileSync(path.join(folder,file),'utf8').trim().split('\n').map(l=>JSON.parse(l)));
    assert.equal(audit.filter(e=>e.tool==='server_info').length,1);
  }
});
