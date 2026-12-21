import test from 'node:test';
import assert from 'node:assert/strict';
import {scrubEvent} from '../src/admin-events.js';
import {uploadResponse} from '../src/index.js';
import {authorizeSlot, AuthGuard} from '../src/auth-guard.js';

test('event and admin text: remove MCP credentials and tunnel hosts, preserve ordinary diagnostics',()=>{
  const values=['gma.','gmr.','gmc.','gmq.','gmk.','key=','X-Runner-Key: ','x-mcp-key:'];
  for(const prefix of values) {
    const clean=scrubEvent(`offline ${prefix}fixture_PRIVATE.abcdefghijk-1234567 retry`);
    assert.doesNotMatch(clean,/PRIVATE|abcdef/);
    assert.match(clean,/offline .* retry/);
  }
  for (const host of ['one.trycloudflare.com','a-b.trycloudflare.com','one.ngrok-free.app','one.eu.devtunnels.ms','one.loca.lt']) {
    assert.doesNotMatch(scrubEvent(`offline ${host}/internal`),/one|internal|trycloudflare/);
  }
  assert.equal(scrubEvent('GitHub returned HTTP 503'),'GitHub returned HTTP 503');
});

test('upload: successful bytes only; errors and redirects cannot supply caller text or response headers',async()=>{
  const body='{"test":"<b>private detail</b>"}\n';
  const reasons={302:'unavailable',400:'bad_request',404:'bad_id',409:'conflict',410:'expired',413:'too_large',500:'unavailable'};
  for (const status of [200,201,...Object.keys(reasons).map(Number)]) {
    const result=uploadResponse(new Response(body,{status,headers:{'content-type':'text/html',location:'https://test.invalid/'}}));
    assert.equal(result.headers.get('content-type'),'application/json');
    assert.equal(result.headers.get('x-content-type-options'),'nosniff');
    assert.equal(result.headers.get('cache-control'),'no-store');
    assert.equal(result.headers.has('location'),false);
    assert.equal(result.status,status===302?502:status);
    if (status<300) assert.equal(await result.text(),body);
    else assert.deepEqual(await result.json(),{status:result.status,reason:reasons[status],error:status===413?'Upload too large':status>=500?'Upload service unavailable':'Upload refused'});
  }
});

test('authorization guard: rolling expiry at 10 minutes and distinct addresses',()=>{
  const scope={};
  for(let i=0;i<60;i++) assert.equal(authorizeSlot(scope,'a',100),true);
  assert.equal(authorizeSlot(scope,'a',600099),false);
  assert.equal(authorizeSlot(scope,'b',600099),true);
  assert.equal(authorizeSlot(scope,'a',600100),true);
});

test('Durable Object: known digest bypasses full address window, not a parsed-only digest',async()=>{
  const digest='a'.repeat(64), other='b'.repeat(64);
  const data={approved:[{digest,at:Date.now()}],known:[{digest:other,at:Date.now()}]};
  const guard=Object.create(AuthGuard.prototype);
  guard.ensureSeed=async()=>{};
  guard.store={get:async()=>structuredClone(data)};
  const get=async digest=>{
    const request=new Request('https://guard.invalid/',{method:'POST',body:JSON.stringify({op:'authorize_get',caller:'a',digest})});
    const result=await guard.fetch(request);
    return (await result.json()).ok;
  };
  for(let i=0;i<60;i++) assert.equal(await get(other),true);
  assert.equal(await get(other),false);
  assert.equal(await get(digest),true);
});
