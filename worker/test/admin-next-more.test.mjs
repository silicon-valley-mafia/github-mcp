import test from 'node:test';
import assert from 'node:assert/strict';
import {runnerBody,listedBody,quotaBody,repoBody} from '../admin-ui/src/pages/server.js';
import {timeBody} from '../admin-ui/src/pages/signin.js';
import {backupBody} from '../admin-ui/src/pages/backups.js';
import {refusalReason} from '../admin-ui/src/pages/command-console.js';
import {RUNNER_SETTINGS,canonicalRunnerSetting} from '../src/runner-settings.js';
import {assets} from '../src/admin-next/assets.gen.js';
import {nextPage} from '../src/admin-next/page.js';
import {backupsAdmin} from '../src/backups.js';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {moreFixture} from '../test-browser/click-all-server.mjs';

test('real classic handlers produce identical runner, login, timer and backup requests',async()=>{
  const source=readFileSync(new URL('../src/admin.js',import.meta.url),'utf8');
  const lines=source.split('\n');
  const calls=[];
  const answer=moreFixture();
  const row=answer('runner-settings').settings[0];
  const nodes={mode:{value:'either'},mins:{value:'45'},bname:{value:' sample '},rsrows:{},rsmsg:{},tmsg:{},mmsg:{},bsave:{},bref:{},rssave:{},mset:{},tset:{}};
  const context={
    $:id=>nodes[id],curMode:'both',confirm:()=>true,rsOld:{QUEUE_SHARE_MAX:'50'},rsLoad(){},load(){},esc:String,
    document:{querySelectorAll:()=>[{dataset:{rs:row.name},value:' 63 '}]},
    api:async(path,body)=>{calls.push(JSON.stringify(body));return {s:200,d:answer(path.split('/').pop(),body)};},
    bPost:async body=>{calls.push(JSON.stringify(body));return {s:200};}
  };
  const handler=id=>lines.find(line=>line.startsWith(`$("${id}").onclick=`));
  const runner=source.slice(source.indexOf('$("rssave").onclick='),source.indexOf('const lput='));
  runInNewContext([runner,...['mset','tset','bsave','bref'].map(handler)].join('\n'),context);
  const values=runnerBody([row],{QUEUE_SHARE_MAX:' 63 '});
  for(const id of ['rssave','mset','tset','bsave','bref'])await nodes[id].onclick();
  assert.deepEqual(calls,[values,{mode:'either'},timeBody('45'),backupBody('save','sample'),backupBody('refresh')].map(b=>JSON.stringify(b)));
});

test('every runner row follows the shared validator and classic changed-values wire',()=>{
  assert.ok(RUNNER_SETTINGS.QUEUE_SHARE_MAX);
  for(const [name,r] of Object.entries(RUNNER_SETTINGS)) {
    const row={name,value:'',lo:r.lo,hi:r.hi,default:r.def,off_ok:r.off!==undefined};
    for(const text of ['',String(r.lo),String(r.hi),String(r.hi+1),'off','invalid',' 01 ']) {
      const build=()=>runnerBody([row],{[name]:text});
      if(canonicalRunnerSetting(name,text).error)assert.throws(build,name);
      else assert.equal(JSON.stringify(build()),JSON.stringify({values:text?{[name]:text.trim()}:{}}));
    }
  }
  assert.equal(JSON.stringify(repoBody('LOG_KEEP_REPO',' org/logs ')),'{"name":"LOG_KEEP_REPO","value":"org/logs","drop_secret":false}');
  assert.deepEqual(listedBody(['x','x','y'],['y','x']),{value:''});
  assert.deepEqual(listedBody([],['x']),{value:'none'});
  assert.deepEqual(listedBody(['issues','issues','search'],[]),{value:'issues,search'});
  assert.throws(()=>listedBody(['bad name!'],[]));
});
test('quota, session and timer controls keep classic types and limits',()=>{
  const input={cf_quota_saver:'on',cf_quota_saver_percent:'90',cf_quota_alert_percents:'50,80'};
  assert.equal(JSON.stringify(quotaBody(input)),JSON.stringify(input));
  assert.throws(()=>quotaBody({...input,cf_quota_alert_percents:'80,50'}));
  assert.deepEqual(timeBody(' 5 ',true),{action:'length',minutes:5});
  assert.deepEqual(timeBody('0'),{minutes:0});
  for(const n of ['','0','4','481','1.5'])assert.throws(()=>timeBody(n,true));
  assert.throws(()=>timeBody('525601'));
});
test('backups: ordered parts, conflict, overwrite and dispatch failure use only fake storage',async()=>{
  const calls=[];
  const env={STATE:{get:async()=>({saves:[{name:'example'}]}),put:async()=>calls.push('put')}};
  const dispatch=async inputs=>{calls.push(inputs);return 204;};
  assert.deepEqual(backupBody('refresh'),{action:'refresh'});
  assert.deepEqual(backupBody('delete','example'),{action:'delete',name:'example'});
  assert.throws(()=>backupBody('save','bad..name'));
  assert.throws(()=>backupBody('restore','latest',[]));
  const body=backupBody('preview','latest',['connect','profiles']);
  assert.equal(JSON.stringify(body),'{"action":"preview","from":"latest","parts":["profiles","connect"]}');
  assert.equal((await backupsAdmin(env,backupBody('save',' example '),{dispatch})).status,409);
  assert.deepEqual(calls,[]);
  assert.ok((await backupsAdmin(env,backupBody('save','example',[],true),{dispatch})).ok);
  assert.equal(calls.length,2);
  assert.equal((await backupsAdmin(env,body,{dispatch:async()=>503})).status,502);
  assert.equal(calls.length,2);
});
test('refusals show a reason but do not disclose nested credentials or response payloads',()=>{
  assert.match(refusalReason({error:'Policy denies this command'}),/Policy denies/);
  assert.match(refusalReason({isError:true,text:'{"error":"Risk exceeds policy","token":"CANARY"}'}),/Risk exceeds policy/);
  for(const error of ['Bearer CANARY_HELLO','secret=CANARY','{"token":"CANARY"}','password: CANARY','https://example.invalid/?access_token=CANARY','blocked\nCANARY']) {
    assert.doesNotMatch(refusalReason({error}),/CANARY/);
  }
});
test('More entry points are nonce-loaded scripts, never preloaded on login or home',async()=>{
  for(const signed of [true,false]) {
    const html=await nextPage(signed,'both','nonce').text();
    for(const name of ['server','signin','backups']) {
      const item=assets.find(a=>a.name===name+'.js');
      const path='/admin/assets/'+name+'.'+item.hash+'.js';
      assert.equal(html.includes('data-'+name+'="'+path+'"'),signed);
      assert.ok(!html.includes('src="'+path+'"'));
    }
  }
});
