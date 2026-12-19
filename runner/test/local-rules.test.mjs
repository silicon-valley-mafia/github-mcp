import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {setTimeout as wait} from 'node:timers/promises';
import {keyIdOf} from '../local-http.mjs';
import {loadLocalRules} from '../local-rules.mjs';
const key='rules-fixture-only-1',other='rules-fixture-only-2';
const msg={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'server_info',arguments:{}}};
const ping={jsonrpc:'2.0',id:9,method:'ping'};
const config=row=>JSON.stringify({schema:'github-mcp-rules/1',default_tier:'read-only',connections:{local:row,[keyIdOf(key)]:row}});
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rules-')),file=path.join(dir,'rules.json');
  const children=[];
  t.after(async()=>{for(const {child,exit} of children){if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL');await exit;}
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});});
  function launch(http=false,on=true) {
    const env={...process.env,MCP_HTTP_PORT:http?'0':'',MCP_HTTP_HOST:'127.0.0.1',MCP_KEY:key+','+other,
      MCP_GH_PAT:'fixture-only',ALLOWED_OWNERS:'probe',REMOTE_MCP_URL:'off',AUDIT_SINK:'off',MCP_DATA_DIR:dir,
      MCP_PC_CONNECT:'0',MCP_AUDIT_DURABLE:'0',MCP_TAIL_DURABLE:'0',LOCAL_LOG_TAIL:'off'};
    delete env.MCP_RULES_SEED;delete env.MCP_RULES_FILE;if(on)env.MCP_RULES_FILE=file;
    const child=spawn(process.execPath,[fileURLToPath(new URL('../local.mjs',import.meta.url))],{env,stdio:'pipe',timeout:45000});
    const exit=once(child,'close');children.push({child,exit});let log='';child.stderr.on('data',b=>log+=b);
    const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    async function until(re){for(let i=0;i<500;i++){if(re.test(log))return;if(child.exitCode!==null)break;await wait(20);}assert.fail(log);}
    async function send(m,auth=key){
      if(!http){child.stdin.write(JSON.stringify(m)+'\n');return (await lines.next()).value;}
      await until(/http:\/\/127\.0\.0\.1:\d+\/mcp/);
      const r=await fetch(log.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)[0],{method:'POST',headers:{authorization:'Bearer '+auth,'x-mcp-conn':keyIdOf(other)},body:JSON.stringify(m),signal:AbortSignal.timeout(8000)});
      assert.equal(r.status,200);return r.text();
    }
    return {exit,until,send,log:()=>log};
  }
  return {file,launch};
}
test('rules: invalid startup fails with one sanitized line; exclusive seed never overwrites',async t=>{
  const {file,launch}=fixture(t),seed=file+'.seed';fs.writeFileSync(seed,config({}));
  const env={MCP_RULES_FILE:file,MCP_RULES_SEED:seed};loadLocalRules(env).close();assert.equal(fs.readFileSync(file,'utf8'),config({}));
  fs.writeFileSync(file,config({tier:'bad-tier'}));assert.throws(()=>loadLocalRules(env),/tier/);
  const p=launch();assert.equal((await p.exit)[0],1);assert.match(p.log().trim(),/^rules file: line \d+ tier: .*refusing to start$/);
});
for(const http of [false,true]) {
  const mode=http?'HTTP':'stdio';
  test(`rules: ${mode} unset ignores default path and preserves exact bytes`,{timeout:50000},async t=>{
    const {file,launch}=fixture(t);fs.writeFileSync(file,'invalid');const p=launch(http,false);
    assert.equal(await p.send(ping),'{"jsonrpc":"2.0","id":9,"result":{}}');assert.doesNotMatch(p.log(),/rules file:/);
  });
  test(`rules: ${mode} start, narrow, invalid edit, deletion, widen and next call`,{timeout:50000},async t=>{
    const {file,launch}=fixture(t);fs.writeFileSync(file,config({}));const p=launch(http);
    await p.until(/rules file: loaded/);
    const first=JSON.parse(await p.send(msg));assert.ok(first.result.content);assert.ok(!first.result.isError,first.result.content[0]?.text);
    const tmp=file+'.tmp';fs.writeFileSync(tmp,config({deny_tools:['server_info']}));fs.renameSync(tmp,file);
    await p.until(/NARROWED=.*deny_tools/);assert.match(await p.send(msg),/PERMISSION_DENIED.*tool_denied/);
    const listed=JSON.parse(await p.send({jsonrpc:'2.0',id:2,method:'tools/list'}));
    assert.ok(!listed.result.tools.some(x=>x.name==='server_info'));
    const batch=JSON.parse(await p.send([msg,ping]));assert.equal(batch[0].result.isError,true);assert.deepEqual(batch[1].result,{});
    if(http)assert.doesNotMatch(await p.send(msg,other),/PERMISSION_DENIED/);
    fs.writeFileSync(file,'{');await p.until(/invalid JSON; keeping last good/);assert.match(await p.send(msg),/tool_denied/);
    fs.unlinkSync(file);await p.until(/file missing; keeping last good/);assert.match(await p.send(msg),/tool_denied/);
    await wait(1100);assert.equal(p.log().match(/keeping last good/g).length,2);
    fs.writeFileSync(file,config({}));await p.until(/WIDENED=[^\s]*:deny_tools NARROWED=none/);
    const reply=JSON.parse(await p.send(msg));assert.ok(reply.result.content);assert.ok(!reply.result.isError,reply.result.content[0]?.text);
  });
}

test('rules: polling survives a replaced directory; one digest-only reload audit', {timeout:15000},async t=>{
  const {file}=fixture(t),dir=file+'.d',target=path.join(dir,'rules.json');
  fs.mkdirSync(dir);fs.writeFileSync(target,config({enabled:false}));
  const logs=[],events=[],rules=loadLocalRules({MCP_RULES_FILE:target},line=>logs.push(line));
  try {
    rules.start({enabled:true,add:rows=>events.push(...rows)});
    // Replace the watched directory where supported; Windows may lock it.
    try {fs.renameSync(dir,dir+'.old');fs.mkdirSync(dir);}catch(e){if(process.platform!=='win32')throw e;}
    fs.writeFileSync(target,config({enabled:true,label:'not-in-the-log'}));
    for(let i=0;i<60&&!events.length;i++)await wait(100);
    assert.equal(events.length,1);assert.equal(events[0].code,'widened');
    assert.match(events[0].msg,/^old=[a-f0-9]{64} new=[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify({logs,events}),/not-in-the-log/);
    assert.ok(rules.decide('local',msg).headers);
  } finally {rules.close();}
});
