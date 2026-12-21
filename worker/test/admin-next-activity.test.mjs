import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {assets} from '../src/admin-next/assets.gen.js';
import {checkBody,checkStatus} from '../admin-ui/src/pages/checks.js';
import {usageQuery,usageCsv} from '../admin-ui/src/pages/usage.js';
import {weekQuery} from '../admin-ui/src/pages/events.js';
import {quotaBody,rotateBody,storageBody} from '../admin-ui/src/pages/server.js';
import {usageView} from '../src/usage-view.js';

test('Usage charts and incomplete reports need no inline styles under nonce CSP',()=>{
  const chart=usageView({totals:{calls:2},days:['2026-01-01'],series:{unit:'day',points:[{t:'2026-01-01',calls:2,errors:0}]}});
  assert.match(chart,/<svg/);
  for(const html of [chart,usageView({range:{incomplete:true}})])assert.doesNotMatch(html,/\sstyle\s*=|<style\b/i);
});

test('Checks request and status copy, Usage ranges and safe CSV export',()=>{
  assert.equal(JSON.stringify(checkBody('fixture')),'{"suite":"fixture"}');
  assert.equal(checkStatus({status:'completed',conclusion:'success'}),'Passed.');
  assert.equal(usageQuery({days:'7',conn:'a b',tests:true,compare:true}),'days=7&tests=1&conn=a%20b&compare=1');
  assert.equal(usageQuery({days:'all'}),'days=all');
  assert.equal(usageQuery({days:'custom',from:'2026-01-01',to:'2026-01-03'}),'from=2026-01-01&to=2026-01-03');
  assert.equal(usageQuery({days:'custom',from:'2026-01-03',to:'2026-01-01'}),null);
  assert.match(usageCsv([{tool:'=unsafe()',calls:3}]),/^'=unsafe\(\),3/m);
});

test('event pagination uses the classic path, page size and opaque continuation cursor',()=>{
  assert.equal(weekQuery('events/2026/W50.jsonl','o50'),'events?path=events%2F2026%2FW50.jsonl&limit=50&before=o50');
  assert.throws(()=>weekQuery('../../elsewhere'));
  for(const chunk of ['checks','usage','events']) assert.ok(assets.some(a=>a.name===chunk+'.js'));
});

test('classic code protection, remove timer and quota handlers have matching JSON bytes',async()=>{
  const classic=readFileSync(new URL('../src/admin.js',import.meta.url),'utf8');
  const requests=[];
  const q={cf_quota_saver:'off',cf_quota_saver_percent:'90',cf_quota_alert_percents:'50,80'};
  const nodes={'cf-settings':{querySelectorAll:()=>Object.entries(q).map(([id,value])=>({id,value,reportValidity:()=>true}))},
    cfSave:{},cfResult:{},clock:{},smsg:{},cgmsg:{},cgspec:{value:'example/site:src'},cgsave:{},cgdef:{},tclr:{}};
  const context={
    $:id=>nodes[id],esc:String,confirm:()=>true,sLoad(){},load(){},cguard:{lock:false},
    api:async(path,body)=>{requests.push(JSON.stringify(body));return {s:200,d:{note:'fixture'}};}
  };
  const part=(start,end)=>classic.slice(classic.indexOf(start),classic.indexOf(end,classic.indexOf(start)));
  runInNewContext(part("$('cfSave').onclick=", 'function quotaTrend')+
    part('$("clock").onclick=', 'let udata=')+
    classic.split('\n').find(s=>s.startsWith('$("tclr").onclick=')),context);
  await nodes.cfSave.onclick();
  await nodes.clock.onclick();
  context.cguard.lock=true;
  await nodes.clock.onclick();
  await nodes.cgsave.onclick();
  await nodes.tclr.onclick();
  assert.deepEqual(requests,[quotaBody(q),{action:'lock'},{action:'unlock'},{action:'set',spec:'example/site:src'},{minutes:null}].map(x=>JSON.stringify(x)));
});

test('classic storage recovery and rotation match the new request builders',()=>{
  const classic=readFileSync(new URL('../src/admin.js',import.meta.url),'utf8');
  const handler=classic.split('\n').find(line=>line.includes('action:"rotate",role:x.role'));
  const recovery=classic.split('\n').find(line=>line.includes("action,revision:plan.revision,confirm:answer"));
  const expression=line=>line.slice(line.indexOf(',{')+1,line.lastIndexOf(')'));
  for(const [source,context,body] of [
    [handler,{x:{role:'audit',current:'example/site'}},rotateBody('audit','example/site')],
    [recovery,{action:'resolve',plan:{revision:7},answer:'resolve'},storageBody('resolve',7,'resolve')],
    [recovery,{action:'clear',plan:{revision:7},answer:'CLEAR example/site'},storageBody('clear',7,'CLEAR example/site')]
  ])assert.equal(runInNewContext('JSON.stringify('+expression(source)+')',context),JSON.stringify(body));
});
