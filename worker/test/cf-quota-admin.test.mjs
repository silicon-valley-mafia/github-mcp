import test from 'node:test';
import assert from 'node:assert/strict';
import {quotaSettings, quotaRules, quotaView, quotaStatus} from '../src/cf-quota.js';
import {applySettings, SNAPSHOT_KEY, snapshotTick} from '../src/admin.js';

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

test('quota saves log an admin event and queue snapshots only for changes', async () => {
  const writes = [];
  // Background event archiving is independent of the settings transaction.
  const saveWrites = () => writes.filter(k => ['settings','admin',SNAPSHOT_KEY].includes(k));
  const store = new Map([['settings',{values:{AUDIT:'off'}}], ['admin',{log:[]}]]);
  const env = {__stateLocked:true, __afterLock:[], STATE:{
    async get(k) { return structuredClone(store.get(k) ?? null); },
    async put(k,v) { writes.push(k); store.set(k, JSON.parse(v)); },
  }};
  let primed;
  const save = v => applySettings(env,v,'admin page',doc=>{primed=doc;},{quotaOnly:true});
  assert.ok((await save({...values,cf_quota_saver_percent:'49'})).error);
  assert.deepEqual(writes,[]);
  assert.equal((await save(values)).snapshot,'queued');
  assert.deepEqual(saveWrites(),['settings','admin',SNAPSHOT_KEY]);
  assert.deepEqual(store.get('settings'),primed);
  assert.deepEqual(primed.values,{AUDIT:'off',...values});
  const log = store.get('admin').log;
  assert.equal(log.length,1);
  assert.ok(log[0].what.startsWith('settings applied (admin page):'));
  for (const [k,v] of Object.entries(values)) assert.ok(log[0].what.includes(k+'='+v));
  assert.equal(store.get(SNAPSHOT_KEY).reason,'settings (admin page)');
  assert.deepEqual(env.__afterLock,[snapshotTick]);
  writes.length=0;
  assert.equal((await save(values)).snapshot,'unchanged');
  assert.deepEqual(saveWrites(),['settings','admin']);
  assert.equal((await save({...values,cf_quota_saver:''})).snapshot,'queued');
  assert.ok(!Object.hasOwn(primed.values,'cf_quota_saver'));
  assert.equal(primed.values.AUDIT,'off');
});

test('quota publication failure is logged and reported after KV save',async t=>{
  const log=t.mock.method(console,'error',()=>{});
  const store=new Map();
  const env={__stateLocked:true,__afterLock:[],STATE:{
    async get(k){return store.get(k)??null;},
    async put(k,v){store.set(k,JSON.parse(v));},
  },AUTH_GUARD:{idFromName:k=>k,get:()=>({fetch:async()=>new Response(null,{status:503})})}};
  const result=await applySettings(env,values,'admin page',null,{quotaOnly:true,defer:true});
  assert.equal(result.saved,true);
  assert.match(result.error,/Settings saved to KV, but publishing runtime settings failed/);
  assert.deepEqual(store.get('settings').values,values);
  assert.equal(result.snapshot,'pending');
  assert.deepEqual(log.mock.calls[0].arguments,[result.error]);
});
