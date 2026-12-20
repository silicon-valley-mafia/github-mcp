import test from 'node:test';
import assert from 'node:assert/strict';
import {matchingRefBase} from '../ref-base-policy.mjs';
import {remotePushBase,defaultMergeBase} from '../git-push-base.mjs';
import {checkWritePath,makeOfficialWriteGuard} from '../aggregator.mjs';
import {checkFileName} from '../gh-cli.mjs';

const main='a'.repeat(40), target='b'.repeat(40);
const ok=stdout=>({code:0,stdout});
test('existing target uses the advertised tip, not alternative ancestors',async()=>{
  const replies=[ok(`${main}\tHEAD\n${target}\trefs/heads/topic\n`),ok(''),ok(target+'\n')];
  const calls=[];
  const result=await remotePushBase(async a=>{calls.push(a);return replies.shift();},'topic');
  assert.deepEqual(result,{tip:target,base:target});
  assert.equal(calls[1].at(-1),'+refs/heads/topic:refs/remotes/origin/topic');
});

test('new ref compares only the default then its merge base; no other remote branches',async()=>{
  const calls=[];
  const run=async args=>{
    calls.push(args);
    if(args[0]==='ls-remote')return ok(`${main}\tHEAD\n${target}\trefs/heads/another\n`);
    if(args[0]==='fetch')return ok('');
    if(args[0]==='rev-parse')return ok(main);
    assert.deepEqual(args,['merge-base',main,'HEAD']);
    return ok('c'.repeat(40));
  };
  const {base,tip}=await remotePushBase(run,'topic');
  assert.equal(tip,null);
  assert.equal(base,main);
  assert.equal(calls[1].at(-1),'HEAD');
  assert.equal(await matchingRefBase(base,assert.fail,id=>id===main),main);
  const checked=[];
  const common=id=>defaultMergeBase(run,id);
  assert.equal(await matchingRefBase(base,common,id=>{checked.push(id);return id===target;}),null);
  assert.deepEqual(checked,[main,'c'.repeat(40)]);
  assert.equal(await matchingRefBase(base,common,id=>id!==main),'c'.repeat(40));
  assert.equal(await matchingRefBase(base,async()=>null,()=>false),null);
});

test('no advertised HEAD: verify API default by exact name or use strict full-tree fallback',async()=>{
  const replies=[ok(''),ok(`${main}\trefs/heads/trunk\n`),ok(''),ok(main)];
  const calls=[];
  const result=await remotePushBase(async a=>{calls.push(a);return replies.shift();},'new',async()=>'trunk');
  assert.deepEqual(result,{tip:null,base:main});
  assert.deepEqual(calls[1],['ls-remote','--heads','origin','refs/heads/trunk']);
  assert.equal(calls[2].at(-1),'refs/heads/trunk');
  for(const lookup of [async()=>null,async()=>'missing',async()=>{throw Error('offline');}]) {
    assert.deepEqual(await remotePushBase(async()=>ok(''),'new',lookup),{tip:null,base:null});
  }
});

test('failed or inconsistent remote verification refuses the push',async()=>{
  const head=ok(`${main}\tHEAD\n`);
  for(const replies of [[{code:1}], [{...head,truncated:true}], [ok('malformed')], [head,{code:1}], [head,ok(''),ok(target)], [ok(`${main}\trefs/heads/topic\n`),ok(''),ok(target)]])
    await assert.rejects(remotePushBase(async()=>replies.shift(),'topic'),/cannot verify remote/);
  assert.equal(await defaultMergeBase(async()=>({code:1,stdout:''}),main),null);
  await assert.rejects(defaultMergeBase(async()=>({code:128}),main),/cannot verify remote/);
});

test('transfer verifies its private ref and computes the merge base with the outgoing commit',async()=>{
  const calls=[], ref='refs/mcp/verified-target';
  const replies=[ok(`${main}\tHEAD\n`),ok(''),ok(main),ok(main)];
  const run=async args=>{calls.push(args);return replies.shift();};
  const evidence=await remotePushBase(run,'copy',async()=>null,ref);
  assert.deepEqual(evidence,{tip:null,base:main});
  assert.equal(calls[1].at(-1),`+HEAD:${ref}`);
  assert.equal(calls[2].at(-1),`${ref}^{commit}`);
  assert.equal(await defaultMergeBase(run,main,target),main);
  assert.deepEqual(calls[3],['merge-base',main,target]);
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
