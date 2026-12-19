import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {consoleWriter,tailHttp,tailLine} from '../pc-console.mjs';
import {journalAvailable} from '../journal-store.mjs';

test('pc console: no stderr inside append or on refusal; sanitize before persistence',()=>{
  const seen=[],sent=[];
  const w=consoleWriter({secrets:()=>['9876543210'],emit:s=>sent.push(s),append:s=>{
    seen.push([s,sent.length]); if(seen.length>1)throw Error('journal_full'); return 7;
  }});
  assert.equal(w.diag('unrecorded',{count:9876543210}),7);
  assert.equal(w.diag('ready'),false);assert.equal(w.diag('free_text'),false);
  assert.deepEqual(seen.map(x=>x[1]),[0,1]);assert.deepEqual(sent,[seen[0][0]+'\n']);
  assert.ok(!seen[0][0].includes('9876543210'));assert.equal(w.stats().rejected,2);
});
test('pc console: oversized encoded line rejected and counted',()=>{
  let calls=0;
  const w=consoleWriter({limit:48,append:()=>++calls,emit:()=>calls++});
  assert.equal(w.diag('message',{method:'tools/call',outcome:'ok',ms:123}),false);
  assert.equal(w.stats().oversize,1);assert.equal(w.stats().rejected,1);assert.equal(calls,0);
});
for(const mode of ['stdio','http'])test(`pc console: ${mode} stages bytes until diagnostic; failure withholds result`,async()=>{
  for(const ok of [true,false]) {
    const order=[],reply={id:7,result:'private-result'},out=[];
    const diag=()=>{order.push('tail');return ok;};
    const send=x=>{order.push('send');out.push(x);};
    if(mode==='stdio')await tailLine({diag,write:send,handle:write=>async()=>{write(reply);order.push('audit');}});
    else await tailHttp({diag,res:{writeHead:send,end:send},front:async(_,res)=>{
      res.writeHead(200);res.end(JSON.stringify(reply));order.push('audit');
    }});
    assert.deepEqual(order.slice(0,3),['audit','tail','send']);
    assert.equal(JSON.stringify(out).includes('private-result'),ok);
    assert.equal(JSON.stringify(out).includes('OUTCOME_UNKNOWN'),!ok);
  }
});
test('pc console: real local stdio unset vs 0; no journal; unsupported engine fails closed',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pc-off-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  const env={...process.env,MCP_HTTP_PORT:'',MCP_GH_PAT:'fixture-only',ALLOWED_OWNERS:'probe',REMOTE_MCP_URL:'off',
    LOCAL_LOG_TAIL:'off',AUDIT_SINK:'off',MCP_AUDIT_DURABLE:'0',MCP_JOURNAL_DIR:path.join(dir,'journal')};
  delete env.MCP_TAIL_DURABLE;
  const run=extra=>spawnSync(process.execPath,[fileURLToPath(new URL('../local.mjs',import.meta.url))],{
    env:{...env,...extra},encoding:'utf8',timeout:45000,input:'{\n'});
  const a=run({}),b=run({MCP_TAIL_DURABLE:'0'});
  assert.equal(a.status,0,a.stderr);assert.equal(b.status,0,b.stderr);
  assert.equal(JSON.parse(a.stdout).error.code,-32700);assert.equal(a.stdout,b.stdout);
  assert.equal(fs.existsSync(env.MCP_JOURNAL_DIR),false);
  if(!journalAvailable().ok){const r=run({MCP_TAIL_DURABLE:'1'});assert.equal(r.status,1);
    assert.match(r.stderr.trim(),/^MCP_TAIL_DURABLE=1 requires built-in node:sqlite .*$/);assert.equal(r.stdout,'');}
});

test('pc console: real local HTTP unset vs 0, byte-identical body and no journal',{timeout:60000},async t=>{
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pc-http-off-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  const env={...process.env,MCP_HTTP_PORT:'0',MCP_HTTP_HOST:'127.0.0.1',MCP_KEY:'local-http-fixture-only',
    MCP_GH_PAT:'fixture-only',ALLOWED_OWNERS:'probe',REMOTE_MCP_URL:'off',LOCAL_LOG_TAIL:'off',
    AUDIT_SINK:'off',MCP_AUDIT_DURABLE:'0',MCP_JOURNAL_DIR:path.join(dir,'journal')};
  delete env.MCP_TAIL_DURABLE;
  async function run(extra) {
    const child=spawn(process.execPath,[fileURLToPath(new URL('../local.mjs',import.meta.url))],
      {env:{...env,...extra},stdio:['ignore','ignore','pipe'],timeout:25000});
    const exit=once(child,'exit');let log='';
    try {
      for await(const chunk of child.stderr) {
        log+=chunk;const url=log.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/);
        if(!url)continue;
        const r=await fetch(url[0],{method:'POST',headers:{authorization:'Bearer '+env.MCP_KEY},body:'{',signal:AbortSignal.timeout(8000)});
        assert.equal(r.status,200);return await r.text();
      }
      assert.fail('runner did not listen');
    } finally {if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL');await exit;}
  }
  const a=await run({});assert.equal(JSON.parse(a).error.code,-32700);
  assert.equal(await run({MCP_TAIL_DURABLE:'0'}),a);assert.equal(fs.existsSync(env.MCP_JOURNAL_DIR),false);
});
