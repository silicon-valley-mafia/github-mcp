import test from 'node:test';
import assert from 'node:assert/strict';
import {parseRules,exportRules,SCHEMA,SCHEMA2} from '../src/rules-doc.js';
import {compose,evaluate,visibleTools,localDecision} from '../src/rules-compose.js';
import {filterTools,checkCall} from '../src/profiles.js';
import {rulesPreview} from '../src/rules-preview.js';
import {sha256hex} from '../src/admin.js';
import worker,{_resetMemory,_resetSettings} from '../src/index.js';
const id='abcdef0123456789';
const text=(row={},extra={})=>JSON.stringify({schema:SCHEMA2,default_tier:'full',connections:{[id]:row},...extra});
const src=(name,row,extra)=>({name,doc:parseRules(text(row,extra))});
const tools=['server_info','list_files','commit_files','delete_file'].map(name=>({name}));
const names=v=>visibleTools(v,tools,0).map(t=>t.name);

test('rules: token pins constrain calls regardless of source order',()=>{
  const user=src('admin',{token_choice:'user'}),reserve=src('repo',{token_choice:'reserve'});
  const auto=src('file',{token_choice:'auto'}),silent=src('file',{});
  const decide=(sources,rate=()=>true)=>localDecision(sources,id,{method:'tools/call',params:{name:'server_info'}},{},0,rate);
  for(const sources of [[user,reserve],[reserve,user]]) {
    const refusal={code:'token_conflict',source:sources[1].name};
    assert.deepEqual(evaluate(compose(sources,id),'server_info',{},0),refusal);
    assert.deepEqual(decide(sources,()=>assert.fail('conflict consumed quota')),refusal);
  }
  for(const sources of [[auto,reserve],[reserve,auto],[silent,reserve],[reserve,reserve],
    [auto,src('repo',{},{all:{token_choice:'reserve'}})]])
    assert.equal(decide(sources).headers['x-mcp-token-pin'],'reserve');
  assert.equal(decide([auto,silent]).headers['x-mcp-token-pin'],'auto');
  assert.equal(decide([auto,user]).headers['x-mcp-token-pin'],'user');
});

test('rules: v1 wire compatibility, explicit defaults and sparse v2 round trip',()=>{
  const a=parseRules(text({enabled:true},{schema:SCHEMA}));
  assert.deepEqual(a.set[id],['enabled']);assert.ok(!JSON.stringify(a).includes('"set"'));
  assert.throws(()=>parseRules(text({},{schema:SCHEMA,all:{}})));
  assert.throws(()=>parseRules(text({},{all:{grant:true}})));
  const doc=parseRules(text({enabled:true,deny_tools:[]},{all:{tier:'read-only'}}));
  const copy=parseRules(exportRules(doc,'full',{sparse:true}));
  assert.deepEqual(copy.set,doc.set);assert.deepEqual(copy.all,doc.all);assert.deepEqual(copy.connections,doc.connections);
});
test('rules: generated single-source parity, monotone lists and calls, order and missing-source safety',()=>{
  for(const tier of ['full','read-only','read-write'])for(const enabled of [true,false])for(const deny_tools of [[],['server_info']]) {
    const a=src('admin',{tier,enabled,deny_tools}),b=src('repo',{allow_tools:['server_info','list_files']});
    const p=a.doc.connections[id],one=compose([a],id),both=compose([a,b],id),reverse=compose([b,a],id);
    assert.deepEqual(names(one),filterTools(p,tools,0).map(t=>t.name));
    assert.deepEqual(names(both),names(reverse));assert.ok(names(both).every(n=>names(one).includes(n)));
    for(const {name} of tools) {
      const args={owner:'example',repo:'project',branch:'dev'};
      const ok=v=>!!evaluate(v,name,args,0).ok;
      assert.equal(ok(one),checkCall(p,name,args,0).ok);assert.equal(ok(both),ok(reverse));
      assert.ok(!ok(both)||ok(one));assert.equal(ok(compose([a,{name:'file'}],id)),false);
    }
  }
});
test('rules: caps, names, limits, controls and server grants cannot lift machine file',()=>{
  const a=src('admin',{tier:'full',calls_per_minute:20,token_access:['main','reserve'],deny_paths:['a']});
  const f=src('file',{calls_per_minute:5,token_access:['reserve'],deny_paths:['b']},{all:{tier:'read-only'}});
  const view=compose([a,f],id,{grant:{tier:'full'}});
  assert.equal(view.calls_per_minute,5);assert.equal(view.token_access,'reserve');assert.equal(view.readOnly,true);
  assert.deepEqual(new Set(view.deny_paths),new Set(['a','b']));assert.equal(evaluate(view,'commit_files',{},0).source,'file');
  assert.equal(compose([f],'unlisted').tier,'read-only');assert.deepEqual(names(compose([a],id,{stopped:true})),[]);
  const deny=n=>src(n,{enabled:false});assert.equal(evaluate(compose([deny('repo'),deny('file')],id),'server_info',{},0).source,'repo');
});

test('rules: preview is dark by default, session protected and never writes profiles',async()=>{
  _resetMemory();_resetSettings();
  const stored={version:1,connections:{[id]:{tier:'full'}}},db=new Map([['profiles',JSON.stringify(stored)]]);
  let writes=0;
  const env={MCP_KEY:'fixture-client-key-only',RUNNER_KEY:'fixture-runner-key-only',GH_REPO:'o/repo',MCP_GH_PAT:'fixture',ADMIN_MASTER_PASSWORD:'fixture-password-long-enough',AUDIT:'off',PROFILE_SNAPSHOTS:'off',
    STATE:{async get(k,t){return !db.has(k)?null:t==='json'?JSON.parse(db.get(k)):db.get(k);},async put(k,v){if(k==='profiles')writes++;db.set(k,v);},async delete(k){db.delete(k);}}};
  const call=(path,b,headers={})=>worker.fetch(new Request('https://x.workers.dev/admin'+path,{method:b?'POST':'GET',headers:{'content-type':'application/json','x-admin':'1',...headers},body:b?JSON.stringify(b):undefined}),env,{waitUntil(){}});
  const salt='00112233445566778899aabbccddeeff',passcode='preview-passcode-123456';
  await call('/control',{action:'enable',pass_hash:await sha256hex(salt+passcode),salt},{'x-runner-key':env.RUNNER_KEY});
  const login=await call('/login',{passcode,password:env.ADMIN_MASTER_PASSWORD});
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const page=async()=> (await (await call('',null,{cookie})).text()).replace(/nonce="[a-f0-9]+"/g,'nonce=""');
  const off=await page();assert.ok(!off.includes('Rule sources (preview)'));env.RULES_PREVIEW='off';assert.ok(off===await page());
  const route='/api/rules_preview',body={document:text({tier:'read-only'}),tool:'commit_files'};
  assert.equal((await call(route,body,{cookie})).status,404);
  const before=db.get('profiles'),n=writes;env.RULES_PREVIEW='on';
  assert.ok((await page()).includes('Rule sources (preview)'));assert.equal((await call(route,body)).status,401);
  const r=await call(route,body,{cookie});assert.equal(r.status,200);const data=await r.json();
  assert.deepEqual(data,rulesPreview(stored,env,body));assert.equal(data.rows[0].tier,'read-only');
  assert.equal((await call(route,{document:'{'},{cookie})).status,400);
  assert.equal(db.get('profiles'),before);assert.equal(writes,n);
});
