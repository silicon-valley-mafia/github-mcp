import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GH_COMMANDS, checkCall, normalizeProfile } from '../../worker/src/profiles.js';
import { makeGhCli } from '../gh-cli.mjs';

const profile=normalizeProfile({tier:'full',repos:['me/demo'],workflows:true});
const input=(args,extra={})=>({owner:'me',repo:'demo',args,...extra});
const worker=a=>checkCall(profile,'gh_run',a);
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'gh-policy-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const calls=[];
  const env={ALLOWED_OWNERS:'me',PATH:process.env.PATH};
  const excluded=['GH_TOKEN','GITHUB_ENTERPRISE_TOKEN','MCP_GH_PAT','GITHUB_TOKEN','GH_ENTERPRISE_TOKEN','GH_DEBUG','GIT_ASKPASS','PAGER','EDITOR','RUNNER_KEY','RESERVE_PAT','HTTPS_PROXY'];
  for(const name of excluded) env[name]='fixture-only';
  const {tools}=makeGhCli({root,env,token:()=>'selected-fixture',exec:async(args,o)=>{
    calls.push({args,...o});return {code:0,stdout:'',stderr:''};
  }});
  return {run:tools.gh_run,calls,excluded};
}
async function denied(f,a) {
  assert.equal(worker(a).code,'bad_arguments',JSON.stringify(a.args));
  await assert.rejects(f.run(a),/gh_run: .*Nothing was changed/);
  assert.equal(f.calls.length,0);
}

test('all allowed subcommands reject file references and input paths on Worker and direct runner',async t=>{
  const f=fixture(t);
  for(const [group,commands] of Object.entries(GH_COMMANDS)) for(const sub of Object.keys(commands)) {
    for(const tail of [['--field','@fixture'],['--field=name=@fixture'],['--input=@fixture'],['--body-file','@fixture'],['--input','fixture'],['--input=fixture'],['-i','fixture'],['-i=fixture'],['-ifixture'],['--custom-file=fixture'],['--','--input=@fixture']])
      await denied(f,input([group,sub,...tail],{stdin_text:'supplied'}));
  }
});

test('typed workflow fields disabled; raw fields cannot carry file references',async t=>{
  const f=fixture(t);
  for(const tail of [['-F','name=value'],['--field=name=value'],['--field','name=@fixture'],['-Fname=@fixture'],['-F=name=@fixture'],['-F','name=@fixture'],['--field=name=@fixture'],['-f','key=@fixture'],['--raw-field=key=@fixture'],['--raw-field','@fixture'],['-F','-']])
    await denied(f,input(['workflow','run','ci.yml',...tail],{stdin_text:'supplied'}));
});

test('local body, notes, template, env and release inputs fail closed',async t=>{
  const f=fixture(t);
  for(const [group,sub,opt] of [['issue','create','--body-file'],['pr','review','--body-file'],['release','create','--notes-file'],['release','edit','--notes-file'],['variable','set','--env-file'],['issue','create','-F'],['pr','comment','-F'],['release','create','-F'],['variable','set','-f']]) {
    for(const tail of [[opt,'fixture'],[opt+'=fixture'],[opt,'-'],[opt+'=-'],[opt]]) await denied(f,input([group,sub,...tail]));
    await denied(f,input([group,sub,opt,'fixture'],{stdin_text:'provided',files:[{name:'fixture',text:'supplied'}]}));
  }
  for(const args of [['issue','create','--template','fixture'],['issue','create','-T','fixture'],['issue','create','--recover=fixture'],['release','create','v1','unlisted'],['release','upload','v1','*.txt'],['pr','edit','--body','--body-file=fixture']]) await denied(f,input(args));
});

test('repository restrictions apply to positional, short, separate and joined selectors',async t=>{
  const f=fixture(t);
  for(const tail of [['other/demo'],['--source','other/demo'],['--source=other/demo'],['--source=me/other'],['--source'],['--source='],['-s','other/demo'],['-sother/demo'],['-s=other/demo'],['-R','other/demo'],['-R=other/demo'],['-Rother/demo'],['--repo','other/demo'],['--repo=other/demo'],['--source=me/demo','--source=other/demo']])
    await denied(f,input(['repo','sync',...tail]));
  for(const tail of [['--repo=other/demo'],['-R=other/demo'],['--repository','other/demo'],['--target-repo=other/demo']]) await denied(f,input(['issue','list',...tail]));
});

test('literal fields, supplied stdin, staged assets and same-repo source remain usable; child environment has no credential',async t=>{
  const f=fixture(t);
  for(const a of [input(['workflow','run','ci.yml','-f','name=x']),input(['workflow','run','ci.yml','--raw-field=name=x']),
    input(['issue','comment','7','--body-file','-'],{stdin_text:'message'}),input(['pr','comment','7','-F','-'],{stdin_text:'message'}),
    input(['release','create','v1','--notes-file=-'],{stdin_text:'notes'}),input(['release','upload','v1','dist/app.zip'],{files:[{name:'dist/app.zip',text:'sample'}]}),
    input(['repo','sync','--source=ME/demo']),input(['repo','sync','--source','me/demo']),input(['repo','sync','-s','me/demo'])]) {
    assert.equal(worker(a).ok,true,JSON.stringify(a.args));
    await f.run(a);
    const child=f.calls.at(-1);
    assert.deepEqual(child.args,a.args);
    assert.equal(child.input,a.stdin_text||'');
    assert.ok(!JSON.stringify(child.env).includes('selected-fixture'));
    assert.ok(!JSON.stringify(child.env).includes('fixture-only'));
    assert.equal(fs.existsSync(child.env.GH_CONFIG_DIR),false);
    assert.equal(child.env.TMPDIR,child.env.HOME);
    for(const key of f.excluded) assert.equal(child.env[key],undefined,key);
  }
});

test('Worker and runner refuse whole-word environment expressions before execution',async t=>{
  const f=fixture(t);
  for(const opt of ['--jq','-q','--template','-t']) for(const expression of ['env','$ENV','(env)','{{ env }}','.[0] | $ENV']) {
    for(const tail of [[opt,expression],[opt+'='+expression]]) await denied(f,input(['issue','list','--json','title',...tail]));
  }
});

test('mentions, literal titles, positional text and unrelated filter names pass unchanged',async t=>{
  const f=fixture(t);
  for(const args of [['issue','comment','1','--body','@deepesh please look'],['issue','create','--title','a=@b','--body=@deepesh'],
    ['pr','edit','1','-t','env a=@b'],['pr','comment','1','-b','@deepesh please look'],['release','create','v1','--title=a=@b','--notes','@team'],
    ['label','create','@team'],['label','edit','a=@b'],['issue','list','--json','title','--jq=.environment'],['pr','list','-t','{{.Envelope}}']]) {
    assert.equal(worker(input(args)).ok,true,args.join(' '));
    await f.run(input(args));
    assert.deepEqual(f.calls.at(-1).args,args);
  }
});
