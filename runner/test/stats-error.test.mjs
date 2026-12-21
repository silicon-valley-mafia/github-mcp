import test from 'node:test';
import assert from 'node:assert/strict';
import { statsError } from '../redact.mjs';

test('nested stats hide shared token patterns and absolute paths before cutting', () => {
  const token = 'ghs_' + 'Z'.repeat(40);
  const result = statsError(Error(`open '/tmp/private folder/log' C:\\private\\log /home/private/file ${token}`));
  assert.doesNotMatch(result, /private|ghs_|ZZZZ/);
  assert.match(result, /redacted/);
  for (const n of [160, 200]) {
    const text = statsError(Error('x'.repeat(n - 10) + ' ' + token), n);
    assert.equal(text.length, n);
    assert.doesNotMatch(text, /ghs_/);
  }
  assert.equal(statsError('not available'), 'not available');
});
