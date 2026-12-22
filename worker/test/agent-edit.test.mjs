import { nextPage } from '../src/admin-next/page.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentValues, agentWire, agentOff } from '../admin-ui/src/pages/agent-edit.js';
import { normalizeProfile } from '../src/profiles.js';
import { startAdmin } from '../test-browser/click-all-server.mjs';

const id = 'ab0123456789abcd';
const base = normalizeProfile({
  tier:'read-write', label:'OAuth: Sample', calls_per_minute:13, oauth_idle_days:0,
  expires_at:'2027-01-01T04:05:06.789Z', repos:['o/a','o/b'], token_access:['main','reserve'],
  extra_tokens:['one','two'], workflow_writes:['o/a','o/b'], copy_needs_workflows:true,
  full_app:{max_risk:3,allow:['get-*'],deny:['delete-*'],tokens:true}
});
const row = {id,profile:base,oauth:true,row_rev:"a".repeat(64)};

test('classic rf() byte order, list spacing, numeric strings, exact expiry and history marker', () => {
  const draft = {...agentValues(row), label:'Name', deny_tools:' one, , two ',enabled:false};
  const profile = {
    full_app:'3 +get-* -delete-* tokens', label:'Name',tier:'read-write',enabled:false,
    calls_per_minute:'13',repos:['o/a','o/b'],write_branches:[],deny_paths:[],
    workflow_writes:'o/a, o/b',copy_needs_workflows:true,api_rules:[],extra_tokens:'one, two',
    token_choice:'auto',token_access:'main, reserve',listing:'',allow_tools:[],deny_tools:['one','two'],
    expires_at:'2027-01-01T04:05:06.789Z',oauth_idle_days:'off'
  };
  for (const at of [null,'2026-12-01T00:00:00Z']) {
    const classic = {id,profile,base,...(at?{from_history:at}:{}),page_build:'v2',expected_row_rev:row.row_rev};
    assert.equal(JSON.stringify(agentWire(row,draft,'v2',at)),JSON.stringify(classic));
  }
  assert.equal(base.label,'OAuth: Sample');
});

test('empty classic form fields and non-OAuth idle value', () => {
  const blank = {id,profile:normalizeProfile({})};
  const draft = {...agentValues(blank),oauth_idle_days:'off',full_app:'',token_access:' ',extra_tokens:'',workflow_writes:''};
  const body = agentWire(blank,draft,'build');
  assert.equal(JSON.stringify(body.profile),'{"full_app":"off","label":"","tier":"read-only","enabled":true,"calls_per_minute":null,"repos":[],"write_branches":[],"deny_paths":[],"workflow_writes":"off","copy_needs_workflows":false,"api_rules":[],"extra_tokens":"default","token_choice":"auto","token_access":"default","listing":"","allow_tools":[],"deny_tools":[],"expires_at":null,"oauth_idle_days":null}');
});

test('bulk only switches off; refuses duplicates, disabled rows and 51', () => {
  const rows = Array.from({length:50},(_,i)=>({...row,id:i.toString(16).padStart(16,'0')}));
  const bodies = agentOff(rows,'v2');
  assert.equal(bodies.length,50);
  for (const body of bodies) assert.deepEqual(normalizeProfile(body.profile),{...base,enabled:false});
  for (const bad of [[],[row,row],[...rows,row],[{...row,profile:{...base,enabled:false}}]]) assert.throws(()=>agentOff(bad,'v2'));
});

test('shell escapes build text inside a quoted attribute', async () => {
  const html = await nextPage(true,'both','nonce',`a"<&>'`).text();
  assert.ok(html.includes('data-build="a&quot;&lt;&amp;&gt;&#39;"'));
});

test('review requires login, returns shared risk warnings and never seeds or saves', async t => {
  const server = await startAdmin({listen:false});
  t.after(()=>server.close());
  const path = '/admin/next-data/agent-review';
  const send = (url,init)=>server.handle(new Request(server.base+url,init));
  const headers = {'x-admin':'1','content-type':'application/json'};
  const post = (url,data)=>send(url,{method:'POST',headers,body:JSON.stringify(data)});
  assert.equal((await post(path,{})).status,401);
  const login = await post('/admin/login',{passcode:server.passcode,password:server.password});
  headers.cookie = login.headers.get('set-cookie').split(';')[0];
  for (const [type,body] of [['text/plain','not json'],['application/json','{'],['application/json','null'],['application/json','[]']]) {
    const response = await send(path,{method:'POST',headers:{...headers,'content-type':type},body});
    assert.equal(response.status,400,body);
  }
  const original = server.m.get('profiles');
  const {defaults} = await (await send(path,{headers})).json();
  const fresh = {id,profile:defaults};
  const body = agentWire(fresh,{...agentValues(fresh),tier:'full',full_app:'5'},'test');
  const result = await (await post(path,body)).json();
  assert.equal(result.stored,false);
  assert.equal(result.after.tier,'full');
  assert.ok(result.assessment.items.some(item=>item.level==='danger'));
  assert.equal(server.m.get('profiles'),original);
});
