import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import worker from '../src/index.js';
import {AuthGuard,grantCommand} from '../src/auth-guard.js';
import {_resetOAuth} from '../src/oauth.js';
import {readCron,writeCron,markDeferred,deferredScan} from '../src/cron-state.js';
import {registerDeferred} from '../src/oauth.js';
import {writerScope} from '../src/policy-writer.js';

function setup() {
  const kv=new Map(),db=new Map(),puts=[];
  let lists=0;
  const env={STATE:{get:async(k,t)=>!kv.has(k)?null:t==='json'?JSON.parse(kv.get(k)):kv.get(k),
    put:async(k,v)=>{puts.push(k);kv.set(k,v);},delete:async k=>kv.delete(k),
    list:async({prefix})=>{lists++;return {keys:[...kv.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true};}}};
  env.AUTH_GUARD={idFromName:n=>n,get:id=>({fetch:async(url,init)=>{
    const storage={get:async k=>structuredClone(db.get(id+k)),put:async(k,v)=>{db.set(id+k,structuredClone(v));},delete:async k=>db.delete(id+k),list:async()=>new Map()};
    // Cold instance per call: only durable state crosses requests.
    return new AuthGuard({storage,blockConcurrencyWhile:fn=>fn()},env).fetch(new Request(url,init));
  }})};
  return {env,kv,db,puts,lists:()=>lists};
}

test('cron timestamps are durable; unchanged payloads and repo markers do not rewrite KV',async()=>{
  const {env,puts,kv}=setup();
  for(const key of ['rerun_dropped','schedule_watch:list','schedule_watch:repo:o/r','schedule_watch:crons:o/r','schedule_watch:wf:o/r:a.yml']) {
    for(let i=0;i<144;i++) {
      const prev=await readCron(env,key);
      await writeCron(env,key,{checked_at:i,at:i,list:['o/r']},prev);
    }
    assert.equal((await readCron(env,key)).at,143);
  }
  assert.deepEqual(puts,['rerun_dropped','schedule_watch:list']);
  assert.deepEqual(JSON.parse(kv.get('schedule_watch:list')),{list:['o/r']});
  await writeCron(env,'schedule_watch:list',{at:144,list:[]},await readCron(env,'schedule_watch:list'));
  assert.equal(puts.length,3);
});

test('288 quiet writer ticks need one repair list; a concurrent notification survives acknowledgement',async()=>{
  const s=setup(),env=writerScope(s.env,()=>{});
  for(let i=0;i<288;i++)await registerDeferred(env);
  assert.equal(s.lists(),1);
  await markDeferred(env);
  const scan=await deferredScan(env);
  await markDeferred(env);await scan.ack(false);
  await registerDeferred(env);await registerDeferred(env);await registerDeferred(env);
  assert.equal(s.lists(),3);assert.deepEqual(s.puts,[]);
});

test('frozen eb384033 fixture: migrate on refresh, rotate for 24 hours, recover from unavailable DO and revoke',async t=>{
  const f=JSON.parse(readFileSync(new URL('./fixtures/oauth-eb384033.json',import.meta.url),'utf8'));
  let now=f.now+1000;t.mock.method(Date,'now',()=>now);
  const {env,kv,puts}=setup();
  Object.assign(env,{OAUTH:'on',RUNNER_KEY:f.RUNNER_KEY,MCP_KEY:'public-fixture-only-12345678',GH_REPO:'fixture/test',AUDIT:'off'});
  const key='oauth_grant:'+f.grant.gid;
  kv.set(key,JSON.stringify(f.grant));
  const send=(path,body,headers)=>worker.fetch(new Request(f.origin+path,{method:'POST',body,headers}),env,{waitUntil(){}});
  const ping=async token=>{_resetOAuth();return (await send('/mcp',JSON.stringify({jsonrpc:'2.0',id:1,method:'ping',params:{}}),{'content-type':'application/json',authorization:'Bearer '+token})).status;};
  const form=(path,values)=>send(path,new URLSearchParams({client_id:f.grant.client_id,...values}),{'content-type':'application/x-www-form-urlencoded'});
  let refresh_token=f.refresh_token,access=f.access_token;
  const rotate=()=>form('/oauth/token',{grant_type:'refresh_token',refresh_token});
  assert.equal(await ping(access),200);
  for(let i=0;i<24;i++) {
    const result=await rotate();assert.equal(result.status,200);
    const next=await result.json();assert.notEqual(next.refresh_token,refresh_token);
    refresh_token=next.refresh_token;access=next.access_token;
    assert.equal(await ping(access),200);
    if(i<23)now+=3600000;
  }
  assert.equal(puts.filter(k=>k===key).length,1,'only conversion to a metadata index');
  assert.doesNotMatch(kv.get(key),/refresh_hash|hashes|retired|last_used/);
  const binding=env.AUTH_GUARD;
  env.AUTH_GUARD={get(){throw Error('offline');},idFromName:n=>n};
  assert.equal((await rotate()).status,503);
  env.AUTH_GUARD=binding;
  const again=await rotate();assert.equal(again.status,200);
  const token=(await again.json()).access_token;
  assert.equal((await form('/oauth/revoke',{token})).status,200);
  assert.equal(kv.has(key),false);
  assert.equal(await ping(token),401);
  _resetOAuth();
});

test('guard-managed idle expiry cannot fall back to metadata or an old hash',async t=>{
  const {env,kv}=setup();let now=1800000000000;t.mock.method(Date,'now',()=>now);
  const gid='1'.repeat(32), grant={gid,client_id:'client',refresh_hash:'synthetic'};
  assert.ok((await grantCommand(env,{op:'grant_init',gid,grant,days:1})).ok);
  now+=86400001;
  assert.equal((await grantCommand(env,{op:'refresh',gid,client:'client',presented:'synthetic',next:'new',ttl_s:86400})).ok,false);
  assert.equal((await grantCommand(env,{op:'grant_info',gid,cleanup:true})).ok,false);
  assert.equal(kv.has('oauth_grant:'+gid),false);
});
