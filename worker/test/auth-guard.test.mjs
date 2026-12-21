import {metadataStep,metadataReservation,reserveMetadata,metadataEvent} from '../src/auth-guard.js';
// G9-G12 step 1 (owner yes 2026-12-14): AuthGuard pure logic + the Durable Object's serialization.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loginSuccess, ipKey, failCheck, failAdd, failClear, claimCode, rotate, hashValid, revokeKV, AuthGuard, FAIL_MAX, FAIL_MAX_ALL, REFRESH_GRACE_MS } from "../src/auth-guard.js";

const mem = () => { const m = new Map(); return { m, get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } }; };

test("G11 lockout: per address (IPv6 per /64); a stranger can't lock the owner out; the all-addresses limit still stops a wide attack", async () => {
  assert.equal(ipKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(ipKey("2001:db8:1:2:bbbb:cccc:dddd:eeee"), "2001:db8:1:2::/64");
  assert.equal(ipKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipKey("203.0.113.9"), "203.0.113.9");
  const s = mem(), t = 1e12;
  for (let i = 0; i < FAIL_MAX; i++) await failAdd(s, "admin", "198.51.100.7", t);
  assert.equal((await failCheck(s, "admin", "198.51.100.7", t)).locked, true, "the attacker is locked");
  assert.equal((await failCheck(s, "admin", "203.0.113.9", t)).locked, false, "the owner is not");
  assert.equal((await failCheck(s, "oauth", "198.51.100.7", t)).locked, false, "kinds are separate");
  assert.equal((await failCheck(s, "admin", "198.51.100.7", t + 15 * 60000 + 1)).locked, false, "window ends");
  for (let i = 0; i < FAIL_MAX_ALL; i++) await failAdd(s, "admin", "10.0.0." + (i % 250), t);
  assert.equal((await failCheck(s, "admin", "203.0.113.9", t)).all, true);
  await failClear(s, "admin", "203.0.113.9");
  assert.equal((await failCheck(s, "admin", "203.0.113.9", t)).locked, false, "the owner's right password clears the wide count");
});

test('S4b: serialized metadata reservations enforce both limits, expiry and guard outage',async()=>{
  let chain=Promise.resolve();
  const storage=mem(), obj=new AuthGuard({storage,blockConcurrencyWhile:fn=>(chain=chain.then(fn))},{});
  const env={AUTH_GUARD:{idFromName:name=>name,get:()=>({fetch:(url,init)=>obj.fetch(new Request(url,init))})}};
  const batch=await Promise.all(Array.from({length:25},()=>reserveMetadata(env,'192.0.2.1')));
  assert.equal(batch.filter(Boolean).length,20);
  const events=await Promise.all(Array.from({length:5},()=>metadataEvent(env,'192.0.2.1')));
  assert.equal(events.filter(Boolean).length,1);
  assert.equal(await reserveMetadata(env,'192.0.2.2'),true);
  let entries=[];
  for(let i=0;i<200;i++) entries=metadataReservation(entries,String(i%10),100);
  assert.equal(entries.length,200);
  assert.equal(metadataReservation(entries,'new',600099),null);
  assert.equal(metadataReservation(entries,'new',600100).length,1);
  assert.equal(await reserveMetadata({AUTH_GUARD:{get(){throw Error('offline');},idFromName:n=>n}},'192.0.2.3'),false);
});

test('metadata: latest 100 digests expire after 30 days; event window is per address',()=>{
  const state={}, ttl=30*86400000;
  const digest=i=>String(i).padStart(64,'0');
  for(let i=0;i<101;i++) metadataStep(state,{op:'metadata_approved',digest:digest(i)},0);
  assert.equal(state.approved.length,100);
  const check=(i,at)=>{
    state.entries=Array.from({length:200},()=>({caller:'other',at}));
    return metadataStep(state,{op:'metadata_fetch',caller:'me',digest:digest(i)},at);
  };
  assert.equal(check(0,1),false);
  assert.equal(check(1,ttl-1),true);
  assert.equal(check(1,ttl),false);
  const event=(caller,at)=>metadataStep(state,{op:'metadata_event',caller},at);
  assert.equal(event('a',0),true); assert.equal(event('b',0),true);
  assert.equal(event('a',599999),false); assert.equal(event('a',600000),true);
});

test('metadata upgrade: restore approved URLs from existing grants, not old parse hits; preserve budget and KV',async()=>{
  const storage=mem(), gid='a'.repeat(32), url='https://approved.example/client';
  const digest=async id=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(id))).toString('hex');
  const old=await digest('https://unapproved.example/client');
  const entries=Array.from({length:200},()=>({caller:'other',at:Date.now()}));
  await storage.put('metadata-fetch-window',{known:[{digest:old,at:Date.now()}],entries});
  const record={gid,client_id:url,refresh_hash:'b'.repeat(64)};
  const kv={list:async({prefix})=>({keys:[{name:prefix+gid}],list_complete:true}),get:async()=>Object.freeze(record)};
  const guard=new AuthGuard({storage,blockConcurrencyWhile:fn=>fn()},{STATE:kv});
  const env={AUTH_GUARD:{idFromName:n=>n,get:()=>({fetch:(u,init)=>guard.fetch(new Request(u,init))})}};
  assert.equal(await reserveMetadata(env,'192.0.2.1',await digest(url)),true);
  assert.equal(await reserveMetadata(env,'192.0.2.1',old),false);
  const saved=await storage.get('metadata-fetch-window');
  assert.equal(saved.entries.length,200);
  assert.equal(saved.approved.length,1);
  assert.equal(saved.known,undefined);
  assert.ok(!JSON.stringify(saved).includes(url));
});

test('recent admin addresses: hashes only, latest 20, exact IP, expiry at 30 days',async()=>{
  const s=mem(), now=1e12, ttl=30*86400000;
  for(let i=0;i<21;i++) await loginSuccess(s,'admin',`192.0.2.${i}`,now);
  await loginSuccess(s,'admin','192.0.2.20',now);
  await loginSuccess(s,'admin','unknown',now);
  const recent=s.m.get('recent-admin-addresses');
  assert.equal(recent.length,20);
  assert.ok(recent.every(x=>/^[a-f0-9]{64}$/.test(x.hash)));
  assert.ok(!JSON.stringify(recent).includes('192.0.2.'));
  s.m.set('fail:oauth:all',{since:now+ttl-1,n:FAIL_MAX_ALL});
  const allowed=async(ip,at)=>(await failCheck(s,'oauth',ip,at)).trusted;
  assert.equal(await allowed('192.0.2.0',now+ttl-1),false);
  assert.equal(await allowed('192.0.2.1',now+ttl-1),true);
  assert.equal(await allowed('192.0.2.1',now+ttl),false);
  await loginSuccess(s,'admin','2001:db8::1',now+ttl);
  assert.equal(await allowed('2001:db8::1',now+ttl),true);
  assert.equal(await allowed('2001:db8::2',now+ttl),false);
});
test("G10: an authorization code is claimed once", async () => {
  const s = mem();
  assert.equal(await claimCode(s, "g1", Date.now() + 60000), true);
  assert.equal(await claimCode(s, "g1", Date.now() + 60000), false);
});

test("G12 rotate: concurrent answers both valid, grace for the used token, retired reuse detected, old grants read", () => {
  const now = 1e12;
  const g = { refresh_hash: "A" };
  assert.deepEqual(rotate(g, "A", "B", now), { ok: true });
  assert.deepEqual(rotate(g, "A", "C", now + 1000), { ok: true }, "a retry with A within the grace period");
  assert.ok(hashValid(g, "B", now + 10 * REFRESH_GRACE_MS) && hashValid(g, "C", now + 10 * REFRESH_GRACE_MS), "B and C stay valid");
  assert.equal(hashValid(g, "A", now + REFRESH_GRACE_MS + 1), false, "A only during its grace");
  assert.deepEqual(rotate(g, "A", "D", now + REFRESH_GRACE_MS + 5), { reuse: true }, "A after its grace = reuse");
  assert.deepEqual(rotate(g, "zzz", "D", now), { ok: false });
  const old = { refresh_hash: "N", prev_hash: "P", prev_until: now - 1 };
  assert.deepEqual(rotate(old, "P", "Q", now), { reuse: true }, "pre-G12 grant: expired prev = retired");
  const old2 = { refresh_hash: "N", prev_hash: "P", prev_until: now + 1000 };
  assert.deepEqual(rotate(old2, "P", "Q", now), { ok: true });
  assert.ok(hashValid(old2, "N", now) && hashValid(old2, "Q", now));
});

test("G12 AuthGuard object: refreshes run one at a time (blockConcurrencyWhile) and no rotation is lost", async () => {
  const kv = new Map();
  kv.set("oauth_grant:g1", JSON.stringify({ gid: "g1", client_id: "c", hashes: [{ h: "A", until: 0 }] }));
  const env = { STATE: {
    get: async (k, t) => { await new Promise((r) => setTimeout(r, 5)); const v = kv.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
    put: async (k, v) => { await new Promise((r) => setTimeout(r, 5)); kv.set(k, v); },
    delete: async (k) => { kv.delete(k); },
  } };
  let chain = Promise.resolve();
  const storage = new Map();
  const state = {
    storage: { get: async (k) => storage.get(k), put: async (k, v) => { storage.set(k, v); }, delete: async (k) => { storage.delete(k); }, list: async () => storage },
    blockConcurrencyWhile: (fn) => (chain = chain.then(fn)),
  };
  const dobj = new AuthGuard(state, env);
  const req = (next) => new Request("https://x/", { method: "POST", body: JSON.stringify({ op: "refresh", gid: "g1", client: "c", presented: "A", next, ttl_s: 0 }) });
  const [r1, r2] = await Promise.all([dobj.fetch(req("B")), dobj.fetch(req("C"))]);
  assert.equal((await r1.json()).ok, true);
  assert.equal((await r2.json()).ok, true);
  // Both concurrent refreshes must survive in the authoritative DO, never the KV index.
  const g = storage.get('grant:g1').grant;
  assert.equal(JSON.parse(kv.get('oauth_grant:g1')).hashes,undefined);
  assert.ok(hashValid(g, "B") && hashValid(g, "C"), "both answers valid: nothing lost");
});

test("G11 wiring: admin login + OAuth approval use the per-address guard; the object is bound and exported", () => {
  const src = (f) => fs.readFileSync(new URL("../" + f, import.meta.url), "utf8");
  assert.match(src("src/admin.js"), /guard\.check\(env, "admin", ip\)/);
  assert.match(src("src/admin.js"), /guard\.fail\(env, "admin", ip\)/);
  assert.doesNotMatch(src("src/admin.js"), /STATE\.put\("admin_fail"/);
  assert.match(src("src/oauth.js"), /guard\.check\(env, "oauth", ip\)/);
  assert.match(src("wrangler.toml"), /name = "AUTH_GUARD"\nclass_name = "AuthGuard"/);
  assert.match(src("wrangler.toml"), /tag = "v4"\nnew_sqlite_classes = \["AuthGuard"\]/);
  assert.match(src("src/index.js"), /export \{ AuthGuard \} from "\.\/auth-guard\.js"/);
});

test("G12 revoke after a refresh: the object's newest copy is used, so a KV read that predates the refresh can't keep the sign-in alive", async () => {
  const kv = new Map();
  const old = { gid: "g2", client_id: "c", hashes: [{ h: "A", until: 0 }] };
  kv.set("oauth_grant:g2", JSON.stringify(old));
  let stale = false; // after the refresh, KV reads return the OLD grant (another location's cache)
  const env = { STATE: {
    get: async (k, t) => { const v = stale && k === "oauth_grant:g2" ? JSON.stringify(old) : kv.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
    put: async (k, v) => { kv.set(k, v); },
    delete: async (k) => { kv.delete(k); },
  } };
  const storage = new Map();
  let chain = Promise.resolve();
  const state = {
    storage: { get: async (k) => storage.get(k), put: async (k, v) => { storage.set(k, v); }, delete: async (k) => { storage.delete(k); }, list: async () => storage },
    blockConcurrencyWhile: (fn) => (chain = chain.then(fn)),
  };
  const dobj = new AuthGuard(state, env);
  const call = async (body) => (await dobj.fetch(new Request("https://x/", { method: "POST", body: JSON.stringify(body) }))).json();
  assert.equal((await call({ op: "refresh", gid: "g2", client: "c", presented: "A", next: "B", ttl_s: 3600 })).ok, true);
  stale = true;
  assert.equal((await revokeKV(env, { gid: "g2", client: "c", hash: "B" })).ok, false, "plain stale KV misses the newest token (the live bug)");
  assert.equal((await call({ op: "revoke", gid: "g2", client: "c", hash: "X" })).ok, false, "a wrong token revokes nothing");
  assert.equal((await call({ op: "revoke", gid: "g2", client: "d", hash: "B" })).ok, false, "another client can't revoke");
  assert.equal((await call({ op: "revoke", gid: "g2", client: "c", hash: "B" })).ok, true, "the object knows token B");
  assert.equal(kv.has("oauth_grant:g2"), false, "grant removed from KV");
  assert.equal((await call({ op: "refresh", gid: "g2", client: "c", presented: "B", next: "C", ttl_s: 3600 })).ok, false, "a revoked grant can't be refreshed even while KV still shows it");
});

test("G12 revoke wiring: /oauth/revoke checks refresh tokens through guard.revoke", () => {
  const src = fs.readFileSync(new URL("../src/oauth.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async function revoke("), src.indexOf("// ---------- connection rows"));
  assert.match(body, /guard\.revoke\(env,/);
  assert.doesNotMatch(body, /hashValid\(g,/);
});
