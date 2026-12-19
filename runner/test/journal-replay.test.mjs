// Row 10 replay (+ hardening B: D1 last batch, D4 two drainers): a real child process drains a real journal and is killed (SIGKILL) at a named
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

// argv: journal dir, kill point (name, or name@range for one batch), remote file (GitHub stand-in). Prints what each publish answered.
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
    env:{MCP_UPLOAD_BATCH_MIN_AGE_S:'0',MCP_AUDIT_UPLOAD_AUTH:'token',AUDIT_LOG_TOKEN:'fixture-only-token-7731'},
    point(name,id){if(kill===name||kill===name+'@'+String(id).split('/')[1])die();},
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

// ---- hardening B ----
check('D1 SIGKILL at acked on the LAST batch: after the restart and one idle poll the journal is empty',t=>{
  const f=fixture(t,'file');
  assert.equal(f.run('acked@3-3'),null);                       // 1-2 done; 3-3 acknowledged, not yet pruned
  const st=f.state();assert.deepEqual([st.unsealed,st.sealed,st.uploaded,st.acked,st.frontier.seq],[0,0,0,1,3]);
  finished(f,f.run(),[]);                                      // the child makes exactly one (idle) pass: no publish
  assert.deepEqual(f.fileLines(),['t1','t2','t3']);assert.deepEqual(receipts(f.root,f.s),['1-2.json','3-3.json']);
});

// D4 with two real processes. argv: journal dir, remote file, role. The holder takes the claim and
// keeps its publish open until the file <remote>.go appears; the other one drains normally.
const duo=`
  import fs from 'node:fs';
  import {openJournalBatch} from ${href('../journal-batch.mjs')};
  import {openJournalDrain} from ${href('../journal-drain.mjs')};
  const [dir,remote,role]=process.argv.slice(1),results=[];
  const journal=openJournalBatch({dir,env:{MCP_UPLOAD_BATCH_EVENTS:'2'}});
  async function github(gh,b){
    if(role==='holder'&&!results.length){
      console.log('holding');
      while(!fs.existsSync(remote+'.go'))await new Promise(done=>setTimeout(done,20));
    }
    const state=fs.existsSync(remote)?JSON.parse(fs.readFileSync(remote,'utf8')):{receipts:{},lines:[]};
    const done=!!state.receipts[b.id];
    if(!done){
      state.receipts[b.id]=b.sha256;state.lines.push(...b.bytes.toString().trimEnd().split('\\n'));
      fs.writeFileSync(remote+'.tmp',JSON.stringify(state));fs.renameSync(remote+'.tmp',remote);
    }
    results.push(b.id);
    return {state:done?'already_published':'published',code:'x',commit_sha:'a'.repeat(40)};
  }
  const drain=openJournalDrain({journal,now:()=>${start},sleep:async()=>{},publishers:{github},
    env:{MCP_UPLOAD_BATCH_MIN_AGE_S:'0',MCP_AUDIT_UPLOAD_AUTH:'token',AUDIT_LOG_TOKEN:'fixture-only-token-7731'}});
  let ticks=0;do ticks++;while(await drain.tick());
  if(role!=='holder')for(let i=0;i<3;i++)await drain.tick();   // a locked-out drainer may ask again: still nothing
  const status=drain.status();
  console.log(JSON.stringify({results,code:status.code,streams:status.streams}));
  journal.close();
`;
for(const end of ['exits','is killed'])check(`D4 two processes on one journal: the second reports drain_locked and does nothing; it takes over when the first ${end}`,async t=>{
  const f=fixture(t,'github'),{spawn}=await import('node:child_process');
  const dir=path.dirname(f.remote)+path.sep+'journal',args=role=>['--input-type=module','-e',duo,dir,f.remote,role];
  const claimFiles=()=>fs.readdirSync(dir).filter(n=>n.startsWith('.drain-claim-'));
  const second=()=>{
    const p=spawnSync(process.execPath,args('second'),{encoding:'utf8',timeout:60000});
    assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);
  };
  const holder=spawn(process.execPath,args('holder'),{stdio:['ignore','pipe','pipe']});
  t.after(()=>{try{holder.kill('SIGKILL');}catch{/* gone */}});
  let out='',err='';holder.stdout.on('data',d=>{out+=d;});holder.stderr.on('data',d=>{err+=d;});
  const exited=new Promise(done=>holder.on('exit',(code,signal)=>done({code,signal})));
  for(let i=0;!out.includes('holding');i++){assert.ok(i<1000&&holder.exitCode===null,`holder did not start: ${err}`);await new Promise(done=>setTimeout(done,20));}
  assert.equal(claimFiles().length,1);
  const blocked=second();                                      // the holder is alive, in the middle of a publish
  assert.equal(blocked.code,'drain_locked');assert.deepEqual(blocked.results,[]);
  assert.deepEqual(blocked.streams.map(s=>[s.halted,s.last_error,s.sealed,s.pending]),[[false,null,1,1]]);
  assert.equal(fs.existsSync(f.remote),false);assert.equal(claimFiles().length,1);
  if(end==='exits'){
    fs.writeFileSync(f.remote+'.go','');
    assert.deepEqual(await exited,{code:0,signal:null});
    const done=JSON.parse(out.split('\n')[1]);
    assert.deepEqual([done.code,done.results],[null,[`${f.s}/1-2`,`${f.s}/3-3`]]);
    assert.deepEqual(claimFiles(),[]);                         // released on a normal exit
    const idle=second();assert.deepEqual([idle.code,idle.results],[null,[]]);
  }else{
    holder.kill('SIGKILL');await exited;
    assert.equal(claimFiles().length,1);                       // the dead holder's claim is still there
    const took=second();
    assert.deepEqual([took.code,took.results],[null,[`${f.s}/1-2`,`${f.s}/3-3`]]);
    assert.deepEqual(took.streams.map(s=>[s.halted,s.last_error,s.sealed,s.pending,s.frontier.seq]),[[false,null,0,0,3]]);
  }
  assert.deepEqual(claimFiles(),[]);assert.deepEqual(f.remoteBodies(),['t1','t2','t3']);
  assert.deepEqual([f.state().unsealed,f.state().sealed,f.state().uploaded,f.state().acked],[0,0,0,0]);
});
