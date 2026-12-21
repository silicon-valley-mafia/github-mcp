import test from 'node:test';
import assert from 'node:assert/strict';
import {quotaTick,quotaStatus} from '../src/cf-quota.js';
import {cronOperation} from '../src/cron-state.js';

test('quota failure remains visible without KV or raw exceptions',async()=>{
  const now=Date.UTC(2026,11,21,4,5),db=new Map([['cron:quota_status',{lastSuccess:now-1800000,lastAttempt:now-1800000}]]);
  const state={storage:{get:k=>db.get(k),put:(k,v)=>db.set(k,v)}};
  let kv=0;
  const env={AUTH_GUARD:{idFromName:x=>x,get:()=>({fetch:(_,i)=>cronOperation(state,JSON.parse(i.body))})},STATE:{put(){kv++;}},GH_REPO:'test/source',CF_ANALYTICS_TOKEN:'fixture',CF_ANALYTICS_ACCOUNT:'sample',MCP_GH_PAT:'fixture'};
  const send=async()=>{throw Error('do-not-copy');};
  await quotaTick(env,{left:()=>null,fetch:send},now);
  assert.match(db.get('cron:quota_status').attemptError,/budget/);
  await assert.rejects(quotaTick(env,{left:()=>40,fetch:send},now+1000),/LOG_KEEP_REPO/);
  const result=await quotaStatus(env,now+2000,send);
  assert.equal(result.lastAttempt,now+1000);assert.equal(result.lastSuccess,now-1800000);
  assert.equal(result.outcome,'failed');assert.doesNotMatch(JSON.stringify(result),/do-not-copy|fixture/);assert.equal(kv,0);
});
