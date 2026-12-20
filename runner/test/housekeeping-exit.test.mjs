import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {makeExtraTools} from '../extra-tools.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const env={WORKER_URL:'https://fixture.invalid',MCP_KEY:'local-test-placeholder',
  TARGET:'private/fixture',KEEP:'7',WORKFLOW:'weekly.yml',DRY_RUN:'false',RETRY_MS:'1'};
const fixture=`
let index=0;
const replies=JSON.parse(process.env.REPLIES);
globalThis.fetch=async(_,init)=>{
  const {name,arguments:a}=JSON.parse(init.body).params;
  const reply=(data,isError=false)=>Response.json({result:{isError,content:[{text:isError?data:JSON.stringify(data)}]}});
  if(name==='wake_runner')return reply({});
  if(name==='github_api')return reply(a.path.includes('/actions/')?{workflow_runs:[]}:{private:true});
  if(name!=='actions_cleanup')throw Error('unexpected tool');
  if(a.dry_run && process.env.DRY_RUN==='false')return reply({archive_version:2,metadata_scope:true});
  console.error('ARGS:'+JSON.stringify(a));
  const d=replies[index++]||{error:'unexpected batch'};
  if(d.error)return reply(d.error,true);
  return reply({done:true,total_runs:22,kept:[],skipped_not_completed:[],errors:[],errored:[],...d});
};
`;
const failed=(...ids)=>({errors:ids.map(id=>'failed '+id),errored:ids});
function run(replies,exit=0,extra={}) {
  const child=spawnSync(process.execPath,['--input-type=module','-e',
    fixture+`await import(${JSON.stringify(new URL('../housekeeping.mjs',import.meta.url).href)});`],
    {env:{...process.env,...env,BACKUP_REPO:'private/archive',GITHUB_STEP_SUMMARY:'',
      REPLIES:JSON.stringify(replies),...extra},timeout:15000,encoding:'utf8'});
  assert.equal(child.status,exit,child.stdout+child.stderr);
  assert.doesNotMatch(child.stdout,/987654321|failed 123|local-test-placeholder/);
  const calls=child.stderr.split('\n').filter(l=>l.startsWith('ARGS:')).map(l=>JSON.parse(l.slice(5)));
  return {calls,log:child.stdout};
}

test('logs-only client keeps the timestamp and ID over empty windows and refuses loops',()=>{
  const edge={done:false,remaining:0,not_listed:2,below_created_at:'2026-12-01T00:00:00Z',below_run_id:7};
  const opts={MODE:'logs_artifacts'};
  const {calls}=run([edge,{}],0,opts);
  assert.equal(calls[1].below_created_at,edge.below_created_at);
  assert.equal(calls[1].below_run_id,7);
  assert.match(run([edge,edge],1,opts).log,/no progress/);
});
for(const mode of ['runs','logs_artifacts'])test(`${mode}: retry only unique failed runs after the main pass`,()=>{
  const {calls,log}=run([
    {...failed(987654321,123,123),done:false,below_run_id:110,deleted_runs:3,archived_logs:4,expired_logs:2},
    {logs_missing:[105],already_gone:{count:2,ids:[104,103]}},
    {done:false,below_run_id:987654321,deleted_runs:1},
    {deleted_logs:1,deleted_artifacts:2,archived_logs:1}
  ],0,{MODE:mode});
  assert.equal(calls.length,4);
  assert.equal(calls[1].below_run_id,110);
  assert.deepEqual(calls[2],{...calls[0],retry_run_ids:[987654321,123]});
  assert.deepEqual(calls[3],{...calls[2],below_run_id:987654321});
  assert.equal(calls[2].mode,mode);
  assert.equal(calls[2].keep_latest,7);
  assert.equal(calls[2].workflow,'weekly.yml');
  assert.equal(calls[2].archive_logs,true);
  assert.match(log,/deleted: 4 runs, 1 logs, 2 artifacts/);
  assert.match(log,/archived: 5; expired: 2; logs_missing: 1; already_gone: 2/);
  assert.match(log,/retried: 2; still failing: 0/);
});

test('one persistent run fails once, without retrying recovered or unrelated runs',()=>{
  const {calls,log}=run([failed(123,987654321),failed(987654321)],1);
  assert.equal(calls.length,2);
  assert.match(log,/retried: 2; still failing: 1/);
});
test('clean 60-batch cap is a continuation, not a failure',()=>{
  const {calls,log}=run(Array.from({length:60},(_,i)=>({done:false,below_run_id:200-i,deleted_runs:1})));
  assert.equal(calls.length,60);
  assert.match(log,/continues next run/);
  assert.match(log,/deleted: 60 runs/);
});
test('capped pass still retries failures and splits 51 IDs into disjoint requests',()=>{
  const ids=Array.from({length:50},(_,i)=>100-i);
  const replies=Array.from({length:60},(_,i)=>({done:false,below_run_id:100-i}));
  Object.assign(replies[0],failed(...ids));
  Object.assign(replies[59],failed(42));
  const {calls,log}=run([...replies,{},failed(42)],1);
  assert.equal(calls.length,62);
  assert.deepEqual(calls[60].retry_run_ids,ids);
  assert.deepEqual(calls[61].retry_run_ids,[42]);
  assert.match(log,/continues next run/);
  assert.match(log,/retried: 51; still failing: 1/);
});
test('a missing log, gone run or dry run alone never causes a retry',()=>{
  assert.equal(run([{logs_missing:[123],already_gone:{count:1,ids:[987654321]}}]).calls.length,1);
  const dry=run([{done:false,dry_run:true,candidates:30}],0,{DRY_RUN:'true'});
  assert.equal(dry.calls.length,1);assert.match(dry.log,/would process: 30/);
});
test('permission and refusal errors stop immediately; no unsafe retry of an old answer',()=>{
  for(const d of [{error:'GitHub 403 permission denied'}, {error:'Deletion refused'},
    {errors:['Run 987654321: failed'],errored:[]},{errored:[-2]}])assert.equal(run([d],1).calls.length,1);
});
test('a retryable Worker failure keeps the same narrow request',()=>{
  const {calls}=run([failed(123),{error:'OUTCOME_UNKNOWN'},{}]);
  assert.equal(calls.length,3);assert.deepEqual(calls[1],calls[2]);
});

test('a recovered error after batch 60 succeeds and a retry 404 stays nonfatal',()=>{
  const replies=Array.from({length:60},(_,i)=>({done:false,below_run_id:500-i}));
  Object.assign(replies[59],failed(123));
  const {calls,log}=run([...replies,{already_gone:{count:1,ids:[123]}}]);
  assert.deepEqual(calls[60].retry_run_ids,[123]);
  assert.match(log,/continues next run/);
  assert.match(log,/retried: 1; still failing: 0/);
});

test('artifact-list and artifact-delete failures identify the run and leave its logs alone',async t=>{
  const old=process.env.ALLOWED_OWNERS;
  process.env.ALLOWED_OWNERS='me';
  t.after(()=>{if(old===undefined)delete process.env.ALLOWED_OWNERS;else process.env.ALLOWED_OWNERS=old;});
  for(const failOn of ['GET','DELETE']) {
    const calls=[];
    const gh=async(method,url)=>{
      if(url.includes('/runs?'))return {data:{total_count:1,workflow_runs:[{id:77,status:'completed'}]}};
      calls.push(url);
      if(method===failOn)throw Object.assign(Error('failed'),{status:500});
      return {data:{artifacts:[{id:1001}]}};
    };
    const r=await makeExtraTools({gh,resolveArchive:async()=>null,sleep:async()=>{}}).actions_cleanup({owner:'me',repo:'source',
      confirm:'me/source',keep_latest:0,mode:'logs_artifacts',archive_logs:false,dry_run:false});
    assert.deepEqual(r.errored,[77]);
    assert.ok(!calls.some(url=>url.endsWith('/logs')));
  }
});

test('tool filtering cannot broaden retention or cross into an adjacent run',async t=>{
  for(const [k,v] of Object.entries({ALLOWED_OWNERS:'me'})) {
    const old=process.env[k];process.env[k]=v;
    t.after(()=>{if(old===undefined)delete process.env[k];else process.env[k]=old;});
  }
  const deleted=[];
  const runs=Array.from({length:55},(_,i)=>({id:55-i,status:i===1?'queued':'completed',created_at:'2026-12-01'}));
  const gh=async(method,url)=>{
    if(url.includes('/runs?')) {
      const offset=(Number(new URL(url,'https://test.invalid').searchParams.get('page'))-1)*50;
      return {data:{total_count:runs.length,workflow_runs:runs.slice(offset,offset+50)}};
    }
    if(method==='DELETE') {deleted.push(url);throw Object.assign(Error('transient'),{status:502});}
    throw Error('unexpected request');
  };
  const tool=makeExtraTools({gh,resolveArchive:async()=>null,sleep:async()=>{}}).actions_cleanup;
  const args={owner:'me',repo:'source',confirm:'me/source',keep_latest:1,dry_run:false,archive_logs:false,max_deletes:100};
  for(const ids of [[],[0],[1.5],['5'],Array(51).fill(1)])await assert.rejects(tool({...args,retry_run_ids:ids}),/retry_run_ids/);
  const result=await tool({...args,retry_run_ids:[55,54,500,11]});
  assert.deepEqual(deleted,['/repos/me/source/actions/runs/11']);
  assert.deepEqual(result.errored,[11]);
  const first=await tool(args);
  assert.equal(first.errored.length,50);assert.equal(first.done,false);
  const next=await tool({...args,below_run_id:first.below_run_id});
  assert.deepEqual(next.errored,[3,2,1]);
});

test('schedule runs subsequent targets and propagates only actual client failures',
  {skip:process.platform==='win32'&&'schedule runs on Ubuntu'},t=>{
    const dir=mkdtempSync(join(tmpdir(),'hk-exit-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const fake=join(dir,'fake.mjs');
    writeFileSync(fake,fixture);
    for(const exit of [0,1]) {
      const replies=exit?[failed(123),failed(123)]:Array(60).fill({done:false});
      const child=spawnSync('bash',['scripts/housekeeping-schedule.sh'],{cwd:root,timeout:15000,encoding:'utf8',
        env:{...process.env,...env,HK_NODE:process.execPath,NODE_OPTIONS:`--import=${pathToFileURL(fake).href}`,
          BACKUP_REPO:'private/archive',GITHUB_STEP_SUMMARY:'',PLAN:'me/first runs 7\nme/second runs 7',
          REPLIES:JSON.stringify(replies)}});
      assert.equal(child.status,exit,child.stdout+child.stderr);
      assert.match(child.stdout,/2 target\(s\)/);
      assert.ok(child.stdout.includes('failed: '+(exit?2:0)));
      if(!exit)assert.equal(child.stdout.match(/continues next run/g).length,2);
    }
  });

test('partial retries aggregate only safe reason counts and distinct processed IDs',()=>{
  const {log}=run([{...failed(123,456),processed_ids:[123,456,789],failure_reasons:{123:'log_download:http_502',456:'private-fixture'}},
    {...failed(123,456),total_runs:19,processed_ids:[123,456]}],1);
  assert.match(log,/initial snapshot: 22/);assert.match(log,/final snapshot: 19/);
  assert.match(log,/distinct runs processed: 3/);assert.match(log,/persistent log_download:http_502: 1/);
  assert.match(log,/persistent unknown: 1/);assert.doesNotMatch(log,/private-fixture/);
});
test('weekly partial stays green and sums persistent reason counts across targets', t => {
  const dir = mkdtempSync(join(root, 'hk-counts-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const weekly = {HK_WEEKLY_SUMMARY:'true', GITHUB_STEP_SUMMARY:join(dir, 'summary'), GITHUB_OUTPUT:output};
  const failure = {...failed(123), failure_reasons:{123:'log_download:http_502'}};
  for (const target of ['me/first', 'me/second']) run([failure, failure], 0, {...weekly, TARGET:target});
  const lines = readFileSync(output, 'utf8').trim().split('\n');
  assert.deepEqual(lines.slice(-2), ['partial=true', 'reason_counts={"log_download:http_502":2}']);
  run([failed(123), failed(123)], 1, weekly);
  assert.equal(readFileSync(output, 'utf8').trim().split('\n').length, lines.length);
});
test('destination change stops the job before another destructive batch',()=>{
  const {calls,log}=run([{destination_changed:true,done:false}],1);
  assert.equal(calls.length,1);assert.match(log,/destination_changed/);
});
