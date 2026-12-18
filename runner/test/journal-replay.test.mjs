// Row 10 replay: a real child process drains a real journal and is killed (SIGKILL) at a named
// point; a second child restarts on the same files. Nothing may be lost or appended twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {journalAvailable} from '../journal-store.mjs';
import {openJournalBatch} from '../journal-batch.mjs';

const supported=journalAvailable().ok;
const check=(name,fn)=>test('journal replay: '+name,{skip:!supported&&'requires unflagged node:sqlite',timeout:120000},fn);
const href=f=>JSON.stringify(new URL(f,import.meta.url).href);
const start=Date.parse('2026-12-18T10:00:00.000Z'),day='github-mcp-audit/2026-12/2026-12-18.jsonl';
const github={kind:'github',repo_id:42,full_name:'owner/private',branch:'ops/logs'};
const event=n=>({conn:'pc',tool:'t'+n,decision:'allow'});

// argv: journal dir, kill point, remote file (GitHub stand-in). Prints what each publish answered.
const program=`
  import fs from 'node:fs';
  import {openJournalBatch} from ${href('../journal-batch.mjs')};
  import {openJournalDrain} from ${href('../journal-drain.mjs')};
  import {publishBatch} from ${href('../journal-file.mjs')};
  const [dir,kill,remote]=process.argv.slice(1),results=[];
  const die=()=>{process.kill(process.pid,'SIGKILL');for(;;);};
  const journal=openJournalBatch({dir,env:{MCP_UPLOAD_BATCH_EVENTS:'2'}});
  // Stand-in for the GitHub destination: one file holding receipts and lines, replaced atomically.
  // "ref update" = the rename. The receipt makes a repeated batch already_published.
  async function github(gh,b){
    const state=fs.existsSync(remote)?JSON.parse(fs.readFileSync(remote,'utf8')):{receipts:{},lines:[]};
    if(state.receipts[b.id]){
      if(state.receipts[b.id]!==b.sha256)return {state:'halted',code:'receipt_divergent'};
      return {state:'already_published',code:'already_published',commit_sha:'a'.repeat(40)};
    }
    state.receipts[b.id]=b.sha256;state.lines.push(...b.bytes.toString().trimEnd().split('\\n'));
    fs.writeFileSync(remote+'.tmp',JSON.stringify(state));
    if(kill==='github:before-ref')die();
    fs.renameSync(remote+'.tmp',remote);
    if(kill==='github:after-ref')die();
    return {state:'published',code:'published',commit_sha:'a'.repeat(40)};
  }
  const record=fn=>async(...args)=>{const out=await fn(...args);results.push([args.at(-1).id,out.state]);return out;};
  const drain=openJournalDrain({journal,now:()=>${start},sleep:async()=>{},
    env:{MCP_AUDIT_UPLOAD_AUTH:'token',AUDIT_LOG_TOKEN:'fixture-only-token-7731'},
    point(name){if(kill===name)die();},
    publishers:{github:record(github),file:record(b=>publishBatch(b,{point(name){if(kill==='file:'+name)die();}}))}});
  while(await drain.tick());
  console.log(JSON.stringify({results,streams:drain.status().streams}));
  journal.close();
`;
function fixture(t,destination){
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'replay-'))),dir=path.join(tmp,'journal');
  const root=path.join(tmp,'out'),remote=path.join(tmp,'remote.json');fs.mkdirSync(root);
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5}));
  const j=openJournalBatch({dir,env:{},now:()=>start}),s=j.bind('audit',destination==='file'?{kind:'file',path:root}:github);
  for(const n of [1,2,3])j.append(s,'event',event(n));
  j.close();
  const run=(kill='')=>{
    const p=spawnSync(process.execPath,['--input-type=module','-e',program,dir,kill,remote],{encoding:'utf8',timeout:60000});
    assert.ifError(p.error);
    if(kill){
      assert.ok(p.signal==='SIGKILL'||(process.platform==='win32'&&p.status===1),`not killed: ${p.status} ${p.signal} ${p.stderr}`);
      assert.equal(p.stdout,'');return null;
    }
    assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);
  };
  const state=()=>{const k=openJournalBatch({dir,env:{},now:()=>start});try{return k.status(s);}finally{k.close();}};
  return {root,remote,s,run,state,
    fileLines:()=>fs.readFileSync(path.join(root,day),'utf8').trimEnd().split('\n').map(l=>JSON.parse(l).tool),
    remoteBodies:()=>JSON.parse(fs.readFileSync(remote,'utf8')).lines.map(l=>JSON.parse(l).body.tool)};
}
// Range receipts of one stream. Row 9 follow-up keeps its checkpoint (frontier.json) and
// offset index (offsets.bin) in the same folder; nothing else may be there.
function receipts(root,stream){
  const names=fs.readdirSync(path.join(root,'.mcp-receipts/v1',stream)).sort();
  assert.deepEqual(names.filter(n=>!/^[1-9]\d*-[1-9]\d*\.json$/.test(n)&&!['frontier.json','offsets.bin'].includes(n)),[]);
  return names.filter(n=>/^[1-9]\d*-[1-9]\d*\.json$/.test(n));
}
const finished=(f,out,results)=>{
  assert.deepEqual(out.results,results.map(([range,state])=>[`${f.s}/${range}`,state]));
  const [st]=out.streams;
  assert.deepEqual([st.pending,st.sealed,st.uploaded,st.frontier.seq,st.last_error,st.halted],[0,0,0,3,null,false]);
  assert.deepEqual([f.state().sealed,f.state().uploaded,f.state().acked,f.state().unsealed],[0,0,0,0]);
};

// [kill point, journal counts after the kill as sealed/uploaded/acked/frontier, answers after the restart].
// A file hook kills at its first call. Batch 1-2 creates the day file (day-temp, day-rename); batch 3-3
// appends to it in place, so mid-append fires only there, after 1-2 is published, acknowledged and pruned.
const fileCases=[
  ['sealed',[1,0,0,0],[['1-2','published'],['3-3','published']]],
  ['file:intent-temp',[1,0,0,0],[['1-2','published'],['3-3','published']]],
  ['file:intent-link',[1,0,0,0],[['1-2','published'],['3-3','published']]],
  ['file:day-temp',[1,0,0,0],[['1-2','published'],['3-3','published']]],
  ['file:day-rename',[1,0,0,0],[['1-2','published'],['3-3','published']]],
  ['file:before-receipt',[1,0,0,0],[['1-2','published'],['3-3','published']]],
  ['file:receipt-temp',[1,0,0,0],[['1-2','published'],['3-3','published']]],
  ['file:receipt-link',[1,0,0,0],[['1-2','already_published'],['3-3','published']]],     // receipt is visible
  ['file:frontier-temp',[1,0,0,0],[['1-2','already_published'],['3-3','published']]],
  ['file:frontier-rename',[1,0,0,0],[['1-2','already_published'],['3-3','published']]],
  ['file:mid-append',[1,0,0,2],[['3-3','published']]],                                   // torn append of batch 3-3
  ['published',[1,0,0,0],[['1-2','already_published'],['3-3','published']]],
  ['uploaded',[0,1,0,0],[['3-3','published']]],
  ['acked',[0,0,1,2],[['3-3','published']]],
  ['pruned',[0,0,0,2],[['3-3','published']]],
];
for(const [kill,after,results] of fileCases)check(`file destination, SIGKILL at ${kill}: restart loses nothing and appends nothing twice`,t=>{
  const f=fixture(t,'file');
  assert.equal(f.run(kill),null);
  const st=f.state();assert.deepEqual([st.sealed,st.uploaded,st.acked,st.frontier.seq],after);
  finished(f,f.run(),results);
  assert.deepEqual(f.fileLines(),['t1','t2','t3']);
  assert.deepEqual(receipts(f.root,f.s),['1-2.json','3-3.json']);
  finished(f,f.run(),[]);assert.deepEqual(f.fileLines(),['t1','t2','t3']);       // a third start is idle
});

const githubCases=[
  ['github:before-ref',[1,0,0,0],false,[['1-2','published'],['3-3','published']]],        // killed before the ref update
  ['github:after-ref',[1,0,0,0],true,[['1-2','already_published'],['3-3','published']]],  // after it, before the local ack
  ['uploaded',[0,1,0,0],true,[['3-3','published']]],
  ['acked',[0,0,1,2],true,[['3-3','published']]],                                         // after ack, before prune
];
for(const [kill,after,visible,results] of githubCases)check(`GitHub-kind destination (stand-in remote), SIGKILL at ${kill}: no double append, no loss`,t=>{
  const f=fixture(t,'github');
  assert.equal(f.run(kill),null);
  const st=f.state();assert.deepEqual([st.sealed,st.uploaded,st.acked,st.frontier.seq],after);
  assert.equal(fs.existsSync(f.remote),visible);
  if(visible)assert.deepEqual(f.remoteBodies(),['t1','t2']);
  finished(f,f.run(),results);
  assert.deepEqual(f.remoteBodies(),['t1','t2','t3']);
  finished(f,f.run(),[]);assert.deepEqual(f.remoteBodies(),['t1','t2','t3']);
});

check('four kills in a row at different points still end with every record exactly once',t=>{
  const f=fixture(t,'file'),counts=()=>{const st=f.state();return [st.sealed,st.uploaded,st.acked,st.frontier.seq];};
  const dayFile=path.join(f.root,day);
  assert.equal(f.run('file:day-temp'),null);                   // batch 1-2: day file written to scratch, not yet visible
  assert.deepEqual(counts(),[1,0,0,0]);assert.equal(fs.existsSync(dayFile),false);
  assert.equal(f.run('file:mid-append'),null);                 // 1-2 completes; batch 3-3 dies half-way through its append
  assert.deepEqual(counts(),[1,0,0,2]);assert.deepEqual(receipts(f.root,f.s),['1-2.json']);
  const torn=fs.readFileSync(dayFile,'utf8');
  assert.ok(!torn.endsWith('\n'));assert.deepEqual(torn.split('\n').slice(0,2).map(l=>JSON.parse(l).tool),['t1','t2']);
  assert.equal(f.run('published'),null);                       // 3-3 repaired and published; dies before the local mark
  assert.deepEqual(counts(),[1,0,0,2]);assert.deepEqual(receipts(f.root,f.s),['1-2.json','3-3.json']);
  assert.deepEqual(f.fileLines(),['t1','t2','t3']);
  assert.equal(f.run('uploaded'),null);                        // receipt answers already_published; dies before the ack
  assert.deepEqual(counts(),[0,1,0,2]);
  finished(f,f.run(),[]);
  assert.deepEqual(f.fileLines(),['t1','t2','t3']);assert.deepEqual(receipts(f.root,f.s),['1-2.json','3-3.json']);
});
