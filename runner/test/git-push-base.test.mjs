import test from 'node:test';
import assert from 'node:assert/strict';
import {remotePushBase} from '../git-push-base.mjs';
import {checkWritePath,makeOfficialWriteGuard} from '../aggregator.mjs';
import {checkFileName} from '../gh-cli.mjs';

const main='a'.repeat(40), target='b'.repeat(40);
const ok=stdout=>({code:0,stdout});
for(const exists of [true,false]) test(`push checks fresh remote ${exists?'target':'default'} object`,async()=>{
  const calls=[], selected=exists?target:main;
  const run=async args=>{
    calls.push(args);
    if(args[0]==='ls-remote')return ok(`${main}\tHEAD\n`+(exists?`${target}\trefs/heads/topic\n`:''));
    if(args[0]==='fetch')return ok('');
    assert.deepEqual(args,['rev-parse','--verify','FETCH_HEAD^{commit}']);
    return ok(selected+'\n');
  };
  const result=await remotePushBase(run,'topic');
  assert.equal(result.base,selected);
  assert.equal(result.tip||null,exists?target:null);
  assert.deepEqual(calls[0],['ls-remote','origin','HEAD','refs/heads/topic']);
  assert.equal(calls[1].at(-1),exists?'+refs/heads/topic:refs/remotes/origin/topic':'HEAD');
});

test('unknown default, truncated reply, lookup failure or moved fetch cannot prove a push base',async()=>{
  const head=ok(`${main}\tHEAD\n`);
  for(const replies of [[{code:1}], [{...head,truncated:true}], [ok('malformed')], [ok(''),ok(`${main}\trefs/heads/trunk\n`)], [head,{code:1}], [head,ok(''),ok(target)]])
    await assert.rejects(remotePushBase(async()=>replies.shift(),'topic'),/cannot verify remote/);
  assert.deepEqual(await remotePushBase(async()=>ok(''),'first'),{tip:null,base:null});
});

test('nested metadata aliases are refused by custom, official and staged file paths',async()=>{
  const guard=makeOfficialWriteGuard(assert.fail,{checked:0,refused:0});
  for(const part of ['.git','.GIT.','.git ', 'Git~1']) {
    const path=`assets/${part}/config`;
    assert.throws(()=>checkWritePath(path),/off limits/);
    assert.match(await guard('push_files',{files:[{path}]}),/off limits/);
    assert.ok(checkFileName(path));
  }
  assert.doesNotThrow(()=>checkWritePath('assets/.gitignore'));
});
