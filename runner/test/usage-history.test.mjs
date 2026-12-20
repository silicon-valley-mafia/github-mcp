import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {makeFileAppend} from '../audit-sink.mjs';
import {combineFragments,usageSnapshot} from '../usage-history.mjs';
import {makeUsageReader,rollupOf,rollupUpdater,summarise} from '../usage-rollup.mjs';
import {usageView} from '../../worker/src/usage-view.js';
const day='2026-12-10',now=()=>Date.parse(day+'T14:00:00Z');
const event=id=>({id,at:day+'T12:03:00Z',tool:'get_me',decision:'allow',conn:'abc',gh:1});
const fragment=events=>({rollup:rollupOf(day,events),text:events.map(e=>JSON.stringify(e)).join('\n')});
const env={AUDIT_LOG_REPO:'o/new',AUDIT_LOG_REPOS_OLD:'o/old@logs/archive,o/legacy'};
function fixture(fault={}) {
  const paths=[];
  const first=Array.from({length:40},(_,i)=>event(i));
  const data={new:fragment([event(40),event(41),event(42)]),old:fragment(first),legacy:fragment(first.slice(0,20))};
  async function gh(method,path){
    paths.push(decodeURIComponent(path));const repo=path.split('/')[3];
    if(path.includes('/git/trees/'))return {data:{truncated:!!fault.truncated,tree:[{path:'2026-12/'+day+(fault.marker?'.rebuild.json':'.json')}]}};
    if(fault.read)throw Error('offline');
    if(path.includes('.jsonl?')){if(fault.raw)throw Error('no raw');return Buffer.from(data[repo].text);}
    return Buffer.from(JSON.stringify(data[repo].rollup));
  }
  return {paths,reader:makeUsageReader({now,snapshot:()=>usageSnapshot(gh,env,null,{dir:'usage'},{dir:'audit',branch:'custom'})})};
}
test('40 + 3 across rotation; 20 copied events are not counted twice; own branches for tree, rollup and raw',async()=>{
  const {reader,paths}=fixture();const p=await reader.period({days:'all'});
  assert.ok(!p.range.incomplete);assert.equal(summarise(p.rollups).totals.calls,43);
  for(const [repo,ref] of [['old','logs/archive'],['legacy','custom'],['new','custom']]){
    assert.ok(paths.includes(`/repos/o/${repo}/git/trees/${ref}:usage?recursive=1`));
    for(const [dir,ext] of [['usage','json'],['audit','jsonl']])assert.ok(paths.includes(`/repos/o/${repo}/contents/${dir}/2026-12/${day}.${ext}?ref=${ref}`));
  }
});
test('legacy copies preserve repeated calls within a shard; conflicting ids are not guessed',()=>{
  const e=event(undefined);
  assert.equal(combineFragments(day,[fragment([e,e]),fragment([e])]).events,2);
  assert.throws(()=>combineFragments(day,[fragment([event(1)]),fragment([{...event(1),tool:'other'}])]));
});
for(const key of ['truncated','read','raw','marker'])test('incomplete '+key+' never renders zero and retries immediately',async()=>{
  const fault={[key]:true},{reader}=fixture(fault);
  const p=await reader.period({days:'all'});assert.equal(p.range.incomplete,true);assert.equal(reader.stats().cached,0);
  const view=summarise(p.rollups);assert.deepEqual(view.missing,[]);
  const html=usageView({...view,range:p.range});assert.match(html,/Incomplete usage range/);assert.doesNotMatch(html,/No tool calls|none failed|no file/i);
  fault[key]=false;const again=await reader.period({days:'all'});assert.ok(!again.range.incomplete);assert.equal(again.rollups[0].rollup.events,43);
});
test('failed discovery cannot turn Everything into a complete single day',async()=>{
  let calls=0;const r=makeUsageReader({now,listDays:async()=>{if(!calls++)throw Error('offline');return [day];},readDay:async()=>JSON.stringify(fragment([event(1)]).rollup)});
  assert.ok((await r.period({days:'all'})).range.listing_failed);assert.ok(!(await r.period({days:'all'})).range.incomplete);assert.equal(calls,2);
});
test('file sink preserves corrupt bytes and appends raw audit with a durable rebuild flag',async()=>{
  const root=await mkdtemp(join(tmpdir(),'usage-repair-'));
  try {
    await mkdir(join(root,'usage'));const file='usage/'+day+'.json';await writeFile(join(root,file),'bad');
    await makeFileAppend(root)({path:'audit/'+day+'.jsonl',text:'line\n',also:[{path:file,update:rollupUpdater(day,[event(1)])}]});
    assert.equal(await readFile(join(root,file),'utf8'),'bad');assert.equal(await readFile(join(root,'audit',day+'.jsonl'),'utf8'),'line\n');
    assert.equal(JSON.parse(await readFile(join(root,'usage',day+'.rebuild.json'),'utf8')).status,'invalid');
  } finally {await rm(root,{recursive:true,force:true});}
});

test('history beyond five: inspect indexes only, retain recent totals and scope older gaps',async()=>{
  const old='2026-12-08',extra={AUDIT_LOG_REPO:'o/new',AUDIT_LOG_REPOS_OLD:'o/a,o/b,o/c,o/d,o/e,o/f@old-log'};
  const calls=[];
  async function gh(method,path){
    calls.push(decodeURIComponent(path));
    if(path.includes('/git/trees/')){
      const date=path.startsWith('/repos/o/new/')?day:path.startsWith('/repos/o/f/')?old:null;
      return {data:{tree:date?[{path:`2026-12/${date}.json`}]:[]}};
    }
    if(path.startsWith('/repos/o/new/'))return Buffer.from(JSON.stringify(fragment([event(1)]).rollup));
    throw Object.assign(Error('no file'),{status:404});
  }
  const reader=makeUsageReader({now,snapshot:()=>usageSnapshot(gh,extra,null,{dir:'usage'},{dir:'audit',branch:'main'})});
  const today=await reader.period({days:1});assert.ok(!today.range.incomplete);
  assert.equal(summarise(today.rollups).totals.calls,1);
  const all=await reader.period({days:'all'});assert.equal(all.range.from,old);
  assert.deepEqual(all.range.issues,[{day:old,reason:'history_limit'}]);
  assert.ok(calls.includes('/repos/o/f/git/trees/old-log:usage?recursive=1'));
  assert.ok(!calls.some(path=>path.startsWith('/repos/o/f/contents/')));
});
