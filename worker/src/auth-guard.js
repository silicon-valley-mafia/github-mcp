import {cronOperation} from './cron-state.js';
// G9-G12 step 1 (agent review 2026-12-13, owner yes 2026-12-14): sign-in guards that must not lose a write.
// Before: login lockout counters and OAuth grants were KV read-modify-write, so
//  - 5 wrong logins from ANYONE locked the owner out for 15 minutes (one global counter);
//  - one authorization code could be exchanged twice when both requests ran at once;
//  - two refreshes at once could each rotate the token and the app kept the one that lost -> signed out.
// Now one Durable Object ("AuthGuard", single instance) serializes all of it:
//  - lockout per IP (IPv6 per /64): FAIL_MAX per window; plus a much higher limit for all addresses together;
//  - authorization codes are claimed once (atomic in DO storage);
//  - refresh rotation runs inside blockConcurrencyWhile, with a small set of valid refresh hashes (a retry that
//    lost the race keeps working) and reuse detection: a refresh token that was retired is used again -> the whole
//    sign-in ends (RFC 9700 2.2.2).
// Without the AUTH_GUARD binding (local mode, old deploys) the same logic runs on KV as before (not serialized).

import { evApply } from "./admin-events.js"; // the admin-event queue: pure steps, applied one at a time

// Compare fixed-size digests without an early exit on the first unequal byte.
export async function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const hash = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  const [x,y] = await Promise.all([hash(a),hash(b)]);
  let d = 0;
  for (let i=0; i<x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
export const FAIL_WINDOW_MS = 15 * 60000;
export const FAIL_MAX = 5; // per address
export const FAIL_MAX_ALL = 50; // all addresses together (a wide attack still stops, but needs 10x more tries)
export const REFRESH_GRACE_MS = 2 * 60000;
const MAX_VALID = 6;
const MAX_RETIRED = 12;

// IPv4 as is; IPv6 by its /64 (one home / phone usually gets a whole /64).
export function ipKey(ip) {
  const s = String(ip || "").trim().toLowerCase();
  if (!s) return "unknown";
  if (!s.includes(":")) return s.slice(0, 45);
  const parts = s.split("::");
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
  const full = parts.length > 1 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

// ---- lockout (pure, on a tiny async store {get, put, delete}) ----
async function counter(store, key, now) {
  const c = (await store.get(key)) || { n: 0, since: now };
  if (now - c.since > FAIL_WINDOW_MS) return { n: 0, since: now };
  return c;
}
// Only successful admin logins confer trust. Hash the exact address, not the
// IPv6 /64 used for throttling. An absent edge address can never be trusted.
const TRUST_KEY = 'recent-admin-addresses';
const TRUST_MS = 30 * 86400000;
async function addressHash(ip) {
  const address = String(ip || '').trim().toLowerCase();
  if (!address || address === 'unknown') return null;
  const data = new TextEncoder().encode('admin-address:' + address);
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)), x => x.toString(16).padStart(2,'0')).join('');
}
async function recentAddresses(store, now) {
  return ((await store.get(TRUST_KEY)) || []).filter(x => x.at <= now && now - x.at < TRUST_MS);
}
export async function loginSuccess(store, kind, ip, now = Date.now()) {
  // One trusted sign-in must not reset the global budget for other addresses.
  await store.delete(`fail:${kind}:ip:${ipKey(ip)}`);
  if (kind !== 'admin') return;
  const hash = await addressHash(ip);
  if (!hash) return;
  const recent = await recentAddresses(store,now);
  await store.put(TRUST_KEY,[{hash,at:now}, ...recent.filter(x=>x.hash!==hash)].slice(0,20));
}
export async function failCheck(store, kind, ip, now = Date.now()) {
  const a = await counter(store, `fail:${kind}:ip:${ipKey(ip)}`, now);
  const all = await counter(store, `fail:${kind}:all`, now);
  if (a.n >= FAIL_MAX) return { locked: true, retry_ms: a.since + FAIL_WINDOW_MS - now, left: 0 };
  if (all.n >= FAIL_MAX_ALL) {
    const hash = await addressHash(ip);
    const trusted = !!hash && (await recentAddresses(store,now)).some(x => x.hash === hash);
    return { locked:true, retry_ms:all.since + FAIL_WINDOW_MS - now, left:0, all:true, trusted };
  }
  return { locked: false, left: FAIL_MAX - a.n };
}
export async function failAdd(store, kind, ip, now = Date.now()) {
  const k = `fail:${kind}:ip:${ipKey(ip)}`, ka = `fail:${kind}:all`;
  const a = await counter(store, k, now), all = await counter(store, ka, now);
  a.n += 1; all.n += 1;
  if (all.n === FAIL_MAX_ALL) console.warn(`${kind}: ${FAIL_MAX_ALL} refused sign-ins in the current 15-minute window`);
  await store.put(k, a); await store.put(ka, all);
  return { left: Math.max(0, FAIL_MAX - a.n) };
}
// A right password: this address's misses are forgiven; the all-addresses count too (the owner is in).
export async function failClear(store, kind, ip) {
  await store.delete(`fail:${kind}:ip:${ipKey(ip)}`);
  await store.delete(`fail:${kind}:all`);
}

// ---- single-use authorization codes ----
export async function claimCode(store, g, exp, now = Date.now()) {
  const k = `code:${g}`;
  if (await store.get(k)) return false;
  await store.put(k, { exp: Math.max(exp || 0, now + 60000) });
  return true;
}

// ---- refresh rotation (pure; mutates grant) ----
// grant.hashes = [{h, until}] (until 0 = valid while the sign-in lives), grant.retired = [h]. Old grants with
// refresh_hash / prev_hash / prev_until are read too.
export function rotate(grant, presented, next, now = Date.now()) {
  let hs = Array.isArray(grant.hashes) ? grant.hashes.slice() : [];
  if (!hs.length && grant.refresh_hash) {
    hs.push({ h: grant.refresh_hash, until: 0 });
    if (grant.prev_hash && grant.prev_until > now) hs.push({ h: grant.prev_hash, until: grant.prev_until });
  }
  let retired = Array.isArray(grant.retired) ? grant.retired.slice() : [];
  if (grant.prev_hash && !(grant.prev_until > now) && !retired.includes(grant.prev_hash)) retired.push(grant.prev_hash);
  for (const e of hs) if (e.until && e.until < now) retired.push(e.h);
  hs = hs.filter((e) => !(e.until && e.until < now));
  const done = () => { grant.hashes = hs; grant.retired = retired.slice(-MAX_RETIRED); grant.refresh_hash = next; delete grant.prev_hash; delete grant.prev_until; };
  const e = hs.find((x) => x.h === presented);
  if (!e) return retired.includes(presented) ? { reuse: true } : { ok: false };
  if (e.until === 0) {
    // the token in use: it and any other current one get the grace period, the new one becomes current
    for (const x of hs) if (x.until === 0) x.until = now + REFRESH_GRACE_MS;
  }
  // else: a retry with a token still in its grace period - the current one(s) stay valid (the race loser keeps working)
  hs.push({ h: next, until: 0 });
  while (hs.length > MAX_VALID) retired.push(hs.shift().h);
  done();
  return { ok: true };
}
export function hashValid(grant, h, now = Date.now()) {
  if (Array.isArray(grant.hashes) && grant.hashes.length) return grant.hashes.some((e) => e.h === h && (e.until === 0 || e.until >= now));
  return h === grant.refresh_hash || (h === grant.prev_hash && now < grant.prev_until);
}

// ---- the Durable Object ----
const memStore = (storage) => ({ get: (k) => storage.get(k), put: (k, v) => storage.put(k, v), delete: (k) => storage.delete(k) });
// G9-G12 step 2: one named lock at a time per holder, waiters served in order, a holder that never releases loses the
// lock after ttl_ms (the next waiter gets it). In memory: the object lives while it is used; a lost lock = free.
export class Locks {
  constructor() { this.m = new Map(); }
  acquire(name, ttl = LOCK_TTL_MS, wait = LOCK_WAIT_MS) {
    const l = this.m.get(name);
    if (!l) return Promise.resolve(this.grant(name, { q: [] }, ttl));
    return new Promise((res) => {
      const w = { res, ttl };
      w.t = setTimeout(() => { l.q = l.q.filter((x) => x !== w); res({ token: null, timeout: true }); }, wait);
      l.q.push(w);
    });
  }
  grant(name, l, ttl) {
    l.token = crypto.randomUUID();
    clearTimeout(l.timer);
    l.timer = setTimeout(() => this.release(name, l.token), ttl);
    this.m.set(name, l);
    return { token: l.token };
  }
  release(name, token) {
    const l = this.m.get(name);
    if (!l || l.token !== token) return false;
    clearTimeout(l.timer);
    const next = l.q.shift();
    if (next) { clearTimeout(next.t); next.res(this.grant(name, l, next.ttl)); } else this.m.delete(name);
    return true;
  }
}
export const LOCK_TTL_MS = 15000; // a save sequence (a few KV reads + writes) takes well under a second
export const LOCK_WAIT_MS = 12000;
export const DOC_KEYS = ["profiles", "admin"]; // KV keys that are loaded, changed and saved again
export const DOC_FRESH_MS = 120000; // KV is consistent everywhere after ~60 s; the object's copy is only used before that
const DOC_MAX = 1500000; // SQLite object values may be 2 MB

// Metadata fetches, separate from password counters. At most 200 timestamps
// and address digests; never persist client URLs or attacker-chosen keys.
export function metadataReservation(entries, caller, now) {
  const active = entries.filter(row => row.at > now - 600000);
  if (active.length >= 200 || active.filter(row => row.caller === caller).length >= 20) return null;
  return [...active, {caller, at:now}];
}
// Independent light throttle: bounded per isolate (or singleton guard instance).
// Never consume password or metadata reservations for an authorization page.
const authorizeWindows = new WeakMap();
export function authorizeSlot(scope, caller, now) {
  let windows = authorizeWindows.get(scope);
  if (!windows) authorizeWindows.set(scope, windows = new Map());
  const recent = (windows.get(caller) || []).filter(at => at > now - 600000);
  if (recent.length >= 60) return false;
  windows.delete(caller);
  if (windows.size >= 2048) windows.delete(windows.keys().next().value);
  windows.set(caller, [...recent, now]);
  return true;
}
const localMetadata = new WeakMap();
// Only password-approved URLs bypass the fetch budget. Ignore the previous
// parse-only known list, including during rollout, without resetting limits.
// Event admission is independent: exempt fetches can also fail.
export function metadataStep(state, {op,caller,digest}, now) {
  delete state.known;
  const known = (state.approved || []).filter(x=>x.at > now - 30*86400000);
  if (op === 'authorize_known') return known.some(x=>x.digest===digest);
  if (op === 'metadata_approved') {
    if (!/^[a-f0-9]{64}$/.test(digest || '')) return false;
    state.approved = [{digest,at:now}, ...known.filter(x=>x.digest!==digest)].slice(0,100);
    return true;
  }
  if (op === 'metadata_event') {
    const events = (state.events || []).filter(x=>x.at > now-600000);
    if (events.length >= 200 || events.some(x=>x.caller===caller)) return false;
    state.events = [...events,{caller,at:now}];
    return true;
  }
  if (digest && known.some(x=>x.digest===digest)) return true;
  const next = metadataReservation(state.entries || [],caller,now);
  if (!next) return false;
  state.entries = next;
  return true;
}
async function metadataOp(env, op, ip, digest) {
  const caller = await addressHash(ipKey(ip)) || 'unknown';
  const msg = {op,caller,digest};
  if (env.AUTH_GUARD) return (await call(env,msg))?.ok === true;
  const key = env.__rawState || env.STATE || env;
  if (!localMetadata.has(key)) localMetadata.set(key,{});
  if (op === 'metadata_fetch') await seedMetadata(env).catch(()=>{});
  return metadataStep(localMetadata.get(key),msg,Date.now());
}
export async function reserveAuthorize(env, ip, digest) {
  const caller = await addressHash(ipKey(ip)) || 'unknown';
  if (env.AUTH_GUARD) return (await call(env,{op:'authorize_get',caller,digest}))?.ok !== false;
  const scope = env.__rawState || env.STATE || env;
  await seedMetadata(env).catch(()=>{});
  return metadataStep(localMetadata.get(scope) || {},{op:'authorize_known',digest},Date.now()) || authorizeSlot(scope,caller,Date.now());
}
export const reserveMetadata = (env,ip,digest) => metadataOp(env,'metadata_fetch',ip,digest);
export const approveMetadata = (env,digest) => metadataOp(env,'metadata_approved',null,digest);
export const metadataEvent = (env,ip) => metadataOp(env,'metadata_event',ip);

// Existing grants store the first 600 characters. Use that same representation
// for the throttle exemption only; normal client validation still uses the full ID.
export async function clientIdDigest(id) {
  const bytes = new TextEncoder().encode(String(id ?? '').slice(0,600));
  const hash = await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
}

// One bounded page per cron tick, also on the first cold metadata request.
// Fetch outside the guard lock. Keep grant data in KV; only client ID hashes and
// the listing cursor go into guard storage. A failed page can be retried.
export async function grantDigestPage(kv, cursor) {
  const prefix = 'oauth_grant:';
  const page = await kv.list({prefix,limit:25,...(cursor ? {cursor} : {})});
  const digests = new Set();
  const keys = page.keys.filter(({name})=>/^oauth_grant:[0-9a-f]{32}$/.test(name));
  const grants = await Promise.all(keys.map(({name})=>kv.get(name,'json')));
  for (const [index,{name}] of keys.entries()) {
    const grant = grants[index];
    if (!grant || grant.gid !== name.slice(prefix.length) || typeof grant.client_id !== 'string' || !grant.refresh_hash) continue;
    if (!(/^https:\/\//i.test(grant.client_id) && grant.client_id.length <= 512) &&
        !(/^gmc\./.test(grant.client_id))) continue;
    digests.add(await clientIdDigest(grant.client_id));
  }
  return {digests, cursor:page.list_complete ? null : page.cursor};
}
const localSeeds = new WeakMap();
export async function seedMetadata(env) {
  if (env.AUTH_GUARD) return call(env,{op:'metadata_seed'});
  if (!env.STATE?.list) return;
  const key = env.__rawState || env.STATE;
  const seed = localSeeds.get(key) || {};
  if (seed.pending) return seed.pending;
  if (seed.next > Date.now()) return;
  localSeeds.set(key,seed);
  seed.next = Date.now()+60000;
  seed.pending = grantDigestPage(key,seed.cursor).then(async ({digests,cursor})=>{
    for (const digest of digests) await approveMetadata(env,digest);
    seed.cursor = cursor;
    if (!cursor) seed.next = Date.now()+86400000;
  }).finally(()=>{delete seed.pending;});
  return seed.pending;
}

export class AuthGuard {
  constructor(state, env) { this.state = state; this.env = env; this.store = memStore(state.storage); this.locks = new Locks(); }
  async seedPage() {
    if (!this.env.STATE?.list || this.nextSeed > Date.now()) return;
    const seed = await this.store.get('metadata-seed-v1');
    if (seed?.next > Date.now()) return;
    this.nextSeed = Date.now()+60000; // throttle cold retries even when KV fails
    const {digests,cursor} = await grantDigestPage(this.env.STATE,seed?.cursor);
    await this.state.blockConcurrencyWhile(async()=>{
      const key='metadata-fetch-window';
      const old=await this.store.get(key);
      const data=Array.isArray(old)?{entries:old}:old || {};
      for(const digest of digests) metadataStep(data,{op:'metadata_approved',digest},Date.now());
      if(digests.size) await this.store.put(key,data);
      await this.store.put('metadata-seed-v1',{cursor:cursor || null,next:Date.now()+(cursor?60000:86400000)});
    });
  }
  async ensureSeed() {
    if (!this.seeding) this.seeding=this.seedPage().finally(()=>{this.seeding=null;});
    return this.seeding;
  }
  async fetch(request) {
    let b = {};
    try { b = await request.json(); } catch {}
    const now = Date.now();
    if (typeof b?.op==='string' && b.op.startsWith('cron_')) {
      const answer=await cronOperation(this.state,b);
      if(answer)return answer;
    }
    const kind = b.kind === "admin" ? "admin" : "oauth";
    if (b.op === 'authorize_get') {
      await this.ensureSeed().catch(()=>{});
      const data = await this.store.get('metadata-fetch-window') || {};
      return Response.json({ok:metadataStep(data,{op:'authorize_known',digest:b.digest},Date.now()) || authorizeSlot(this,b.caller,Date.now())});
    }
    if (b.op === 'metadata_seed' || b.op === 'metadata_fetch') {
      await this.ensureSeed().catch(()=>{});
      if (b.op === 'metadata_seed') return Response.json({ok:true});
    }
    if (['metadata_fetch','metadata_approved','metadata_event'].includes(b.op)) {
      let ok = false;
      await this.state.blockConcurrencyWhile(async () => {
        const key = 'metadata-fetch-window';
        const old = await this.store.get(key);
        const state = Array.isArray(old) ? {entries:old} : old || {};
        const previous = state.entries;
        ok = metadataStep(state,b,Date.now());
        if (ok && (b.op !== 'metadata_fetch' || previous !== state.entries)) await this.store.put(key,state);
      });
      return Response.json({ok});
    }
    if (b.op === 'login_success') {
      await this.state.blockConcurrencyWhile(() => loginSuccess(this.store,kind,b.ip,now));
      return Response.json({ok:true});
    }
    if (b.op === "fail_check") return Response.json(await failCheck(this.store, kind, b.ip, now));
    if (b.op === "fail_add") return Response.json(await failAdd(this.store, kind, b.ip, now));
    if (b.op === "fail_clear") { await failClear(this.store, kind, b.ip); return Response.json({ ok: true }); }
    if (b.op === "claim_code") {
      const ok = await claimCode(this.store, String(b.g || ""), Number(b.exp) || 0, now);
      if (Math.random() < 0.05) await this.sweep(now);
      return Response.json({ ok });
    }
    if (b.op === "refresh") {
      // KV is outside the object: hold every other request until this rotation is written
      let out = { ok: false };
      await this.state.blockConcurrencyWhile(async () => { out = await refreshKV(this.env, b, now, this.store); });
      return Response.json(out);
    }
    if (b.op === "revoke") {
      // The object's own copy is the newest: KV read at the caller's edge can still show the grant from before the
      // last refresh, so the newest refresh token would not match there (seen live 2026-12-14, e2e-oauth).
      let out = { ok: false };
      await this.state.blockConcurrencyWhile(async () => { out = await revokeKV(this.env, b, this.store); });
      return Response.json(out);
    }
    if (b.op === "lock") {
      const name=String(b.name || "");
      const result=await this.locks.acquire(name, Math.min(Number(b.ttl_ms) || LOCK_TTL_MS, 60000), Math.min(Number(b.wait_ms) || LOCK_WAIT_MS, 25000));
      // A classic writer may commit KV and then lose its doc_put. Retire
      // the previous proof before granting access to the state writer.
      if (name==='state' && result.token) this.profileProof=null;
      return Response.json(result);
    }
    if (b.op === "unlock") return Response.json({ ok: this.locks.release(String(b.name || ""), b.token) });
    if (b.op === 'profile_retire' || (b.op==='doc_get' && b.name==='profiles' && b.recover)) {
      this.profileProof=null;
      this.profileWriter=crypto.randomUUID();
      if(b.op==='profile_retire')return Response.json({ok:true,writer:this.profileWriter});
    }
    if (b.op === "doc_get" && DOC_KEYS.includes(b.name)) {
      const d = await this.state.storage.get(`doc:${b.name}`);
      // Only the hot profile reader understands revision-only markers. The
      // locked writer must still use KV when a full copy would not fit.
      if (b.name === 'profiles' && d && now - d.at < DOC_FRESH_MS) {
        if (d.required) return Response.json(b.hot ? {has:false,required:d.required} : {has:false});
        if (b.hot && typeof d.text === 'string') {
          // A proof is minted for one full publication, not just its clock
          // timestamp (two writes can share a millisecond). Object restart,
          // another writer, expiry and oversized markers all fail closed.
          const live=this.profileProof;
          const proof=now>=d.at && live?.at===d.at && live?.text===d.text ? live.id : null;
          const headers={'x-profile-until':String(d.at+DOC_FRESH_MS)};
          if(proof)headers['x-profile-proof']=proof;
          if (proof && b.ifProfile===proof)
            return new Response(null,{status:204,headers});
          return new Response(d.text,{headers:{...headers,'x-profile-text':'1'}});
        }
      }
      return Response.json(d && now - d.at < DOC_FRESH_MS ? { has: true, gone: !!d.gone, text: d.text } : { has: false });
    }
    if (b.op === "doc_put" && DOC_KEYS.includes(b.name)) {
      // A late completion cannot resurrect a proof after another writer
      // retired it. On overlap or restart fall back to comparing KV.
      if (b.name==='profiles' && b.writer && b.writer!==this.profileWriter) {
        this.profileProof=null;
        this.profileWriter=null;
        // The KV mutation landed without a retirement lease. Neither hot
        // nor locked reads may use the previous text. Ordinary late writer
        // IDs must not delete a newer writer's document.
        if(b.writer==='retirement-missed')await this.state.storage.delete('doc:profiles');
        return Response.json({ok:false});
      }
      const proof=b.name==='profiles'?crypto.randomUUID():null;
      if(proof)this.profileProof=null;
      if (b.gone) await this.state.storage.put(`doc:${b.name}`, { gone: true, at: now });
      else if (typeof b.text === "string" && b.text.length <= DOC_MAX &&
          (b.name !== 'profiles' || b.text.length <= 500000 || new TextEncoder().encode(b.text).length <= DOC_MAX)) {
        await this.state.storage.put(`doc:${b.name}`, { text: b.text, at: now });
        if(proof && (!b.writer || b.writer===this.profileWriter)){
          this.profileProof={id:proof,at:now,text:b.text};
          return Response.json({ok:true,proof});
        }
      }
      else if (b.name === 'profiles' && typeof b.text === 'string') {
        // Stop/disable must not silently fall back to an older edge copy.
        const required = JSON.parse(b.text)?.updated_at;
        if (required) await this.state.storage.put('doc:profiles',{required,at:now});
        else await this.state.storage.delete('doc:profiles');
      }
      else await this.state.storage.delete(`doc:${b.name}`); // too big / unknown: KV only
      return Response.json({ ok: true });
    }
    // Weekly admin-event files: the queue of events not yet in the repository (one stored value, "ev"). It is used
    // only on the object instance named EV_INSTANCE - NOT the "auth" instance that sign-in, refresh, revoke and the
    // state lock use - so queue work can never make a sign-in wait. The steps are evApply (admin-events.js); the
    // time and new ids are given here, not by the caller.
    if (b.op === "ev") {
      let out = { error: "bad op" };
      await this.state.blockConcurrencyWhile(async () => {
        const args = b.args && typeof b.args === "object" ? b.args : {};
        const r = evApply(await this.state.storage.get("ev"), { ...args, now: Number.isFinite(b.test_now) ? b.test_now : now, new_id: crypto.randomUUID() });
        if (r.changed) await this.state.storage.put("ev", r.state);
        out = r.out;
      });
      return Response.json(out);
    }
    return Response.json({ error: "bad op" }, { status: 400 });
  }
  async sweep(now) {
    const list = await this.state.storage.list({ prefix: "code:", limit: 200 });
    for (const [k, v] of list) if (!v || v.exp < now) await this.state.storage.delete(k);
    const gl = await this.state.storage.list({ prefix: "grant:", limit: 200 });
    for (const [k, v] of gl) if (String(k).startsWith("grant:") && (!v || (v.exp_at && v.exp_at < now))) await this.state.storage.delete(k);
  }
}

// The KV part of a refresh (inside the object, or directly without it). b = {gid, client, presented, next, ttl_s}.
// store = the object's storage: it keeps its own copy of each grant it rotated ("grant:<gid>", {grant, exp_at}),
// read before KV, because KV is eventually consistent and may still return an older grant.
async function loadGrant(env, gid, store, now) {
  if (store) {
    const c = await store.get(`grant:${gid}`);
    if (c && c.gone) return null;
    if (c && c.grant && !(c.exp_at && c.exp_at < now)) return c.grant;
  }
  return env.STATE.get(`oauth_grant:${gid}`, "json");
}
// Only legacy grants lack a full-ID binding. Never retry a digest mismatch using the prefix.
export function matchesGrantClient(grant, b) {
  if (!grant || typeof b.client !== 'string' || grant.client_id !== b.client) return false;
  return grant.client_sha256 === undefined ||
    (typeof b.client_sha256 === 'string' && /^[a-f0-9]{64}$/.test(b.client_sha256) && grant.client_sha256 === b.client_sha256);
}

async function dropGrant(env, gid, store, now) {
  await env.STATE.delete(`oauth_grant:${gid}`);
  if (store) await store.put(`grant:${gid}`, { gone: true, exp_at: now + 30 * 86400000 });
}
export async function refreshKV(env, b, now = Date.now(), store = null) {
  const key = `oauth_grant:${b.gid}`;
  const grant = await loadGrant(env, b.gid, store, now);
  if (!matchesGrantClient(grant, b)) return { ok: false };
  const r = rotate(grant, b.presented, b.next, now);
  if (r.reuse) { await dropGrant(env, b.gid, store, now); return { ok: false, reuse: true }; }
  if (!r.ok) return { ok: false };
  grant.last_used = new Date(now).toISOString();
  if (b.idle_days !== undefined) grant.idle_days = b.idle_days;
  await env.STATE.put(key, JSON.stringify(grant), b.ttl_s > 0 ? { expirationTtl: b.ttl_s } : {});
  if (store) await store.put(`grant:${b.gid}`, { grant, exp_at: b.ttl_s > 0 ? now + b.ttl_s * 1000 : 0 });
  return { ok: true, grant };
}

// Only the Worker can assert verifiedAccess, after verifying the signed access token.
// Both paths check the newest client binding and serialize dropGrant with rotation.
export async function revokeKV(env, b, store = null, now = Date.now()) {
  const grant = await loadGrant(env, b.gid, store, now);
  if (!matchesGrantClient(grant, b) || (b.verifiedAccess !== true && !hashValid(grant, b.hash, now))) return { ok: false };
  await dropGrant(env, b.gid, store, now);
  return { ok: true };
}

// ---- callers (fall back to KV when the binding is missing) ----
function stub(env) {
  try { return env.AUTH_GUARD ? env.AUTH_GUARD.get(env.AUTH_GUARD.idFromName("auth")) : null; } catch { return null; }
}
async function call(env, body) {
  const s = stub(env);
  if (!s) return null;
  try {
    const r = await s.fetch("https://auth-guard/", { method: "POST", body: JSON.stringify(body) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
export const guardWarning='guard not confirmed: some isolates may serve the previous profile for up to 120 s';
export const profileNotice=Symbol('profile save notice');
// A partition may leave the DO alive. The next profile read from an
// isolate that observed it must revoke the old proof before comparison.
export const recoveringGuards=new WeakSet();
async function boundedGuard(promise, ms = 1500) {
  let timer;
  try {return await Promise.race([promise,new Promise(resolve=>{
    timer=setTimeout(()=>resolve(null),ms);
  })]);} finally {clearTimeout(timer);}
}
async function retireProfile(env) {
  if (!env.AUTH_GUARD) return;
  const ack=await boundedGuard(call(env,{op:'profile_retire'}));
  if(ack?.ok && ack.writer)return ack.writer;
  recoveringGuards.add(env.AUTH_GUARD);
}
async function warnProfileSave(env) {
  recoveringGuards.add(env.AUTH_GUARD);
  if(env[profileNotice])env[profileNotice].warning=guardWarning;
  else {
    // Non-admin writes have no admin document to piggyback on.
    console.warn(guardWarning);
    await boundedGuard(evCall(env,{op:'add',events:[{
      at:new Date().toISOString(),id:crypto.randomUUID(),text:guardWarning
    }]}));
  }
  return {guardSaved:false,warning:guardWarning};
}

// The only profiles KV put, including raw Book publication and repair.
// Recheck the emergency Stop fence after the asynchronous retirement.
export async function putProfiles(env,text,options,canPublish) {
  const raw=env.__rawState || env.STATE;
  const writer=env.AUTH_GUARD ? await retireProfile(env) : undefined;
  if (canPublish && !canPublish()) throw Error('Profile publication fenced');
  const result=await raw.put('profiles',text,options);
  if (!env.AUTH_GUARD) return result;
  // Never downgrade to a legacy, writer-less publication on lost ack.
  // A live guard rejects the non-UUID sentinel and drops any old proof.
  const ack=await boundedGuard(call(env,{op:'doc_put',name:'profiles',writer:writer||'retirement-missed',text:typeof text==='string'?text:null}));
  if(!writer || ack?.ok!==true)return warnProfileSave(env);
  return {guardSaved:true,proof:ack.proof};
}

const kvStore = (env) => ({
  get: (k) => env.STATE.get(`guard:${k}`, "json"),
  put: (k, v) => env.STATE.put(`guard:${k}`, JSON.stringify(v), { expirationTtl: 3600 }),
  delete: (k) => env.STATE.delete(`guard:${k}`),
});
// Without a responding Durable Object, keep failures local to this isolate
// and namespace. Do not spend a KV write for each refused login.
const localFailures = new WeakMap();
function failureStore(env) {
  const key = env.__rawState || env.STATE || env;
  let entries = localFailures.get(key);
  if (!entries) localFailures.set(key, entries = new Map());
  return {
    get: k => entries.get(k),
    put(k,v) {
      if (entries.size >= 4096 && !entries.has(k)) {
        const cutoff = Date.now() - FAIL_WINDOW_MS;
        for (const [id,c] of entries) if (id !== TRUST_KEY && c.since < cutoff) entries.delete(id);
        if (entries.size >= 4096) {
          const oldest = [...entries.keys()].find(id => id.includes(':ip:'));
          entries.delete(oldest);
        }
      }
      entries.set(k,v);
    },
    delete: k => entries.delete(k),
  };
}
export class GuardUnavailable extends Error {}
async function grantCall(env, body) {
  const result = await call(env, body);
  if (typeof result?.ok !== 'boolean') throw new GuardUnavailable();
  return result;
}

// A fresh disable or rotation takes precedence over a stale KV passcode.
export async function approvalAdmin(env) {
  if (env.AUTH_GUARD) {
    const d = await boundedGuard(call(env, { op: 'doc_get', name: 'admin' }));
    if (d?.has) return d.gone ? null : JSON.parse(d.text);
    if (d?.has !== false) return null;
  }
  return env.STATE.get('admin', 'json');
}

export const guard = {
  async check(env, kind, ip) {
    if (!env.AUTH_GUARD) return failCheck(failureStore(env),kind,ip);
    return (await call(env,{op:'fail_check',kind,ip})) || {locked:true,left:0,retry_ms:60000};
  },
  async success(env, kind, ip) {
    if (!env.AUTH_GUARD) return loginSuccess(failureStore(env),kind,ip);
    await call(env,{op:'login_success',kind,ip});
  },
  async fail(env, kind, ip) { return (await call(env, { op: "fail_add", kind, ip })) || failAdd(failureStore(env), kind, ip); },
  async clear(env, kind, ip) { if (!(await call(env, { op: "fail_clear", kind, ip }))) await failClear(failureStore(env), kind, ip); },
  async claim(env, g, exp) {
    if (!env.AUTH_GUARD) return claimCode(kvStore(env), g, exp);
    return (await grantCall(env, { op: 'claim_code', g, exp })).ok;
  },
  async refresh(env, b) { return env.AUTH_GUARD ? grantCall(env, { ...b, op: 'refresh' }) : refreshKV(env, b); },
  async revoke(env, b) { return env.AUTH_GUARD ? grantCall(env, { ...b, op: 'revoke' }) : revokeKV(env, b); },
};

// ---- G9-G12 step 2: the state lock ----
// Every write of "profiles" / "admin" also goes to the object (wrapState, set up once per request in index.js), and
// inside withStateLock reads of those keys come from the object's copy while it is fresher than KV can be. So two saves
// never interleave, and a save can't be undone by a later save that started from an older KV copy.
function view(env, raw, locked) {
  const typed = (text, o) => {
    if (text === null || text === undefined) return null;
    const t = typeof o === "string" ? o : o && o.type;
    return t === "json" ? JSON.parse(text) : text;
  };
  return new Proxy(raw, {
    get(t, p) {
      if (p === "get") return async (k, o) => {
        if (locked && DOC_KEYS.includes(k)) {
          const read = call(env, { op: 'doc_get', name: k });
          const d = env.__stopDeadline ? await boundedGuard(read, Math.max(0, env.__stopDeadline - Date.now())) : await read;
          if (d && d.has) return d.gone ? null : typed(d.text, o);
        }
        return t.get(k, o);
      };
      if (p === "put") return async (k, v, o) => {
        if (k==='profiles') return putProfiles(env,v,o);
        await t.put(k, v, o);
        if (DOC_KEYS.includes(k)) {
          const write = call(env, { op: 'doc_put', name: k, text: typeof v === 'string' ? v : null });
          if (env.__stopDeadline) await boundedGuard(write, Math.max(0, env.__stopDeadline - Date.now()));
          else await write;
        }
      };
      if (p === "delete") return async (k) => {
        const writer=k==='profiles' ? await retireProfile(env) : undefined;
        await t.delete(k);
        if(k==='profiles'){
          const ack=await boundedGuard(call(env,{op:'doc_put',name:k,gone:true,writer:writer||'retirement-missed'}));
          if(!writer || !ack?.ok)return warnProfileSave(env);
          return;
        }
        if (DOC_KEYS.includes(k)) await call(env, { op: "doc_put", name: k, gone: true });
      };
      const v = t[p];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}
function derive(env, raw, locked) {
  const e = Object.create(env); // bindings, secrets and settings stay on the prototype
  e.STATE = view(env, raw, locked);
  e.__rawState = raw;
  e.__stateLocked = locked;
  return e;
}
export function wrapState(env) {
  if (!env || !env.STATE || !env.AUTH_GUARD || env.__rawState) return env;
  return derive(env, env.STATE, false);
}
export async function withStateLock(env, fn) {
  if (!env || !env.STATE || !env.AUTH_GUARD || env.__stateLocked) return fn(env); // no object, or already held
  const raw = env.__rawState || env.STATE;
  const stop = Number.isFinite(env.__stopDeadline);
  const wait = stop ? Math.max(0, env.__stopDeadline - Date.now()) : LOCK_WAIT_MS;
  const release = token => call(env, { op: 'unlock', name: 'state', token });
  let token;
  if (wait > 0) {
    const pending = call(env, { op: 'lock', name: 'state', wait_ms: wait });
    const got = await boundedGuard(pending, stop ? wait : wait + 1500);
    token = got?.token;
    if (!got) void pending.then(late => late?.token && release(late.token));
  }
  if (!token && env.__adminWrite && !stop) throw new GuardUnavailable();
  try { return await fn(derive(env, raw, true)); }
  finally { if (token) await boundedGuard(release(token)); }
}
// Phase 0b (gaAA01 review S3): a named lock OTHER than "state" (agent sign-ins never wait on it). Used to keep the
// admin page's slow saves (GitHub variables, runner calls) in order with each other.
export async function withNamedLock(env, name, fn, ttl_ms = 60000, wait_ms = 25000) {
  if (!env || !env.AUTH_GUARD || name === "state") return fn(env);
  const got = await call(env, { op: "lock", name, ttl_ms, wait_ms });
  const token = got && got.token;
  try { return await fn(env); }
  finally { if (token) await call(env, { op: "unlock", name, token }); }
}
export const clientIp = (request) => request.headers.get("cf-connecting-ip") || "unknown";

// ---- weekly admin-event files: the queue ----
// evCall(env, args) -> the step's answer, or null when the queue could not be reached (the caller tries again
// later; nothing is taken as done). With the AUTH_GUARD binding every step runs inside an object of the same
// class but ANOTHER instance (EV_INSTANCE): its own storage, its own request line. Nothing here touches the "auth"
// instance or the state lock. Without the binding (local mode, tests) the same steps run on a copy in this
// isolate's memory: no KV key, not kept across restarts.
export const EV_INSTANCE = "admin-events";
let evMem = new WeakMap();
export function _resetEvMemory() { evMem = new WeakMap(); }
export async function evCall(env, args, testNow) {
  if (!env) return null;
  if (env.AUTH_GUARD) {
    try {
      const st = env.AUTH_GUARD.get(env.AUTH_GUARD.idFromName(EV_INSTANCE));
      const r = await st.fetch("https://auth-guard/", { method: "POST", body: JSON.stringify({ op: "ev", args, ...(Number.isFinite(testNow) ? { test_now: testNow } : {}) }) });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  }
  const key = env.__rawState || env.STATE;
  if (!key || typeof key !== "object") return null;
  try {
    const r = evApply(evMem.get(key), { ...args, now: Number.isFinite(testNow) ? testNow : Date.now(), new_id: crypto.randomUUID() });
    if (r.changed) evMem.set(key, r.state);
    return JSON.parse(JSON.stringify(r.out));
  } catch { return null; }
}
