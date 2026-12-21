import test from 'node:test';
import assert from 'node:assert/strict';
import {quotaSettings, quotaRules, quotaView, quotaStatus} from '../src/cf-quota.js';
import {applySettings} from '../src/admin.js';

const values = {cf_quota_saver:'on', cf_quota_saver_percent:'75', cf_quota_alert_percents:'40, 70'};

test('quota override works in both directions and can be removed', () => {
  assert.deepEqual(quotaSettings(), {enabled:false,override:'',saverPercent:90,alertPercents:[50,80]});
  for (const CF_QUOTA_SAVER of ['on','off']) {
    for (const cf_quota_saver of [undefined,'','on','off']) {
      assert.equal(quotaSettings({CF_QUOTA_SAVER,cf_quota_saver}).enabled, (cf_quota_saver || CF_QUOTA_SAVER) === 'on');
    }
  }
});

test('reject malformed settings, accept inclusive bounds', () => {
  assert.equal(quotaRules.cf_quota_saver('true'),false);
  for (const s of ['50','99']) assert.ok(quotaRules.cf_quota_saver_percent(s));
  for (const s of ['49','100','90.1','80%','']) assert.ok(!quotaRules.cf_quota_saver_percent(s));
  assert.ok(quotaRules.cf_quota_alert_percents('1,100'));
  for (const s of ['0,80','20,101','80,80','80,50','50','50,','50,60,70','5.5,10']) assert.ok(!quotaRules.cf_quota_alert_percents(s));
});

test('custom alerts use measurements; stale samples cannot enable saving', async () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  const config = quotaSettings(values);
  const view = (workers,at=now) => quotaView({days:[{date:'2026-12-21',at,used:{workers}}]},config.enabled,now,config);
  assert.equal(view(39999).alerts.length,0);
  assert.equal(view(40000).alerts[0].level,'info');
  assert.equal(view(70000).alerts[0].level,'warn');
  assert.equal(view(74999).saver,false);
  assert.equal(view(75000).saver,true);
  assert.equal(view(75000,now-3600001).saver,false);
  const missing = await quotaStatus(values,now,()=>assert.fail('no network'));
  assert.match(missing.error,/Account Analytics:Read/);
  assert.equal(missing.saver,false);
});

test('quota form writes only settings once and preserves unrelated values', async () => {
  const writes=[];
  let doc={values:{AUDIT:'off'}};
  const env={STATE:{get:async k=>{assert.equal(k,'settings');return doc;},put:async(k,v)=>writes.push([k,JSON.parse(v)])}};
  const save = v => applySettings(env,v,'admin page',next=>{doc=next;},{quotaOnly:true});
  assert.ok((await save({...values,cf_quota_saver_percent:'49'})).error);
  assert.equal(writes.length,0);
  assert.ok((await save(values)).ok);
  assert.deepEqual(writes,[['settings',doc]]);
  assert.deepEqual(doc.values,{AUDIT:'off',...values});
  await save({...values,cf_quota_saver:''});
  assert.ok(!Object.hasOwn(doc.values,'cf_quota_saver'));
  assert.equal(writes.length,2);
});
