import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {once} from 'node:events';
import {spawn,spawnSync} from 'node:child_process';
import {journalAvailable,openJournalConnection} from '../journal-store.mjs';
import {openAuditGate} from '../pc-audit-gate.mjs';
import {bindFileRoot} from '../journal-file.mjs';

const check=(name,fn)=>test(name,{timeout:90000,skip:!journalAvailable().ok&&'requires unflagged node:sqlite'},fn);
const local=fileURLToPath(new URL('../local.mjs',import.meta.url));
function fixture(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'hard-http-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
  const dir=path.join(root,'journal'),file=path.join(root,'audit');
  fs.mkdirSync(file);
  // Only replace the child's external GitHub transport. The local HTTP
  // listener, auth, tools, audit, diagnostic writer and SQLite are real.
  const hook=path.join(root,'fixture.mjs');
  fs.writeFileSync(hook,`
    globalThis.fetch=async (url,init)=>{
      const u=new URL(url);
      if(u.origin!=='https://api.github.com') throw Error('fixture only');
      if(u.pathname==='/repos/probe/tail' || u.pathname==='/repos/probe/audit') {
        const tail=u.pathname.endsWith('/tail');
        if(new Headers(init?.headers).get('authorization')!=='Bearer '+(tail?'fake-tail-identity':'fake-audit-identity'))
          return Response.json({message:'unexpected identity'},{status:401});
        return Response.json({id:tail?43:42,private:tail,full_name:u.pathname.slice(7),default_branch:'main'});
      }
      return Response.json({message:'offline'},{status:503});
    };
  `);
  const env={...process.env,MCP_HTTP_PORT:'',MCP_HTTP_HOST:'127.0.0.1',MCP_KEY:'hard-http-fixture-key',
    MCP_GH_PAT:'fake-tool-identity',ALLOWED_OWNERS:'probe',REMOTE_MCP_URL:'off',
    MCP_JOURNAL_DIR:dir,MCP_JOURNAL_DRAIN_TEST:'0',MCP_JOURNAL_GROUP_MS:'0',
    MCP_UPLOAD_BATCH_MIN_AGE_S:'86400',MCP_UPLOAD_BATCH_EVENTS:'128',MCP_AUDIT_DURABLE:'1',
    AUDIT_SINK:'file',AUDIT_FILE_DIR:file,AUDIT_LOG_REPO:'probe/audit',AUDIT_LOG_TOKEN:'fake-audit-identity',
    MCP_AUDIT_UPLOAD_AUTH:'token',MCP_TAIL_DURABLE:'0',LOCAL_LOG_TAIL:'off',LOG_KEEP_REPO:'probe/tail',
    MCP_TAIL_UPLOAD_AUTH:'token',LOG_KEEP_TOKEN:'fake-tail-identity',MCP_DATA_DIR:path.join(root,'data')};
  const args=['--import',pathToFileURL(hook).href,local];
  const refuse=extra=>{
    const r=spawnSync(process.execPath,args,{env:{...env,...extra},encoding:'utf8',input:'',timeout:45000});
    assert.ifError(r.error);assert.equal(r.status,1,r.stderr);
    const lines=r.stderr.split(/\r?\n/).filter(s=>s.includes('MCP_AUDIT_DURABLE:'));
    assert.equal(lines.length,1,r.stderr);
    assert.doesNotMatch(r.stderr,/fake-(audit|tail|tool)-identity/);
    return lines[0];
  };
  return {dir,file,env,args,refuse};
}

check('W4 competing real local runner exits 1 with folder and owning PID/boot',async t=>{
  const {dir,file,refuse}=fixture(t);
  const gate=openAuditGate({dir,destination:bindFileRoot(file),env:{},autoStart:false});
  try {
    const owner=JSON.parse(fs.readFileSync(path.join(dir,'audit-owner.json'),'utf8'));
    assert.equal(owner.pid,process.pid);
    assert.match(owner.boot,/^[0-9a-f-]{36}$/);
    const line=refuse({});
    assert.ok(line.includes(JSON.stringify(path.resolve(dir))),line);
    assert.ok(line.includes(`pid=${process.pid}, boot=${owner.boot}`),line);
    assert.match(line,/separate MCP_JOURNAL_DIR/);
  } finally {await gate.stop();}
  assert.ok(!fs.existsSync(path.join(dir,'audit-owner.json')));
});
check('W6 switched-on AUDIT_SINK=off exits 1 with a destination remedy',t=>{
  assert.match(fixture(t).refuse({AUDIT_SINK:'off'}),/AUDIT_SINK=off.*file or repo/);
});
check('W6 missing selector exits 1 and names all upload choices',t=>{
  assert.match(fixture(t).refuse({AUDIT_SINK:'repo',MCP_AUDIT_UPLOAD_AUTH:''}),/MCP_AUDIT_UPLOAD_AUTH=token, app or main/);
});
check('W6 public audit destination exits 1 without leaking a credential',t=>{
  const line=fixture(t).refuse({AUDIT_SINK:'repo'});
  assert.match(line,/private/);assert.match(line,/AUDIT_LOG_REPO/);
});
for(const mode of ['audit','tail','both'])check(`real local HTTP durable ${mode}: committed before reply survives kill`,async t=>{
  const {dir,env,args}=fixture(t);
  const audit=mode!=='tail',tail=mode!=='audit';
  Object.assign(env,{MCP_HTTP_PORT:'0',MCP_AUDIT_DURABLE:audit?'1':'0',AUDIT_SINK:audit?'file':'off',
    MCP_TAIL_DURABLE:tail?'1':'0',LOCAL_LOG_TAIL:tail?'on':'off'});
  const child=spawn(process.execPath,args,{env,stdio:['ignore','ignore','pipe'],timeout:60000});
  const closed=once(child,'close');let log='';
  try {
    const url=await new Promise((resolve,reject)=>{
      child.stderr.on('data',chunk=>{
        log+=chunk;
        const found=log.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/);
        if(found)resolve(found[0]);
      });
      closed.then(()=>reject(Error('runner exited before ready: '+log)),reject);
    });
    const response=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+env.MCP_KEY,
      'content-type':'application/json'},signal:AbortSignal.timeout(20000),
      body:JSON.stringify({jsonrpc:'2.0',id:71,method:'tools/call',params:{name:'server_info',arguments:{}}})});
    assert.equal(response.status,200);
    const reply=await response.json();
    assert.equal(reply.id,71);assert.ok(reply.result && !reply.result.isError);
    assert.ok(child.kill('SIGKILL'));
    await closed;
    const read=(folder,sink)=>{
      assert.ok(fs.existsSync(path.join(folder,'spool.sqlite3')));
      const db=openJournalConnection({dir:folder});
      try { return db.stmt('SELECT kind,body FROM records WHERE sink=? ORDER BY stream_seq').all(sink); }
      finally {db.close();}
    };
    if(audit) {
      const rows=read(dir,'audit');
      assert.equal(rows.length,1);assert.equal(rows[0].kind,'outcome');
      assert.equal(JSON.parse(rows[0].body).tool,'server_info');
    } else assert.ok(!fs.existsSync(path.join(dir,'spool.sqlite3')));
    if(tail) {
      const rows=read(path.join(dir,'tail'),'tail');
      assert.equal(rows.filter(r=>r.kind==='diag' && r.body.includes('http_request')).length,1);
      assert.ok(rows.some(r=>r.body.includes('tail_on')));
    } else assert.ok(!fs.existsSync(path.join(dir,'tail')));
  } finally {
    if(child.exitCode===null && !child.signalCode)child.kill('SIGKILL');
    await closed;
  }
});
