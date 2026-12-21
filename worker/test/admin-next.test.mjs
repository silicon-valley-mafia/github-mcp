import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { request } from '../admin-ui/src/core/api.js';
import { preference } from '../admin-ui/src/core/store.js';
import { routes, route } from '../admin-ui/src/core/router.js';
import { nextPage, nextAsset } from '../src/admin-next/page.js';
import { assets } from '../src/admin-next/assets.gen.js';

test('deep links use known sections only', () => {
  for (const [id, label] of routes()) assert.equal(route(`/admin/next/${id}/`)[1], label);
  for (const path of ['/admin/next', '/admin/next/__proto__']) assert.equal(route(path)[0], 'home');
});
test('theme preference defaults to system', () => {
  for (const key of ['light', 'dark', 'system']) assert.equal(preference(key), key);
  assert.equal(preference('invalid'), 'system');
});
test('client uses the existing JSON login contract; errors do not echo responses', async () => {
  const data = { passcode: 'fixture' };
  assert.deepEqual(await request('/admin/login', data, async (path, opts) => {
    assert.equal(path, '/admin/login');
    assert.equal(opts.credentials, 'same-origin');
    assert.equal(opts.headers['x-admin'], '1');
    assert.equal(opts.headers['content-type'], 'application/json');
    assert.equal(opts.method, 'POST');
    assert.deepEqual(JSON.parse(opts.body), data);
    return Response.json({ ok: true });
  }), { ok: true });
  await assert.rejects(request('/admin/api/status', undefined, async (_, opts) => {
    assert.equal(opts.body, undefined);
    return new Response('fixture', { status: 401 });
  }), { message: '401' });
});
test('next HTML, CSP and immutable asset budgets', async () => {
  for (const signed of [false, true]) {
    const nonce = 'a'.repeat(32);
    const response = nextPage(signed, 'both', nonce);
    const html = await response.text();
    const csp = response.headers.get('content-security-policy');
    for (const type of ['script', 'style']) assert.ok(csp.includes(`${type}-src 'nonce-${nonce}';`));
    assert.doesNotMatch(csp, /unsafe-/);
    assert.doesNotMatch(html, /\sstyle=/);
    assert.equal(html.includes('type="password"'), !signed);
    console.log(signed ? 'shell' : 'login', Buffer.byteLength(html), 'bytes');
    assert.ok(Buffer.byteLength(html) <= (signed ? 3000 : 4000));
    for (const asset of assets) {
      const url = '/admin/assets/' + asset.name.replace('.', `.${asset.hash}.`);
      assert.equal(html.includes(url), signed || ['app.js','app.css'].includes(asset.name));
      const res = nextAsset(url);
      assert.match(res.headers.get('cache-control'), /immutable/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(createHash('sha256').update(await res.text()).digest('hex').slice(0,20), asset.hash);
    }
  }
  assert.equal(nextAsset('/admin/assets/app.old.js'), null);
  for (const { name, body } of assets) {
    const gz = gzipSync(body).length;
    console.log(name, Buffer.byteLength(body), 'bytes;', gz, 'gzip bytes');
    assert.ok(name.endsWith('.js') ? gz <= 15000 && Buffer.byteLength(body) <= 45000 : Buffer.byteLength(body) <= 10000, name);
  }
});
