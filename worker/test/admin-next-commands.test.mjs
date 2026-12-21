import test from 'node:test';
import assert from 'node:assert/strict';
import { countBody, findBody } from '../admin-ui/src/pages/commands.js';
import { assets } from '../src/admin-next/assets.gen.js';

test('read-only catalog requests preserve classic strings and exclude execution fields', () => {
  for (const policy of ['off','1','2','3 +perm:issues -delete-*','4','5 tokens']) {
    assert.deepEqual(countBody(policy),{action:'count',full_app:policy});
  }
  const fields = {find:' /repos ',permission:'issues',kind:'R',max_risk:'3'};
  assert.equal(JSON.stringify(findBody({...fields,action:'run',params:{}})),
    JSON.stringify({action:'find',...fields,limit:150}));
});

test('admin build includes shell and separately hashed section scripts', () => {
  for (const name of ['app.js','agents.js','keys.js','commands.js']) {
    const asset = assets.find(item => item.name === name);
    assert.equal(asset?.type,'text/javascript',name);
    assert.match(asset.hash,/^[a-f0-9]{20}$/);
  }
});
