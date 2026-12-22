import test from 'node:test';
import assert from 'node:assert/strict';
import {orderedTools} from '../src/burst.js';

test('S6a: the shared sorted catalog is immutable without freezing the source array',()=>{
  const env={STATE:{}},catalog={hash:'a',tools:[{name:'z'},{name:'a'}]},wake={name:'wake'};
  const tools=orderedTools(env,catalog,wake);
  assert.ok(Object.isFrozen(tools));
  assert.throws(()=>tools.reverse(),TypeError);
  assert.throws(()=>tools.push(wake),TypeError);
  assert.equal(orderedTools(env,catalog,wake),tools);
  assert.deepEqual(tools.map(t=>t.name),['a','wake','z']);
  assert.deepEqual(catalog.tools.map(t=>t.name),['z','a']);
  assert.ok(!Object.isFrozen(catalog.tools));
});
