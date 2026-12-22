import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {runWithContext} from '../call-context.mjs';
import {checkRefWorkflows,checkGhWorkflows,checkApiWorkflows,workflowsSig} from '../workflow-guard.mjs';
import {makeGhCli} from '../gh-cli.mjs';
import {makeGithubApi} from '../github-api.mjs';
import {glob} from '../deny-paths.mjs';
import {glob as workerGlob,checkCall,normalizeProfile,parseApiCall,parseGhCall} from '../../worker/src/profiles.js';
import {ensureUploads} from '../paths.mjs';
import {makeRunCommand} from '../run-command.mjs';
import {regexRunner,REGEX_BUDGET_MS,regexPoolStats} from '../safe-regex.mjs';
import {makeOfficialWriteGuard,createHandler} from '../aggregator.mjs';
import {applyEdits,regexBudget} from '../text-edits.mjs';

const repo={owner:'me',repo:'r'},head='a'.repeat(40);
const tmp=t=>{
  const d=fs.mkdtempSync(path.join(os.tmpdir(),'g4-'));
  t.after(()=>fs.rmSync(d,{recursive:true,force:true}));
  return d;
};
async function gh(method,p){
  const ok=data=>({status:200,data});
  if(p.endsWith('/git/ref/tags/existing'))return ok({object:{sha:head}});
  if(p.endsWith('/git/tags/annotated'))return ok({object:{type:'commit',sha:head}});
  if(p.endsWith('/pulls/1'))return ok({base:{ref:'main'},head:{sha:head}});
  if(p.includes('/compare/'))return ok({merge_base_commit:{sha:'main'}});
  if(p.endsWith('/me/r'))return ok({default_branch:'main'});
  if(p.endsWith('/git/trees/bad'))return ok({tree:[{type:'tree',path:'.github',sha:'inner'}]});
  if(p.endsWith('/git/trees/inner'))return ok({tree:[{type:'tree',path:'workflows',sha:'changed'}]});
  if(p.endsWith('/trees/'+head)||p.endsWith('/trees/main'))return ok({tree:[]});
  return {status:404,data:{}};
}
test('S6c-01 release creation checks only new tags with workflow writes off',async()=>{
  const a={method:'POST',path:'/repos/me/r/releases',body:{tag_name:'v',target_commitish:'bad'}};
  assert.ok(checkCall(normalizeProfile({tier:'full',repos:['me/r'],workflows:false}),'github_api',a).ok);
  const check=()=>checkApiWorkflows(gh,parseApiCall(a),a.body);
  assert.match(await check(),/would change/);
  const args=['release','create','v','--target','bad'];
  assert.match(await checkGhWorkflows(gh,parseGhCall({...repo,args}),args),/would change/);
  args[1]='edit';
  assert.match(await checkGhWorkflows(gh,parseGhCall({...repo,args}),args),/would change/);
  assert.equal(await runWithContext({workflows:true},check),null);
  a.body.tag_name='existing';
  assert.equal(await check(),null);
});
test('S6c-02 timer runs while matching; timeout frees worker',async()=>{
  assert.equal(REGEX_BUDGET_MS,20000);
  let tick=false;
  const timer=setTimeout(()=>{tick=true},20);
  await assert.rejects(regexRunner(200).test(/(a+)+$/,'a'.repeat(60)+'!'),/ran for more/);
  clearTimeout(timer);
  assert.ok(tick);
  assert.equal(await regexRunner().test(/ok/,'ok'),true);
});
test('S6c-03 unreadable targets refuse; annotated commit succeeds',async()=>{
  const ref=s=>checkRefWorkflows(gh,'me','r','tags/new',s,null);
  assert.match(await ref('missing'),/could not check/);
  assert.equal(await ref('annotated'),null);
});
test('S6c-04 dispatch pins REST and CLI head, auto depends on permission',async t=>{
  const env={ALLOWED_OWNERS:'me'};
  let sent,argv;
  const api=makeGithubApi({env,gh:async(m,p,b)=>m==='PUT'?(sent=b,{status:200,data:{merged:true}}):gh(m,p)});
  await api.tools.github_api({method:'PUT',path:'/repos/me/r/pulls/1/merge'});
  assert.equal(sent.sha,head);
  const cli=makeGhCli({env,root:tmp(t),token:()=>'',guard:(c,a)=>checkGhWorkflows(gh,c,a),
    exec:async a=>{argv=a;return {code:0,stdout:'',stderr:''}}});
  const merge=(...flags)=>cli.tools.gh_run({...repo,args:['pr','merge','1','--merge',...flags]});
  await merge();
  assert.equal(argv[argv.indexOf('--match-head-commit')+1],head);
  await merge('--auto');
  assert.ok(argv.includes('--auto'));
  assert.equal(argv[argv.indexOf('--match-head-commit')+1],head);
  await assert.rejects(merge('--auto','--match-head-commit','other'),/Cannot pin/);
  await runWithContext({workflows:true},()=>merge('--auto'));
  assert.ok(argv.includes('--auto'));
});
test('R4 local actions follow direct write policy',async()=>{
  const local=(m,p)=>p.endsWith('/inner')?{data:{tree:[{path:'actions',sha:'changed'}]}}:gh(m,p);
  assert.equal(await workflowsSig(local,'me','r','bad'),'');
});
test('N2 orphan without protected content needs no compare',async()=>{
  let calls=0;
  const read=(m,p)=>{calls++;return gh(m,p)};
  assert.equal(await checkRefWorkflows(read,'me','r','heads/gh-pages',head,null),null);
  assert.equal(calls,1);
});
test('N3 pin only supported schemas; otherwise recheck the head',async()=>{
  const args={...repo,pullNumber:1};
  const guard=makeOfficialWriteGuard(gh);
  assert.equal(await guard('merge_pull_request',args,{properties:{expectedHeadSha:{}}}),null);
  assert.equal(args.expectedHeadSha,head);
  let reads=0;
  const changed=makeOfficialWriteGuard((m,p)=>p.endsWith('/pulls/1') && ++reads===2?{data:{head:{sha:'other'}}}:gh(m,p));
  const plain={...repo,pullNumber:1};
  assert.match(await changed('merge_pull_request',plain,{}),/head changed/);
  assert.ok(!('expectedHeadSha' in plain));
});
test('N4/N5 batched filters queue above four workers and drain',async()=>{
  const jobs=Array.from({length:12},()=>regexRunner().filter(['a','ab','b'],[/^a/],[/b/]));
  await Promise.resolve();
  assert.deepEqual(regexPoolStats(),{live:4,queued:8});
  for(const mask of await Promise.all(jobs))assert.deepEqual(mask,[true,false,false]);
  assert.equal(regexPoolStats().queued,0);
});
test('S6c-06 Worker and runner match legacy glob semantics',()=>{
  const chars=['','*','/','a','A','[','?','\n','ß','ſ','S','é','É','😀','.'];
  const pairs=chars.flatMap(a=>chars.map(b=>a+b));
  for(const p of pairs.concat(['a*a*a','*aaab*','a**a','*a*a*'])){
    const old=new RegExp('^'+p.split('*').map(x=>x.replace(/[.+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$','is');
    for(const s of pairs.concat(['aaa','aaab','baaaab'])){
      assert.equal(glob(p,s),old.test(s));assert.equal(workerGlob(p,s),old.test(s));
    }
  }
  assert.equal(glob('*'+'a'.repeat(400)+'b*','a'.repeat(100000)),false);
});
test('S6c-07 absolute executable, secret aliases omitted but ordinary names retained',async t=>{
  const cwd=tmp(t);
  let seen;
  const rc=makeRunCommand({cwd,env:{MCP_MODE:'local',RUN_COMMAND:'on',RUN_COMMAND_ALLOW:'node',
    PATH:path.dirname(process.execPath),RUNNER_KEY:'fixture',ALIAS:'fixture',TOKEN_NAME:'ordinary',RUN_COMMAND_ENV:'ALIAS TOKEN_NAME'},
    spawnImpl:(file,args,opts)=>{seen={file,...opts};throw Error('fixture')}});
  await rc.tools.run_command({command:'node'});
  assert.ok(path.isAbsolute(seen.file));
  assert.equal(seen.env.ALIAS,undefined);
  assert.equal(seen.env.TOKEN_NAME,'ordinary');
});
test('S6c-08 POSIX Git timeout closes descendant pipes',{skip:process.platform==='win32'},t=>{
  const dir=tmp(t);
  fs.writeFileSync(path.join(dir,'git'),'#!/bin/sh\nsleep 5 &\nwait\n',{mode:0o700});
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../git-env-exec.mjs',import.meta.url))],{
    input:JSON.stringify({args:[],env:{PATH:dir+':/bin:/usr/bin'},timeoutMs:1000}),timeout:4000,encoding:'utf8'});
  assert.ifError(result.error);
  assert.match(result.stderr,/stopped after 1000 ms/);
});
test('S6c-09 private upload root rejects links and other owners',t=>{
  const dir=tmp(t),builtin=(p,uid)=>ensureUploads(p,uid,{},p),root=builtin(path.join(dir,'root'));
  if(process.getuid)assert.equal(fs.statSync(root).mode&0o777,0o700);
  assert.throws(()=>builtin(root,-1),/Unsafe/);
  const link=path.join(dir,'link');
  fs.symlinkSync(root,link,'junction');
  assert.throws(()=>builtin(link),/Unsafe/);
  assert.equal(ensureUploads(link,-1,{UPLOAD_DIR:link},link),link);
  assert.equal(ensureUploads(link,-1,{MCP_SCRATCH_DIR:dir},link),link);
  const file=path.join(dir,'file');
  fs.writeFileSync(file,'');
  assert.doesNotThrow(()=>ensureUploads(file,-1,{UPLOAD_DIR:file}));
});
test('S6c-10 exact byte limit and projected substitution checks',async t=>{
  const old=process.env.REGEX_MAX_OUTPUT_BYTES;
  t.after(()=>{if(old===undefined)delete process.env.REGEX_MAX_OUTPUT_BYTES;else process.env.REGEX_MAX_OUTPUT_BYTES=old});
  process.env.REGEX_MAX_OUTPUT_BYTES='4';
  const rx=regexRunner();
  assert.equal(await rx.replace(/a/g,'aaaa','é'),'éééé');
  await assert.rejects(rx.replace(/a/g,'aaaaa','é'),/output limit/);
  assert.equal(applyEdits('abcdef',[{regex:'a',new:'X'}],'\n').text,'Xbcdef');
  assert.throws(()=>applyEdits('aaaaa',[{regex:'a',new:'$&$&',count:0}],'\n'),/output limit/);
});

test('S1 regex growth is shared across edits and worker files',async()=>{
  const b={...regexBudget(),cap:4},rx=regexRunner();
  const edit={regex:'a',new:'abb'};
  assert.equal((await rx.edits('a',[edit,edit],'\n',b)).text,'abbbb');
  assert.equal(b.cap,0);
  await assert.rejects(rx.edits('a',[edit],'\n',b),/output limit/);
});

test('S3 pool caps at 64 and expired waiters get jittered MCP retries',async()=>{
  const held=Array.from({length:4},()=>regexRunner(400).test(/(a+)+$/,'a'.repeat(60)+'!'));
  const drained=Promise.allSettled(held);
  const handler=createHandler({runnerKey:'fixture',tools:{write_binary:()=>regexRunner(50).test(/x/,'x')}});
  const req={method:'POST',url:'/mcp',headers:{'x-runner-key':'fixture'},
    async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({id:1,method:'tools/call',params:{name:'write_binary',arguments:{}}}))}};
  let result;
  await handler.http(req,{writeHead(){},end(body){result=JSON.parse(body).result}});
  assert.equal(result._meta.retry_after_s,1);
  assert.ok(result._meta.retry_after_ms>=800 && result._meta.retry_after_ms<=1200);
  assert.equal(regexPoolStats().queued,0);
  const queued=Array.from({length:64},()=>regexRunner().test(/x/,'x'));
  await assert.rejects(regexRunner().test(/x/,'x'),{code:'QUEUE_TIMEOUT'});
  assert.equal(regexPoolStats().queued,64);
  await drained;
  assert.ok((await Promise.all(queued)).every(Boolean));
});
