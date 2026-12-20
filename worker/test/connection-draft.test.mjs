import test from 'node:test';
import assert from 'node:assert/strict';
import {connectionDraft} from '../src/connection-draft.js';
const base={label:'first',calls_per_minute:20,repos:['o/r'],oauth_idle_days:0};
const draft={...base,label:'draft',calls_per_minute:'20',oauth_idle_days:'off'};
const create=()=>{const d=connectionDraft(String);d.open('a',base);return d;};
for(const key of ['enabled','label','expires_at'])test('Take theirs leaves a missing '+key+' unresolved',()=>{
  const d=create(),before=d.base;
  for(const input of [null,undefined])assert.equal(d.takeField(input,key,'value',assert.fail,assert.fail),false);
  assert.equal(d.base,before);
  const field={},value=key==='enabled'?false:'value';
  assert.equal(d.takeField(field,key,value,v=>'local:'+v,assert.fail),true);
  assert.deepEqual(field,key==='enabled'?{checked:false}:{value:key==='expires_at'?'local:value':value});
});
test('baseline is detached and immutable through changes to the list',()=>{
  const d=create(), row=structuredClone(base);d.open('a',row);row.repos.push('x');row.calls_per_minute=30;
  assert.deepEqual(d.base,base);assert.throws(()=>d.base.repos.push('x'));
  assert.deepEqual(d.differences(d.base,draft,row),['calls_per_minute','repos']);
  assert.deepEqual(d.differences(d.base,draft,{...base,label:'draft'}),[]);
});
test('only the latest request for an unchanged editor owns its panel',()=>{
  const d=create(),a=d.submit('a');assert.ok(d.owns(a));d.edit();assert.ok(!d.owns(a));
  const b=d.submit('a');assert.ok(!d.latest(a));d.open('b',base);assert.ok(d.latest(b)&&!d.owns(b));
  d.open('a',base);assert.ok(!d.owns(b));
});
test('read-back is scoped by id and distinguishes agreement, unchanged, divergent and missing',()=>{
  const d=create(),t=d.submit('a');const reply=profile=>({s:200,d:{rows:[{id:'b',profile:draft},{id:'a',profile}]}});
  assert.equal(d.verify(t,draft,reply({...base,label:'draft'})),'saved');
  assert.equal(d.verify(t,draft,reply(base)),'Not saved');
  for(const r of [undefined,{s:503},reply(null),reply({...base,label:'third'}),{s:200,d:{rows:[]}}])assert.equal(d.verify(t,draft,r),'still unknown');
});
