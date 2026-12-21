import test from 'node:test';
import assert from 'node:assert/strict';
import { keyBody, keyAgents, internalChoices, installations } from '../admin-ui/src/pages/keys.js';

test('classic Keys wire order, whitespace and known names', () => {
  const data = { tokens:[{name:'a'},{name:'b',kind:'app'}], runner:{tokens:[{name:'a',source:'admin'},{name:'c',source:'secret'}]} };
  const raw = 'org/* = b only\n# keep this comment\n';
  for (const expected of [
    {action:'add',name:'a',token:'synthetic',prefer:'default'},
    {action:'replace',name:'a',token:'synthetic'},
    {action:'add_app',name:'a',app_id:'77',private_key:'fixture',prefer:'default',use:'off'},
    {action:'approve',id:'8'}, {action:'revoke',id:'8'},
    {action:'approve_install',name:'a',id:'8'}, {action:'revoke_install',name:'a',id:'8'},
    {action:'device_start',name:'a'}, {action:'device_poll',name:'a'},
    {action:'user_signin',name:'a',on:false}, {action:'user_remove',name:'a',login:'example'},
    {action:'app_secret',name:'a',client_secret:''},
    {action:'remove',name:'a'}, {action:'prefer',name:'a',prefer:'this'},
    {action:'class',name:'a',use:'read',scope:' org '},
    {action:'default',prefer:'mine'}, {action:'groups',groups:'g = a b'},
    {action:'rules',rules:raw,known:['a','b','c']},
    {action:'internal',value:'audit=user,labels=auto,guards=auto,polling=reserve,logs=reserve'}
  ]) {
    const fields = {...expected};
    if (expected.action === 'add') Object.assign(fields,{name:' a ',token:' synthetic '});
    if (expected.action === 'internal') fields.value = internalChoices('audit=user');
    assert.equal(JSON.stringify(keyBody(expected.action, fields, data)), JSON.stringify(expected));
  }
});

test('App approval requires matching installation and account, and retains missing approvals', () => {
  const app = {name:'demo',approved:[{id:'1',account:'one'},{id:'2',account:'two'},{id:'3',account:'gone'}]};
  const runner = {tokens:[{name:'demo',source:'admin',installations:[{id:'1',account:'one',suspended:true},{id:'2',account:'other'}]}]};
  assert.deepEqual(installations(app,runner).map(x=>x.state),['approved (suspended)','pending','approved, no longer installed']);
});

test('explicit names override defaults; off excludes wildcard access', () => {
  const rows = [{tier:'read-only'}, {extra_tokens:'all'}, {token_access:['main'],extra_tokens:'all'}, {extra_tokens:['a']}, {extra_tokens:'none'}].map((profile,id) => ({profile,id}));
  assert.deepEqual(keyAgents({name:'a',use:'read'},rows,{}),[1,3]);
  assert.deepEqual(keyAgents({name:'a',use:'off'},rows,{}),[3]);
});
