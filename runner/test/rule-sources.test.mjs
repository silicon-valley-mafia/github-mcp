import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {spawn,spawnSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {createInterface} from 'node:readline';
import {openRuleSources,sourceNames} from '../rule-sources.mjs';
import {machineRules} from '../machine-rules.mjs';
import {fakeExchange} from '../local-core.mjs';
import * as shared from '../../worker/src/rules-doc.js';
import * as runner from '../rules-file.mjs';
import {PATTERNS} from '../redact.mjs';
import {PATTERNS as patterns} from '../../worker/src/secret-patterns.js';
const text=(all={})=>JSON.stringify({schema:shared.SCHEMA2,default_tier:'full',connections:{},all});
const msg=(name='server_info')=>({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{}}});
const config=(dir,list)=>({MCP_DATA_DIR:dir,MCP_RULE_SOURCES:list,
  ...(list.includes('file')?{MCP_RULES_FILE:path.join(dir,'machine.json')}:{}),
  MCP_RULES_REPO_FILE:path.join(dir,'repo.json'),MCP_RULES_ADMIN_URL:'https://fixture.invalid/export',MCP_RULES_ADMIN_TOKEN:'fixture-only'});
function temp(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hybrid-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));return dir;}
const stop=()=>{};
test('rules: runner uses the Worker parser and patterns; invalid source sets refuse',async t=>{
  assert.equal(shared.parseRules,runner.parseRules);assert.equal(shared.diffRules,runner.diffRules);assert.equal(PATTERNS,patterns);
  for(const s of ['file,file','','admin,','bad'])assert.throws(()=>sourceNames({MCP_RULE_SOURCES:s}));
  await assert.rejects(openRuleSources({MCP_RULE_SOURCES:'admin',MCP_DATA_DIR:temp(t)}),/admin needs/);
  await assert.rejects(openRuleSources(config(temp(t),'repo')),/no good cache/);
});
for(const list of ['file','repo','admin','file,repo','file,admin','repo,admin','file,repo,admin'])test('rules: '+list+' intersection, loss and approval',async t=>{
  const dir=temp(t),env=config(dir,list),sources=list.split(','),log=[];
  const caps={file:'commit_files',repo:'list_files',admin:'get_file_contents'};
  let admin=text({deny_tools:[caps.admin]}),online=true;
  const opts={log:s=>log.push(s),fetchImpl:async(url,init)=>{
    assert.equal(url,env.MCP_RULES_ADMIN_URL);assert.equal(init.method,'GET');assert.equal(init.redirect,'error');
    if(!online)throw Error('offline');return new Response(admin);
  }};
  if(env.MCP_RULES_FILE)fs.writeFileSync(env.MCP_RULES_FILE,text({deny_tools:[caps.file]}));
  fs.writeFileSync(env.MCP_RULES_REPO_FILE,text({deny_tools:[caps.repo]}));
  const open=()=>openRuleSources({...env},opts);let r=await open();t.after(()=>r.close());
  const denied=name=>!!r.decide('local',msg(name)).code;
  for(const n of sources)assert.ok(denied(caps[n]));assert.ok(!denied('server_info'));
  const remote=sources.filter(n=>n!=='file');
  if(!remote.length){assert.ok(r.decide('pc:sample',msg(caps.file)).code);return;}
  const put=doc=>{admin=doc;fs.writeFileSync(env.MCP_RULES_REPO_FILE,doc);};
  put(text({deny_tools:['server_info',...Object.values(caps)]}));await r.sync();assert.ok(denied('server_info'));
  assert.equal(r.stats().waiting.length,0);
  // One update removes a refusal and adds a different one: both must hold.
  put(text({deny_tools:['read_blob']}));await r.sync();assert.ok(denied('server_info'));assert.ok(denied('read_blob'));
  assert.equal(r.stats().waiting.length,remote.length);
  online=false;fs.unlinkSync(env.MCP_RULES_REPO_FILE);await r.sync();assert.ok(denied('server_info'));
  r.close();r=await open();assert.ok(denied('server_info'));assert.ok(denied('read_blob'));
  await assert.rejects(openRuleSources({...env},{argv:['--approve-rules','0'.repeat(64)]}),/no matching/);
  for(const {digest} of r.stats().waiting){await openRuleSources({...env},{argv:['--approve-rules',digest]});r.approve();}
  assert.ok(!denied('server_info'));assert.ok(denied('read_blob'));assert.equal(r.stats().waiting.length,0);
  assert.ok(log.some(s=>s.includes('keeping last good')));
});
test('rules: private repository ID read, malformed pull retains cache, opt-in apply',async t=>{
  const env={MCP_DATA_DIR:temp(t),MCP_RULE_SOURCES:'repo',MCP_RULES_REPO:'o/r',MCP_RULES_REPO_TOKEN:'fixture',MCP_RULES_WIDEN:'apply'};
  let doc=text({enabled:false}),isPrivate=true;
  const fetchImpl=async(url,init)=>{
    assert.equal(init.method,'GET');assert.equal(init.headers.authorization,'Bearer fixture');
    if(url.endsWith('/repos/o/r'))return Response.json({id:42,private:isPrivate});
    assert.equal(url,'https://api.github.com/repositories/42/contents/rules/rules.json');return new Response(doc);
  };
  const r=await openRuleSources(env,{fetchImpl,log:stop});t.after(()=>r.close());
  doc='{';await r.sync();assert.ok(r.decide('local',msg()).code);
  isPrivate=false;doc=text();await r.sync();assert.ok(r.decide('local',msg()).code);
  isPrivate=true;await r.sync();assert.ok(r.decide('local',msg()).headers);
});
test('rules: fixed machine file uses authenticated connection and cannot restore workflow permission',async t=>{
  const env=config(temp(t),'file'),id='0123456789abcdef';
  fs.writeFileSync(env.MCP_RULES_FILE,JSON.stringify({schema:shared.SCHEMA2,default_tier:'full',connections:{[id]:{enabled:false}}}));
  let hits=0;const handle=machineRules((req,res)=>{hits++;assert.equal(req.headers['x-mcp-workflows'],undefined);res.end('ok');},env);
  for(const conn of [id,'other']){const x=fakeExchange(JSON.stringify(msg()),{'x-mcp-conn':conn});await handle(x.req,x.res);
    if(conn===id)assert.match((await x.result()).body,/connection_disabled/);}
  assert.equal(hits,1);
});
test('rules: real stdio child sync, tighten, hold, approve and lose checkout',{timeout:60000},async t=>{
  const dir=temp(t),entry=fileURLToPath(new URL('../local.mjs',import.meta.url));
  const env={...process.env,...config(dir,'repo'),MCP_GH_PAT:'fixture-only',ALLOWED_OWNERS:'probe',MCP_HTTP_PORT:'',MCP_PC_CONNECT:'0',REMOTE_MCP_URL:'off',AUDIT_SINK:'off',LOCAL_LOG_TAIL:'off',MCP_AUDIT_DURABLE:'0',MCP_TAIL_DURABLE:'0'};
  delete env.MCP_RULES_FILE;delete env.MCP_RULES_WIDEN;
  const save=v=>fs.writeFileSync(env.MCP_RULES_REPO_FILE,text(v));save({});
  const p=spawn(process.execPath,[entry],{env,stdio:'pipe',timeout:50000}),exit=once(p,'close');
  t.after(async()=>{if(p.exitCode===null&&!p.signalCode)p.kill('SIGKILL');await exit;});
  let log='';p.stderr.on('data',s=>log+=s);
  const lines=createInterface({input:p.stdout})[Symbol.asyncIterator]();
  async function send(){p.stdin.write(JSON.stringify(msg())+'\n');return (await lines.next()).value;}
  async function command(args,re){log='';const r=spawnSync(process.execPath,[entry,...args],{env,encoding:'utf8',timeout:10000});assert.equal(r.status,0,r.stderr);
    for(let i=0;i<200;i++){if(re.test(log))return;await wait(50);}assert.fail(log);}
  assert.doesNotMatch(await send(),/PERMISSION_DENIED/);
  save({enabled:false});await command(['--sync'],/repo: applied/);assert.match(await send(),/connection_disabled/);
  save({enabled:true});await command(['--sync'],/WIDENING waiting/);assert.match(await send(),/connection_disabled/);
  const digest=log.match(/waiting ([0-9a-f]{64})/)[1];await command(['--approve-rules',digest],/repo: applied/);
  assert.doesNotMatch(await send(),/PERMISSION_DENIED/);
  fs.unlinkSync(env.MCP_RULES_REPO_FILE);await command(['--sync'],/keeping last good/);assert.doesNotMatch(await send(),/PERMISSION_DENIED/);
});
