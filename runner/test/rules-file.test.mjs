import test from 'node:test';
import assert from 'node:assert/strict';
import {SCHEMA,parseRules,exportRules,diffRules,MAX_BYTES} from '../rules-file.mjs';
import {decide} from '../local-rules.mjs';
import {normalizeProfile,checkCall,filterTools} from '../../worker/src/profiles.js';
const id='abcdef0123456789',other='1234567890abcdef';
const file=(row={},extra={})=>JSON.stringify({schema:SCHEMA,default_tier:'read-only',connections:{[id]:row},...extra},null,2);
const parse=row=>parseRules(file(row),{local:true});
const call=(name,args={})=>({method:'tools/call',params:{name,arguments:args}});

test('rules: closed schema, required tier, valid IDs and no silent repairs',()=>{
  assert.deepEqual(parse({}).connections[id],normalizeProfile());
  for(const extra of [{default_tier:undefined},{schema:2},{paused:true},{connections:[]},{connections:{wrong:{}}},
    {connections:{[id]:{},[id.toUpperCase()]:{}}},{connections:{[id]:null}}])assert.throws(()=>parseRules(file({},extra)),/line/);
  for(const row of [{grant:{}},{tier:'admin'},{enabled:1},{expires_at:'never'},{deny_paths:'secret'},
    {allow_tools:['']},{calls_per_minute:0},{workflow_writes:['invalid']},{full_app:{max_risk:6}},
    {extra_tokens:{name:'bad'}},{token_access:['main'],token_choice:'reserve'},{listing:'compact'},
    {oauth_idle_days:2},{full_app:{max_risk:1}}])assert.throws(()=>parse(row),/line/);
  assert.throws(()=>parseRules(file().replace('"schema":','"schema":0,"schema":')),/duplicate/);
  assert.throws(()=>parseRules(' '.repeat(MAX_BYTES+1)),/256 KiB/);
  assert.throws(()=>parseRules('not json'),/invalid JSON/);
  assert.throws(()=>parseRules(file({}, {connections:{local:{}}})),/16-hex/);
});
test('rules: credential-shaped text refused everywhere without echo',()=>{
  const secret='ghp_'+'a'.repeat(36);
  for(const s of [file({note:secret}),file({label:secret}),file({deny_paths:[secret]}),file({},{note:secret})])
    assert.throws(()=>parseRules(s),e=>e.message.includes('credential')&&!e.message.includes(secret));
});
test('rules: stable clean export round-trips every normalized stored connection',()=>{
  const stored={seeded:'2026-01-01',paused:true,oauth:{omit:'private'},history:['private'],connections:{
    [id]:{tier:'full',enabled:false,allow_tools:'server_info, list_files',label:'probe',repos:['owner/*'],
      token_access:['main','build'],token_choice:'user',extra_tokens:['build'],workflow_writes:['owner/repo'],
      oauth_idle_days:7,listing:'compact',copy_needs_workflows:true,full_app:{max_risk:3,allow:[],deny:['delete-*']},history:['private']},
    [other]:{calls_per_minute:5,api_rules:['GET *'],deny_paths:['private/**'],write_branches:['dev'],expires_at:'2030-01-01T00:00:00Z'}
  }};
  const bytes=exportRules(stored,'read-write'),doc=parseRules(bytes);
  assert.ok(!bytes.includes('"private"'));assert.ok(bytes.endsWith('\n'));
  for(const [key,row] of Object.entries(stored.connections))assert.deepEqual(doc.connections[key],normalizeProfile(row,'read-write'));
  assert.equal(exportRules(doc),bytes);
  assert.equal(exportRules({connections:Object.fromEntries(Object.entries(stored.connections).reverse())},'read-write'),bytes);
});
test('rules: mixed changes and deletion compare against effective default',()=>{
  const a=parse({tier:'read-only'}),b=parse({tier:'full',repos:['o/r']});
  const d=diffRules(a,b);assert.equal(d.widenings[0].id,id);assert.equal(d.narrowings[0].id,id);
  const empty=parseRules(file({},{connections:{}}));
  assert.equal(diffRules(parse({enabled:false}),empty).widenings[0].id,id);
  assert.equal(diffRules(empty,parseRules(file({},{connections:{},default_tier:'full'}))).widenings[0].id,'default_tier');
  assert.deepEqual(diffRules(a,a),{widenings:[],narrowings:[]});
});
test('rules: shared decisions, filtering, rate, token and connection scope',()=>{
  const doc=parse({tier:'read-write',repos:['owner/repo'],deny_tools:['server_info'],token_access:['main'],token_choice:'user'});
  const conn='http:'+id,p=doc.connections[id];
  for(const m of [call('server_info'),call('list_files',{owner:'other',repo:'repo'}),call('commit_files',{owner:'owner',repo:'repo',branch:'dev'})]) {
    const v=checkCall(p,m.params.name,m.params.arguments);assert.equal(decide(doc,conn,m).code,v.code);
  }
  const tools=[{name:'server_info'},{name:'list_files'}];
  assert.deepEqual(decide(doc,conn,{method:'tools/list'}).filter(tools),filterTools(p,tools));
  const h=decide(doc,conn,call('list_files',{owner:'owner',repo:'repo'})).headers;
  assert.equal(h['x-mcp-conn'],id);assert.equal(h['x-mcp-token-pin'],'user');assert.equal(h['x-mcp-token-access'],'main');
  assert.equal(decide(doc,'http:'+other,call('commit_files')).code,'tier_too_low');
  const rate=parse({calls_per_minute:1});assert.ok(decide(rate,conn,call('server_info')).headers);
  assert.equal(decide(rate,conn,call('server_info')).code,'rate_limited');
});
