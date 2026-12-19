import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fork,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {makeLineHandler,auditEventFor} from '../local-core.mjs';
import {makeHttpFront} from '../local-http.mjs';
import {withAudit} from '../audit.mjs';
import {openAuditGate} from '../pc-audit-gate.mjs';
import {bindFileRoot} from '../journal-file.mjs';
import {journalAvailable,openJournalConnection} from '../journal-store.mjs';

const supported=journalAvailable().ok;
const check=(name,fn)=>test('audit durable ack: '+name,{skip:!supported&&'requires unflagged node:sqlite',timeout:60000},fn);
const write={jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'commit_files',arguments:{}}};
const opts=(root,env={})=>({dir:path.join(root,'db'),destination:bindFileRoot(root),autoStart:false,env});
// The forked crash fixture and both recovery opens use the same sealing policy.
const crashOpts=root=>opts(root,{MCP_UPLOAD_BATCH_MIN_AGE_S:'0'});
function temp(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ack-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));return root;
}
function transport(mode,audit,send,chain) {
  const serve=(req,res,capture)=>withAudit(chain,{enabled:true,add:events=>capture?.(events[0])},()=>true)(req,res);
  const config={serve,audit,runnerKey:'fixture'};
  if(mode==='stdio')return makeLineHandler({...config,write:o=>send(JSON.stringify(o)+'\n')});
  const front=makeHttpFront({...config,cfg:{keys:['fixture'],origins:[],maxBody:1048576}});
  return line=>front({url:'/mcp',method:'POST',headers:{authorization:'Bearer fixture'},async *[Symbol.asyncIterator](){yield Buffer.from(line);}},
    {writeHead:s=>assert.equal(s,200),end:send});
}
// Stable handler fixtures isolate transport bytes from tool version/clock/network changes.
const fixtures=[['initialize',{},'{"protocolVersion":"2025-06-18"}'],['tools/list',{},'{"tools":[]}'],
  ['tools/call',{name:'server_info'},'{"content":[]}'],['tools/call',write.params,'{"isError":true,"content":[]}']];
if(process.argv[2]==='cut') {
  const [, , ,root,cut]=process.argv;
  const gate=openAuditGate({...crashOpts(root),point:k=>{
    if(k===cut)return new Promise(()=>{setInterval(()=>{},1000);process.send(k);});
  }});
  await gate.run(write,auditEventFor(write,new Date('2026-12-18T12:00:00Z')),add=>{
    fs.appendFileSync(path.join(root,'counter'),'x');add({outcome:'ok'});
  });
  throw Error('reply escaped');
} else {
  for(const mode of ['stdio','http']) {
    test(`audit switch off: ${mode} main transport bytes`,async()=>{
      const got=[],expected=[];
      const handle=transport(mode,true,s=>got.push(s),async(req,res)=>{
        for await(const b of req) {
          const {id}=JSON.parse(b);res.end(`{"jsonrpc":"2.0","id":${id},"result":${fixtures[id-1][2]}}`);
        }
      });
      for(const [i,[method,params,result]] of fixtures.entries()) {
        await handle(JSON.stringify({jsonrpc:'2.0',id:i+1,method,params}));
        expected.push(`{"jsonrpc":"2.0","id":${i+1},"result":${result}}`+(mode==='stdio'?'\n':''));
      }
      assert.deepEqual(got,expected);
    });
    check(`${mode} holds all bytes until terminal commit`,async t=>{
      const cfg=opts(temp(t)),sent=[];
      let release,entered;
      const held=new Promise(r=>release=r),atEffect=new Promise(r=>entered=r);
      const gate=openAuditGate({...cfg,point:k=>{if(k==='effect'){entered();return held;}}});
      const db=openJournalConnection({dir:cfg.dir});
      try {
        const handle=transport(mode,gate,s=>{
          assert.equal(db.stmt('SELECT count(*) n FROM records').get().n,1);sent.push(s);
        },(req,res)=>res.end('{"jsonrpc":"2.0","id":4,"result":{}}'));
        const pending=handle(JSON.stringify(write));await atEffect;
        assert.equal(db.stmt('SELECT count(*) n FROM records').get().n,0);assert.deepEqual(sent,[]);
        release();await pending;assert.deepEqual(JSON.parse(sent[0]).result,{});
        db.stmt(`CREATE TRIGGER refuse BEFORE INSERT ON records BEGIN SELECT RAISE(ABORT,'journal_full'); END`).run();
        await handle(JSON.stringify(write));assert.equal(JSON.parse(sent[1]).error.message,'OUTCOME_UNKNOWN');
      } finally {release();db.close();await gate.stop();}
    });
  }
  for(const cut of ['intent','effect','outcome'])check(`SIGKILL after ${cut}, two restarts, one publication`,async t=>{
    const root=temp(t),counter=path.join(root,'counter');fs.writeFileSync(counter,'');
    const child=fork(fileURLToPath(import.meta.url),['cut',root,cut],{execArgv:[],stdio:['ignore','ignore','inherit','ipc']});
    const exit=once(child,'exit');
    try {
      const reached=await Promise.race([once(child,'message'),exit]);assert.equal(reached[0],cut);
      assert.ok(child.kill('SIGKILL'));await exit;
    } finally {if(child.exitCode===null && !child.signalCode)child.kill('SIGKILL');}
    for(let i=0;i<2;i++) {
      const gate=openAuditGate(crashOpts(root));
      try {await gate.flush();assert.equal(gate.stats().backlog,0);} finally {await gate.stop();}
    }
    const lines=fs.readFileSync(path.join(root,'github-mcp-audit/2026-12/2026-12-18.jsonl'),'utf8').trim().split('\n');
    assert.equal(lines.length,1);const row=JSON.parse(lines[0]);
    assert.equal(row.tool,write.params.name);assert.equal(row.outcome,cut==='outcome'?'ok':'error');
    if(cut!=='outcome')assert.equal(row.code,'outcome_unknown');
    assert.equal(fs.readFileSync(counter,'utf8'),cut==='intent'?'':'x');
  });
  test('durable local startup: SQLite required, no RAM fallback', {timeout:60000},t=>{
    const root=temp(t);
    const r=spawnSync(process.execPath,[fileURLToPath(new URL('../local.mjs',import.meta.url))],{
      input:JSON.stringify({...write,params:{name:'server_info',arguments:{}}})+'\n',encoding:'utf8',timeout:45000,
      env:{...process.env,MCP_HTTP_PORT:'',MCP_AUDIT_DURABLE:'1',MCP_JOURNAL_DIR:path.join(root,'db'),AUDIT_SINK:'file',
        AUDIT_FILE_DIR:root,MCP_GH_PAT:'fixture-only',ALLOWED_OWNERS:'probe',REMOTE_MCP_URL:'off'}});
    if(!supported){assert.equal(r.status,1);assert.match(r.stderr.trim(),/^MCP_AUDIT_DURABLE=1 requires built-in node:sqlite .*$/);assert.equal(r.stdout,'');}
    else {assert.equal(r.status,0,r.stderr);assert.ok(JSON.parse(r.stdout).result);assert.ok(fs.existsSync(path.join(root,'db','spool.sqlite3')));}
  });
}
