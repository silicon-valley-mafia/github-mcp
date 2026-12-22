import test from 'node:test';
import assert from 'node:assert/strict';
import { extraAdmin, EXTRA_KV, openToken } from '../src/extra-tokens.js';

const original = 'synthetic_old_' + 'a'.repeat(24);
const replacement = 'synthetic_new_' + 'b'.repeat(24);
const change = { action:'replace', name:'spare', token:replacement };
const github = (login, status = 200) => async (url, init) => {
  assert.equal(url, 'https://api.github.com/user');
  assert.equal(init.method || 'GET', 'GET');
  const updating = init.headers.authorization === 'Bearer ' + replacement;
  return Response.json({login}, {status, headers:{'github-authentication-token-expiration':updating ? '2030-01-01' : '2029-01-01'}});
};
async function fixture() {
  const writes = [];
  const env = { RUNNER_KEY:'isolated test encryption key', STATE:{
    get:async key => { assert.equal(key, EXTRA_KV); return writes.length ? JSON.parse(writes.at(-1)) : null; },
    put:async (key, value) => { assert.equal(key, EXTRA_KV); writes.push(value); }
  }};
  const run = (body, fetchImpl = github('Friend')) => extraAdmin(env, body, {fetchImpl,primaryLogin:'owner'});
  assert.ok((await run({action:'add',name:'spare',token:original,use:'read',scope:'demo/*',prefer:'this'})).ok);
  assert.ok((await run({action:'rules',rules:'demo/* = spare only',known:['spare']})).ok);
  return {env,run,writes};
}

test('replace: one token-store write, same identity, policy and routing', async () => {
  const {env,run,writes} = await fixture();
  const before = JSON.parse(writes.at(-1));
  const count = writes.length;
  const result = await run({...change, use:'full', scope:'', prefer:'mine'}, github('friend'));
  assert.deepEqual(result, {ok:true,replaced:{name:'spare',account:'friend',expires:'2030-01-01'}});
  assert.equal(writes.length, count + 1);
  const after = JSON.parse(writes.at(-1));
  assert.equal(after.version, before.version + 1);
  assert.equal(after.tokens.length, 1);
  const token = after.tokens[0];
  assert.equal(token.hint,replacement.slice(-4));
  assert.ok(await openToken(env.RUNNER_KEY, token) === replacement);
  for (const field of ['name','added_at','scope','use','prefer']) assert.deepEqual(token[field],before.tokens[0][field]);
  for (const field of ['groups','internal_token','repo_rules','repo_rules_raw','prefer_default']) assert.deepEqual(after[field],before[field]);
  assert.ok(!writes.at(-1).includes(replacement));
});

test('replace: refusal never writes or destroys the previous value', async () => {
  const {env,run,writes} = await fixture();
  const count = writes.length;
  for (const fetchImpl of [github('friend',401), github('other'), github('owner'), github(null), async () => { throw new Error(replacement); }]) {
    const result = await run(change, fetchImpl);
    assert.equal(result.status,400);
    assert.ok(result.error && !JSON.stringify(result).includes(replacement));
  }
  assert.equal((await run({...change, token:'short'})).status,400);
  assert.equal((await run({...change,name:'absent'})).status,404);
  assert.equal((await run({...change,action:'add'})).status,409);
  assert.equal(writes.length,count);
  assert.ok(await openToken(env.RUNNER_KEY, JSON.parse(writes.at(-1)).tokens[0]) === original);
});

test('replace HTTP: safe reply, audit and failure statuses with stubbed GitHub', async t => {
  const { startAdmin } = await import('../test-browser/click-all-server.mjs');
  const server = await startAdmin({listen:false});
  t.after(() => server.close());
  const headers = {'x-admin':'1','content-type':'application/json'};
  const post = (body, path = '/admin/api/tokens') => server.handle(new Request(server.base + path, {method:'POST',headers,body:JSON.stringify(body)}));
  const signed = await post({passcode:server.passcode,password:server.password}, '/admin/login');
  assert.equal(signed.status,200);
  headers.cookie = signed.headers.get('set-cookie').split(';')[0];
  const name = 'rotationtest';
  assert.equal((await post({action:'add',name,token:original,prefer:'default'})).status,200);
  const before = server.m.get(EXTRA_KV);
  assert.equal((await post({...change,name:'missingrotation'})).status,404);
  assert.equal((await post({...change,name,token:'invalid'})).status,400);
  assert.equal((await post({...change,name,action:'add'})).status,409);
  assert.equal(server.m.get(EXTRA_KV),before);
  const response = await post({...change,name});
  assert.equal(response.status,200);
  const reply = await response.text();
  const audit = JSON.stringify(JSON.parse(server.m.get('admin')).log);
  assert.ok(audit.includes('replaced token') && audit.includes(name));
  for (const secret of [original,replacement]) assert.ok(!reply.includes(secret) && !audit.includes(secret));
  assert.ok(!reply.includes('hint') && !reply.includes('enc"'));
});
