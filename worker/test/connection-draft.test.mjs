import test from 'node:test';
import assert from 'node:assert/strict';
import {connectionDraft} from '../src/connection-draft.js';
const base={label:'first',calls_per_minute:20,repos:['o/r'],oauth_idle_days:0};
const draft={...base,label:'draft',calls_per_minute:'20',oauth_idle_days:'off'};
const create=()=>{const d=connectionDraft(String);d.open('a',base);return d;};
test('revision-only 409: Save again uses the new revision even after reload and restore',()=>{
  const data=new Map(),storage=()=>({setItem:(k,v)=>data.set(k,v),getItem:k=>data.get(k)});
  const open=()=>connectionDraft(String,storage);
  const editor=open();
  editor.open('a',base,'old');editor.remember(draft);
  const d={current:structuredClone(base),changed:[],row_rev:'new'};
  editor.open('a',d.current,d.row_rev);editor.remember(draft);
  const restored=open();restored.open('a',base,'new');
  assert.deepEqual(restored.restore('a',base,draft).fields,draft);
  assert.equal(restored.revision,'new');
});
test('a background refresh does not advance the revision of an open or restored draft',()=>{
  let rev='initial';
  const data=new Map(),storage=()=>({setItem:(k,v)=>data.set(k,v),getItem:k=>data.get(k),removeItem:k=>data.delete(k)});
  const open=()=>connectionDraft(String,storage,()=>rev);
  const d=open();d.open('a',base);d.remember(draft);
  rev='new';
  assert.equal(d.revision,'initial');
  const restored=open();restored.open('a',base);restored.restore('a',base,draft);
  assert.equal(restored.revision,'initial');
  restored.open('a',base,'reviewed');
  assert.equal(restored.revision,'reviewed');
});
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
test('reload restores only matching controls, retains the original frozen base and protects newer edits',()=>{
  const data=new Map(),storage=()=>({setItem:(k,v)=>data.set(k,v),getItem:k=>data.get(k),removeItem:k=>data.delete(k)});
  const fields={label:'local',enabled:false,expires_at:'2099-01-01T10:30'},expiry='2099-01-01T10:30:59.999Z';
  const first=connectionDraft(String,storage);first.open('a',base);
  assert.ok(first.remember(fields,expiry,'version'));
  const fresh=()=>connectionDraft(String,storage),next=fresh(),changed={...base,label:'remote'};
  assert.equal(next.restore('b',changed,fields),null);
  assert.equal(next.restore('a',changed,{label:''}),null);
  const restored=next.restore('a',changed,fields);
  assert.deepEqual(restored.fields,fields);assert.equal(restored.exactExpiry,expiry);assert.equal(restored.historyAt,'version');
  assert.equal(restored.stale,true);assert.equal(next.base,undefined,'never silently install a stale base');
  next.open('a',restored.base); // explicit comparison view only
  assert.deepEqual(next.base,base);assert.throws(()=>next.base.repos.push('x'));
  assert.deepEqual(next.differences(next.base,fields,changed),['label']);
  const old=next.submit('a');next.edit();next.remember({...fields,label:'new'},undefined);next.saved(old);
  const newer=fresh().restore('a',changed,fields);assert.equal(newer.fields.label,'new');assert.equal(newer.exactExpiry,undefined);
  next.saved(next.submit('a'));assert.equal(fresh().restore('a',changed,fields),null);
});
test('discard, completed save after switching, and logout remove only the intended draft keys',()=>{
  const data=new Map([['unrelated','safe'],['admin:connection-draft:v0:old','old']]);
  const store={get length(){return data.size},key:i=>[...data.keys()][i],setItem:(k,v)=>data.set(k,v),getItem:k=>data.get(k),removeItem:k=>data.delete(k)};
  const d=connectionDraft(String,()=>store),fields={label:'local'};
  d.open('a',base);d.remember(fields,null);const t=d.submit('a');d.open('b',base);d.remember(fields,null);
  d.saved(t);assert.equal(d.restore('a',base,fields),null);assert.equal(d.restore('b',base,fields).stale,false);
  d.discard('b');assert.equal(d.restore('b',base,fields),null);
  d.remember(fields,null);d.clearAll();assert.deepEqual([...data],[['unrelated','safe']]);assert.equal(d.base,null);
});
test('blocked storage keeps edits in memory; malformed records never replace the opening base',()=>{
  const editor=connectionDraft(String,()=>{throw Error('blocked')});editor.open('a',base);
  const fields={label:'mine'};assert.equal(editor.remember(fields,null),false);
  assert.deepEqual(editor.restore('a',base,fields).fields,fields);
  editor.saved(editor.submit('a'));assert.equal(editor.restore('a',base,fields),null);
  for(const raw of ['{','null',JSON.stringify({id:'b',base,fields}),JSON.stringify({id:'a',base,fields:{label:[]}})]){
    const d=connectionDraft(String,()=>({getItem:()=>raw}));d.open('a',base);
    assert.equal(d.restore('a',base,fields),null);assert.deepEqual(d.base,base);
  }
});
test('read-back is scoped by id and distinguishes agreement, unchanged, divergent and missing',()=>{
  const d=create(),t=d.submit('a');const reply=profile=>({s:200,d:{rows:[{id:'b',profile:draft},{id:'a',profile}]}});
  assert.equal(d.verify(t,draft,reply({...base,label:'draft'})),'saved');
  assert.equal(d.verify(t,draft,reply(base)),'Not saved');
  for(const r of [undefined,{s:503},reply(null),reply({...base,label:'third'}),{s:200,d:{rows:[]}}])assert.equal(d.verify(t,draft,r),'still unknown');
});
