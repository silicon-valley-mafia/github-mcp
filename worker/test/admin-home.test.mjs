import test from 'node:test';
import assert from 'node:assert/strict';
import { startAdmin, CANARY } from '../test-browser/click-all-server.mjs';
import { seedQuota } from '../test-browser/home-fixture.mjs';

async function setup(t) {
  const server = await startAdmin({listen:false});
  t.after(() => server.close());
  const headers = {'x-admin':'1','content-type':'application/json'};
  const send = (path, body) => server.handle(new Request(server.base + '/admin/' + path,
    body ? {headers,method:'POST',body:JSON.stringify(body)} : {headers}));
  async function login() {
    const r = await send('login',{passcode:server.passcode,password:server.password});
    assert.equal(r.status,200);
    headers.cookie = r.headers.get('set-cookie').split(';')[0];
    return headers.cookie;
  }
  async function api(path,body) {
    const res = await send('api/'+path,body);
    assert.equal(res.status,200,path);
    return res.json();
  }
  return {server,headers,send,login,api};
}

test('Home: 401 without session, 404 with admin disabled', async t => {
  const {server,send} = await setup(t);
  for (const path of ['home','quota','session']) assert.equal((await send('api/'+path)).status,401);
  server.m.delete('admin');
  for (const path of ['home','quota','session']) assert.equal((await send('api/'+path)).status,404);
});

test('Home: durable first view, ten clean events, zero outbound fetches or KV writes', async t => {
  const {server,login,api} = await setup(t);
  await login();
  await seedQuota(server.env);
  const admin = JSON.parse(server.m.get('admin'));
  admin.log = Array.from({length:12},(_,i) => ({at:new Date().toISOString(),what:'change '+i,id:'internal'}));
  server.m.set('admin',JSON.stringify(admin));
  const kv = server.env.STATE;
  const reads = t.mock.method(kv,'get');
  const writes = t.mock.method(kv,'put');
  const deletes = t.mock.method(kv,'delete');
  const before = server.outbound.length;
  const result = await api('home');
  const keys = reads.mock.calls.map(c => c.arguments[0]);
  console.log('Home KV reads',keys.length,keys,'outbound fetches',server.outbound.length-before);
  assert.equal(server.outbound.length,before);
  assert.equal(writes.mock.callCount()+deletes.mock.callCount(),0);
  assert.ok(keys.length > 0 && keys.length <= 10);
  assert.deepEqual(result.tiles.map(t => t.label),['Runner','Agents','GitHub access','App commands']);
  assert.equal(result.recent.length,10);
  assert.deepEqual(result.recent.map(e => e.what),admin.log.slice(0,10).map(e => e.what));
  assert.ok(result.alerts.length && result.alerts.every(a => a.action && a.target.startsWith('/admin')));
  assert.equal(result.cloudflare.rows[0].used,91000);
  assert.equal(result.cloudflare.rows[0].percent,91);
  assert.ok(result.cloudflare.rows[0].projected >= 91000);
  assert.equal(result.cloudflare.saver,true);
  assert.deepEqual((await api('quota')).cloudflare,result.cloudflare);
  for (const value of Object.values(CANARY)) assert.ok(!JSON.stringify(result).includes(value));
});

test('Stop again catches a new agent; Resume intersects ticks with remembered agents', async t => {
  const {server,login,api,send} = await setup(t);
  await login();
  const stop = {action:'stop',confirm:'stop'};
  server.m.set('full_app_cfg',JSON.stringify({on:true,app:'example'}));
  const {stopped} = await api('stop',stop);
  assert.ok(stopped.length >= 2);
  assert.equal(JSON.parse(server.m.get('full_app_cfg')).on,true);
  assert.equal((await send('api/stop',stop)).status,409);
  server.env.MCP_KEY += ',new-fixture-agent';
  await api('stop-scope',{commands:true,code:true});
  const again = await api('stop',{...stop,again:true});
  assert.equal(again.stopped.length,1);
  assert.equal(server.stored().code_guard.lock,true);
  assert.equal(JSON.parse(server.m.get('full_app_cfg')).on,false);
  assert.deepEqual(new Set((await api('home')).paused.ids),new Set([...stopped,...again.stopped]));
  assert.equal((await send('api/stop',{action:'resume',ids:null})).status,400);
  const result = await api('stop',{action:'resume',ids:[stopped[0],'not-remembered']});
  assert.deepEqual(result.resumed,[stopped[0]]);
  const data = server.stored();
  assert.equal(data.paused,undefined);
  assert.equal(data.connections[stopped[0]].enabled,true);
  for (const id of [...stopped.slice(1),...again.stopped]) assert.equal(data.connections[id].enabled,false);
  assert.equal(data.code_guard.lock,true);
});

test('Session: configured renewal and revocation of two logins', async t => {
  const {login,api,send,headers} = await setup(t);
  const other = await login();
  await login();
  assert.equal((await api('session')).minutes,60);
  for (const minutes of [4,481]) assert.equal((await send('api/session',{action:'length',minutes})).status,400);
  for (const minutes of [5,480]) {
    await api('session',{action:'length',minutes});
    const renewed = await api('session',{action:'stay'});
    assert.equal(renewed.exp-renewed.now,minutes*60000);
  }
  await api('session',{action:'everywhere'});
  assert.equal((await send('api/session')).status,401);
  headers.cookie = other;
  assert.equal((await send('api/session')).status,401);
});

for (const [route,body,key,value] of [
  ['stop-scope',{commands:true,code:false},'admin_stop_commands','on'],
  ['session',{action:'length',minutes:45},'admin_session_minutes','45']
]) {
  test(`${route}: KV saved but runtime publication failed returns 503 with saved:true`, async t => {
    const {server,login,send} = await setup(t);
    await login();
    await seedQuota(server.env);
    const guard = server.env.AUTH_GUARD;
    const original = guard.get;
    let failed = 0;
    guard.get = name => {
      const target = original(name);
      if (name !== 'cron-state-v1') return target;
      return {fetch:async (url,init) => {
        const msg = JSON.parse(init.body);
        if (msg.op === 'cron_write' && msg.key === 'runtime_settings') {
          failed++;
          return Response.json({ok:false},{status:503});
        }
        return target.fetch(url,init);
      }};
    };
    const response = await send('api/'+route,body);
    assert.equal(failed,1);
    assert.equal(response.status,503);
    const result = await response.json();
    assert.equal(result.saved,true);
    assert.match(result.error,/publishing runtime settings failed/);
    assert.equal(JSON.parse(server.m.get('settings')).values[key],value);
  });
}
