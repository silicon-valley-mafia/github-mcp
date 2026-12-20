import test from 'node:test';
import assert from 'node:assert/strict';
import {remotePushBase} from '../git-push-base.mjs';
import {checkWritePath,makeOfficialWriteGuard} from '../aggregator.mjs';
import {checkFileName} from '../gh-cli.mjs';

const main='a'.repeat(40), target='b'.repeat(40);
const ok=stdout=>({code:0,stdout});
test('existing target uses the advertised tip, not alternative ancestors',async()=>{
  const replies=[ok(`${main}\tHEAD\n${target}\trefs/heads/topic\n`),ok(''),ok(target+'\n')];
  const calls=[];
  const result=await remotePushBase(async a=>{calls.push(a);return replies.shift();},'topic');
  assert.deepEqual(result,{tip:target,bases:[target]});
  assert.equal(calls[1].at(-1),'+refs/heads/topic:refs/remotes/origin/topic');
});

function fixture({head=true,merged=[main,target],moved=false}={}) {
  const calls=[];
  const run=async args=>{
    calls.push(args);
    if(args[0]==='ls-remote')return ok(args.includes('--heads') ? `${target}\trefs/heads/dev\n${main}\trefs/heads/trunk\n` : head ? `${main}\tHEAD\n` : '');
    if(args[0]==='fetch') {
      assert.ok(args.includes('--atomic') && args.includes('--refmap='));
      assert.match(args.at(-2),/^refs\/heads\/trunk:refs\/mcp-check\/[a-f0-9]{32}\/0$/);
      return ok('');
    }
    if(args[0]==='for-each-ref')return ok([main,target].map((id,i)=>args.includes('--merged=HEAD') && !merged.includes(id) ? '' : `${moved?target:id}\t${args.at(-1)}${i}\n`).join(''));
    assert.equal(args[0],'update-ref');
    return ok('');
  };
  return {calls,run};
}

test('no advertised HEAD: use API default only if advertised as a branch, otherwise strict',async()=>{
  const api=fixture({head:false});
  assert.deepEqual((await remotePushBase(api.run,'new',async()=>'trunk')).bases,[main,target]);
  assert.equal(api.calls.filter(a=>a[0]==='update-ref').length,2);
  for(const lookup of [async()=>null,async()=>'missing',async()=>{throw Error('offline');}]) {
    const f=fixture({head:false});
    assert.deepEqual((await remotePushBase(f.run,'new',lookup)).bases,[]);
    assert.equal(f.calls.length,2);
  }
});

test('only verified ancestors qualify; orphan and more than 50 distinct tips use strict checks',async()=>{
  for(const merged of [[],[target],[main,target]])assert.deepEqual((await remotePushBase(fixture({merged}).run,'new')).bases,merged);
  const many=Array.from({length:51},(_,i)=>`${(i+1).toString(16).padStart(40,'0')}\trefs/heads/b${i}\n`).join('');
  const replies=[ok(`${main}\tHEAD\n`),ok(many)];
  assert.deepEqual((await remotePushBase(async()=>replies.shift(),'new')).bases,[]);
  assert.deepEqual(await remotePushBase(async()=>ok(''),'first'),{tip:null,bases:[]});
});

test('failed or inconsistent remote verification refuses the push and cleans temporary refs',async()=>{
  const head=ok(`${main}\tHEAD\n`);
  for(const replies of [[{code:1}], [{...head,truncated:true}], [ok('malformed')], [head,{code:1}], [ok(`${main}\trefs/heads/topic\n`),ok(''),ok(target)]])
    await assert.rejects(remotePushBase(async()=>replies.shift(),'topic'),/cannot verify remote/);
  const f=fixture({moved:true});
  await assert.rejects(remotePushBase(f.run,'topic'),/cannot verify remote/);
  assert.equal(f.calls.filter(a=>a[0]==='update-ref').length,2);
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
