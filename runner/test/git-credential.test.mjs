import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {makeGhCli,sweepGhScratch} from '../gh-cli.mjs';
import {withGitCredential,sweepGitCredentials} from '../git-credential.mjs';
import {childEnvBase} from '../paths.mjs';

function temp(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'private git test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
const age=p=>fs.utimesSync(p,new Date(0),new Date(0));

test('gh startup and pre-call sweeps respect age, ownership pattern, links and active calls',async t=>{
  const root=temp(t);
  function scratch(name) {
    const dir=path.join(root,name);
    fs.mkdirSync(path.join(dir,'home','gh'),{recursive:true});
    fs.mkdirSync(path.join(dir,'work'));
    fs.writeFileSync(path.join(dir,'home','gh','hosts.yml'),'fixture');
    return dir;
  }
  const old=scratch('c-abc123'),recent=scratch('c-def456'),other=scratch('unrelated');
  age(old);age(other);
  if(process.platform!=='win32')fs.symlinkSync(other,path.join(root,'c-link01'),'dir');
  let protectedActive=false;
  const cli=makeGhCli({root,token:'fixture',env:{ALLOWED_OWNERS:'me'},exec:async(_,opts)=>{
    const dir=path.dirname(opts.cwd);age(dir);sweepGhScratch(root);
    protectedActive=fs.existsSync(path.join(opts.env.GH_CONFIG_DIR,'hosts.yml'));
    return {code:0,stdout:'',stderr:''};
  }});
  assert.equal(fs.existsSync(old),false);
  assert.ok(fs.existsSync(recent));
  age(recent);
  await cli.tools.gh_run({owner:'me',repo:'demo',args:['issue','list']});
  assert.ok(protectedActive);
  assert.equal(fs.existsSync(recent),false);
  assert.ok(fs.existsSync(other));
  if(process.platform!=='win32')assert.ok(fs.lstatSync(path.join(root,'c-link01')).isSymbolicLink());
});

test('per-command store is private, not in env, protected while active and removed on error',async t=>{
  const root=temp(t),token='synthetic-fixture';
  const stale=path.join(root,'.mcp-credential-'+'a'.repeat(32));
  fs.writeFileSync(stale,'fixture');age(stale);
  fs.writeFileSync(stale+'.lock','fixture');age(stale+'.lock');
  const recent=path.join(root,'.mcp-credential-'+'b'.repeat(32));
  fs.writeFileSync(recent,'fixture');
  await assert.rejects(withGitCredential(root,token,['me/demo'],{env:{}},async({env})=>{
    const file=env.MCP_GIT_STORE;
    assert.ok(!JSON.stringify(env).includes(token));
    if(process.platform!=='win32')assert.equal(fs.statSync(file).mode&0o777,0o600);
    age(file);sweepGitCredentials(root);
    assert.ok(fs.existsSync(file));
    assert.equal(fs.existsSync(stale),false);
    assert.equal(fs.existsSync(stale+'.lock'),false);
    throw Error('fixture failure');
  }),/fixture failure/);
  assert.deepEqual(fs.readdirSync(root),[path.basename(recent)]);
});

test('offline Git helper matches only configured GitHub HTTPS repository and LFS paths',async t=>{
  if(spawnSync('git',['--version']).status!==0)return t.skip('git not installed');
  const root=temp(t), token='synthetic-fixture';
  const base={...childEnvBase(),HOME:root,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'};
  await withGitCredential(root,token,['me/demo'],{env:base},async({env})=>{
    const invoke=(args,input='')=>spawnSync('git',args,{cwd:root,env,input,encoding:'utf8',timeout:10000});
    const config=invoke(['config','--list']);
    assert.equal(config.status,0);
    assert.ok(!config.stdout.includes(token));
    for(const [host,repo,match] of [['github.com','me/demo.git',true],['github.com','me/demo.git/info/lfs',true],['github.com','me/other.git',false],['other.invalid','me/demo.git',false]]) {
      const r=invoke(['credential','fill'],`protocol=https\nhost=${host}\npath=${repo}\n\n`);
      assert.equal(r.status===0,match);
      assert.equal(r.stdout.includes('password='+token),match);
    }
  });
  assert.deepEqual(fs.readdirSync(root).filter(x=>x.startsWith('.mcp-credential-')),[]);
});
