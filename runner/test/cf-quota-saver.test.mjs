import test from 'node:test';
import assert from 'node:assert/strict';
import {makeStorageWatch} from '../storage-watch.mjs';
import {makeHeartbeat} from '../live-log.mjs';

function timers(t) {
  const callbacks=[];
  t.mock.method(globalThis,'setInterval',fn=>{callbacks.push(fn);return {unref(){}};});
  t.mock.method(globalThis,'setTimeout',fn=>{callbacks.push(fn);return {unref(){}};});
  return callbacks;
}
test('saver skips alternate healthy storage checks only, never manual or warning checks',async t=>{
  const callbacks=timers(t);
  let saving=true,calls=0,kb=1;
  const watch=makeStorageWatch({saving:()=>saving,config:{first_min:2,every_min:360,warn_mb:10,full_mb:20,repos:[{owner:'fixture',repo:'logs',roles:['logs'],key:'fixture/logs'}]},gh:async()=>{calls++;return {data:{size:kb}};}});
  watch.start();
  const [initial,tick]=callbacks;
  await initial();assert.equal(calls,1);
  await tick();assert.equal(calls,1);
  await tick();assert.equal(calls,2);
  kb=11000;await watch.check();assert.equal(calls,3);
  await tick();assert.equal(calls,4);
  saving=false;await tick();assert.equal(calls,5);
});
test('saver keeps explicit heartbeat and one of three scheduled beats, then restores cadence',t=>{
  const callbacks=timers(t);
  let saving=true,beats=0;
  const heartbeat=makeHeartbeat({saving:()=>saving,config:{every_min:5},audit:{enabled:true,add(){beats++;}},disk:()=>1000,load:()=>0});
  heartbeat.start();heartbeat.beat();assert.equal(beats,1);
  const [tick]=callbacks;
  tick();tick();assert.equal(beats,1);
  tick();assert.equal(beats,2);
  saving=false;tick();assert.equal(beats,3);
});
