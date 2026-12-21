import test from 'node:test';
import assert from 'node:assert/strict';
import { keyBody, keyAgents, internalChoices } from '../admin-ui/src/pages/keys.js';

test('classic Keys wire order, whitespace and known names', () => {
  const data = { tokens:[{name:'a'},{name:'b',kind:'app'}], runner:{tokens:[{name:'a',source:'admin'},{name:'c',source:'secret'}]} };
  const raw = 'org/* = b only\n# keep this comment\n';
  for (const expected of [
    {action:'add',name:'a',token:'synthetic',prefer:'default'},
    {action:'replace',name:'a',token:'synthetic'},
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

test('explicit names override defaults; off excludes wildcard access', () => {
  const rows = [{tier:'read-only'}, {extra_tokens:'all'}, {token_access:['main'],extra_tokens:'all'}, {extra_tokens:['a']}, {extra_tokens:'none'}].map((profile,id) => ({profile,id}));
  assert.deepEqual(keyAgents({name:'a',use:'read'},rows,{}),[1,3]);
  assert.deepEqual(keyAgents({name:'a',use:'off'},rows,{}),[3]);
});
