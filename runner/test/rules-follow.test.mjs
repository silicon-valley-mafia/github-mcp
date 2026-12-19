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
  return {logs,audit,dir,restart,save,stats:()=>r.stats(),decision:()=>r.decide('local',msg),sync:()=>r.sync(),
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
  f.save({enabled:true});await f.sync();assert.deepEqual(f.stats().conflicts,[]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dir,'rules-follow.json'),'utf8')).choices,{});
  // Agreement clears the choice, not the underlying source's approval hold.
  const pending=f.stats().waiting[0];assert.equal(pending.source,'repo');await f.command('--approve-rules',pending.digest);
  f.save({enabled:false});await f.sync();assert.ok(f.decision().headers);assert.equal(f.stats().conflicts[0].follow,'page');
  await f.command('--rules-follow','local=page');assert.ok(f.decision().headers);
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
