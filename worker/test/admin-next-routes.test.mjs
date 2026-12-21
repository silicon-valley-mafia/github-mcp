import test from 'node:test';
import assert from 'node:assert/strict';
import { startAdmin } from '../test-browser/click-all-server.mjs';
import { assets } from '../src/admin-next/assets.gen.js';
import { cachedQuota } from '../src/cf-quota.js';

test('admin-next Worker HTTP contract and in-memory quota expiry', async t => {
  const server = await startAdmin({ listen: false });
  t.after(() => server.close());
  const page = '/admin/next';
  const data = '/admin/next-data/quota';
  const paths = assets.map(({name, hash}) => '/admin/assets/' + name.replace('.', `.${hash}.`));
  const send = (path, init) => server.handle(new Request(server.base + path, init));
  const enabled = server.m.get('admin');
  assert.ok(enabled);
  server.m.delete('admin');
  for (const path of [page, page + '/home', data, ...paths]) assert.equal((await send(path)).status, 404, path);
  server.m.set('admin', enabled);

  const login = await send(page + '/agents');
  assert.equal(login.status, 200);
  assert.match(await login.text(), /<form method="post"/);
  assert.equal((await send(data)).status, 401);
  assert.equal((await send('/admin/assets/app.unknown.js')).status, 404);
  for (const path of paths) {
    const res = await send(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
  const signed = await send('/admin/login', {
    method: 'POST',
    headers: {'x-admin':'1','content-type':'application/json'},
    body: JSON.stringify({passcode:server.passcode,password:server.password}),
  });
  assert.equal(signed.status, 200);
  const headers = {cookie:signed.headers.get('set-cookie').split(';')[0]};
  const shell = await send(page + '/more/components', {headers});
  assert.equal(shell.status, 200);
  assert.doesNotMatch(await shell.text(), /<form/);
  assert.equal(cachedQuota({}), null);
  const requests = server.outbound.length;
  assert.deepEqual(await (await send(data, {headers})).json(), {cloudflare:null});
  assert.equal(server.outbound.length, requests);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const status = await send('/admin/api/status', {headers});
  assert.equal(status.status, 200);
  assert.ok((await status.json()).cloudflare?.rows.length);
  assert.ok((await (await send(data, {headers})).json()).cloudflare?.rows.length);
  now += 300000;
  const after = server.outbound.length;
  assert.deepEqual(await (await send(data, {headers})).json(), {cloudflare:null});
  assert.equal(server.outbound.length, after);
});
