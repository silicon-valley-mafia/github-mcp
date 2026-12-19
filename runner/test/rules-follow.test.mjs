import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {openRuleSources} from '../rule-sources.mjs';

const doc=row=>JSON.stringify({schema:'github-mcp-rules/2',default_tier:'full',connections:{local:row}});
const msg={method:'tools/call',params:{name:'server_info',arguments:{}}};
async function fixture(t,page,row,source='repo') {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'follow-')),file=path.join(dir,'source.json');
  const env={MCP_DATA_DIR:dir,MCP_RULE_SOURCES:'admin,'+source,MCP_RULES_ADMIN_URL:'https://fixture.invalid/export',
    MCP_RULES_ADMIN_TOKEN:'fixture-only',[source==='repo'?'MCP_RULES_REPO_FILE':'MCP_RULES_FILE']:file};
  const logs=[],audit=[];let r;
  t.after(()=>{r?.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});});
  const save=p=>fs.writeFileSync(file,doc(p));save(row);
  const open=argv=>openRuleSources({...env},{argv,log:m=>logs.push(m),fetchImpl:async()=>new Response(doc(page))});
  async function restart(){r?.close();r=await open([]);r.start({enabled:true,add:items=>audit.push(...items)});}
  await restart();
  return {logs,audit,dir,env,restart,save,stats:()=>r.stats(),decision:()=>r.decide('local',msg),sync:()=>r.sync(),
    async command(...args){await open(args);r.approve();}};
}
test('rules follow: page stays active; warning once, narrowing immediate, persists and clears on agreement',async t=>{
  const f=await fixture(t,{enabled:true},{enabled:false,label:'private fixture label'});
  assert.ok(f.decision().headers);assert.equal(f.stats().conflicts[0].follow,'page');
  await f.sync();assert.equal(f.logs.filter(s=>s.includes('CONFLICT')).length,1);
  assert.match(f.logs.join('\n'),/local \[enabled\].*--rules-follow local=page .*--rules-follow local=file/);
  assert.equal(f.audit.length,1);assert.equal(f.audit[0].tool,'rules_conflict');assert.match(f.audit[0].msg,/enabled/);
  assert.doesNotMatch(JSON.stringify([f.logs,f.audit,f.stats()]),/private fixture label/);
  await f.command('--rules-follow','local=file');assert.equal(f.decision().code,'connection_disabled');
  assert.equal(f.stats().waiting.length,0);await f.restart();assert.equal(f.decision().code,'connection_disabled');
  f.save({enabled:true});await f.sync();
  const choices=()=>JSON.parse(fs.readFileSync(path.join(f.dir,'rules-follow.json'),'utf8')).choices;
  assert.equal(choices().local.follow,'file');assert.equal(f.stats().conflicts[0].follow,'file');
  assert.equal(f.decision().code,'connection_disabled');
  const pending=f.stats().waiting[0];assert.equal(pending.source,'repo');await f.command('--approve-rules',pending.digest);
  assert.deepEqual(f.stats().conflicts,[]);assert.deepEqual(choices(),{});assert.ok(f.decision().headers);
  f.save({enabled:false});await f.sync();assert.ok(f.decision().headers);assert.equal(f.stats().conflicts[0].follow,'page');
  await f.command('--rules-follow','local=page');assert.ok(f.decision().headers);
});
test('rules follow: unapproved agreement then edit back cannot undo a narrow file choice',async t=>{
  const f=await fixture(t,{enabled:true},{enabled:false});
  await f.command('--rules-follow','local=file');
  const original=f.stats().conflicts[0].version;
  const narrow=()=>{
    assert.equal(f.decision().code,'connection_disabled');
    assert.equal(f.stats().conflicts[0].follow,'file');
    assert.equal(f.stats().conflicts[0].version,original);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir,'rules-follow.json'),'utf8')).choices.local.follow,'file');
  };
  narrow();f.save({enabled:true});await f.sync();assert.equal(f.stats().waiting[0].source,'repo');narrow();
  await f.restart();narrow();f.save({enabled:false});await f.sync();narrow();await f.restart();narrow();
});
test('rules follow: real local.mjs --rules-follow changes the running owner decision',{timeout:30000},async t=>{
  const f=await fixture(t,{enabled:true},{enabled:false});assert.ok(f.decision().headers);
  const env={...process.env,...f.env};delete env.MCP_RULES_FILE;delete env.MCP_RULES_WIDEN;
  const child=spawnSync(process.execPath,[fileURLToPath(new URL('../local.mjs',import.meta.url)),'--rules-follow','local=file'],
    {env,encoding:'utf8',timeout:15000});
  assert.equal(child.status,0,child.stderr);assert.equal(child.stdout,'');
  for(let i=0;i<100&&!f.decision().code;i++)await new Promise(r=>setTimeout(r,50));
  assert.equal(f.decision().code,'connection_disabled');assert.equal(f.stats().conflicts[0].follow,'file');
});
test('rules follow: wider file requires exact approval, stale digest cannot approve changed rights',async t=>{
  const f=await fixture(t,{enabled:false},{enabled:true});
  assert.equal(f.decision().code,'connection_disabled');await f.command('--rules-follow','local=file');
  const old=f.stats().conflicts[0].waiting;assert.match(old,/^[0-9a-f]{64}$/);assert.equal(f.decision().code,'connection_disabled');
  f.save({enabled:true,deny_tools:['list_files']});await f.sync();const fresh=f.stats().conflicts[0].waiting;
  assert.notEqual(fresh,old);await assert.rejects(f.command('--approve-rules',old),/no matching/);
  assert.equal(f.decision().code,'connection_disabled');await f.command('--approve-rules',fresh);
  assert.ok(f.decision().headers);await f.restart();assert.ok(f.decision().headers);
  await f.command('--rules-follow','local=page');assert.equal(f.decision().code,'connection_disabled');
});
test('rules follow: page selection never lifts the machine file',async t=>{
  const f=await fixture(t,{enabled:true},{enabled:false},'file');
  assert.equal(f.stats().conflicts[0].follow,'page');assert.equal(f.decision().code,'connection_disabled');
  await f.command('--rules-follow','local=page');assert.equal(f.decision().code,'connection_disabled');
  await assert.rejects(f.command('--rules-follow','local=other'),/expected/);
});
