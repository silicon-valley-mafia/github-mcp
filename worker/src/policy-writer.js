import {markDeferred} from './cron-state.js';
// No environment variable selects a writer. The private adapter is installed
// on a derived env only after an authoritative writer read. The Book
// confirms the actual mode on each writer read. Never cache mode in KV.
const source = Symbol('policy writer');
const candidate = Symbol('policy mode lookup');
const notice = Symbol('policy publication');
const classicBases = new WeakMap();
export function routeScope(env,resolve) {
  const scope=Object.create(env);
  Object.defineProperty(scope,candidate,{value:resolve});
  Object.defineProperty(scope,notice,{value:{pending:false}});
  return scope;
}
export function routed(env) { return !!env[candidate]; }
export function publishing(env) { return !!env[notice]?.pending; }
// A missing binding must not disable the existing offline emergency path.
async function markStop(book,data) {
  let ready;
  try { ready=await book?.markStop?.(data.updated_at); } catch { return; }
  if (ready===false) throw new PolicyError('policy write still in flight; retry Stop',503);
}
export async function guardedPut(data,text,put,kind) {
  const old=classicBases.get(data);
  if (!old) return put(text);
  let token;
  try { token=await old.book.beginClassic(old.epoch); }
  catch { if (kind!=='stop') throw new PolicyError(); }
  if (!token) {
    if (kind!=='stop') throw new Retry();
    await markStop(old.book,data);
    data.policy_stop=data.paused.at;
    return put(JSON.stringify(data));
  }
  let digest;
  try {
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
    const sha=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
    await put(text);digest=sha;
  } finally {
    try { await old.book.endClassic(token,digest); } catch { /* an unresolved interlock blocks the flip */ }
  }
}
const bases = new WeakMap();
const unavailable = 'policy storage unavailable, nothing changed';
const conflict = 'changed meanwhile, nothing saved';
export class PolicyError extends Error {
  constructor(message=unavailable,status=503) { super(message); this.status=status; }
}
class Retry extends PolicyError { constructor(){super(conflict,409);} }
export function writerScope(env,resolve) {
  const scope=Object.create(env);
  Object.defineProperty(scope,source,{value:resolve});
  return scope;
}
export function hasWriter(env) { return !!env[source] || routed(env); }
export function replayPolicy(env,fn) {
  if (!hasWriter(env)) return fn();
  return (async()=>{
    for (let attempt=0;;attempt++) {
      try { return await fn(attempt); }
      catch (err) { if (!(err instanceof Retry) || attempt===3) throw err; }
    }
  })();
}
export async function readForWrite(env,classic,stop=false) {
  let snapshot,book;
  try {
    book=(env[source] || env[candidate])(env);
    snapshot=await book.writerRead(stop);
    if (snapshot.mode==='kv'||snapshot.mode==='follow') {
      const data=await classic(env);
      classicBases.set(data,{book,epoch:snapshot.epoch});
      return data;
    }
    if (snapshot.fenced && !stop) throw new PolicyError('live copy differs',409);
    if (snapshot.mode!=='book'||snapshot.fenced||!snapshot.digest) throw new PolicyError();
    const data=JSON.parse(snapshot.text);
    if (!data?.connections) throw new PolicyError();
    const selected=env[source] ? env : writerScope(env,()=>book);
    bases.set(data,{book:selected[source](selected),digest:snapshot.digest});
    return data;
  } catch (error) {
    if (!stop) throw error instanceof PolicyError ? error : new PolicyError();
    // A cached pre-flip AuthGuard row can be older than a Book publication.
    const data=await classic(env.__rawState ? Object.assign(Object.create(env),{STATE:env.__rawState}) : env);
    bases.set(data,{emergency:true,book});
    return data;
  }
}
export function bookBase(data) { return bases.get(data); }
export async function bookPut(env,kind,data,text,base,put) {
  let result;
  if (kind==='stop') await markStop(base.book,data);
  if (!base.emergency) {
    try { result=await base.book.commit(base.digest,text,kind); }
    catch { if (kind!=='stop') throw new PolicyError('save outcome unknown; compare copies before retrying',503); }
    if (result?.committed) {
      base.digest=result.digest;
      if (kind!=='stop'||!result.publish_pending) {
        if (env[notice]) env[notice].pending=!!result.publish_pending;
        return result;
      }
    } else if (result?.code==='base_changed' && !(kind==='stop' && env.__lastPolicyAttempt)) throw new Retry();
    else if (result?.code==='fenced' && kind!=='stop') throw new PolicyError('live copy differs',409);
  }
  if (kind!=='stop'||!data.paused?.at) throw new PolicyError();
  // The disabled Book head may have committed but failed publication.
  // Re-arm the guard before writing the emergency KV copy.
  if (!base.emergency) await markStop(base.book,data);
  data.policy_stop=data.paused.at;
  await put(JSON.stringify(data));
  return {committed:true,published:true,emergency:true};
}
// Queue one key per sign-in to avoid a lost read/modify/write of a shared list.
// This queue cannot issue a grant. Recovery separately checks the live grant.
export const pendingPrefix='policy_registration:';
export async function queueRegistration(env,conn,gid,via) {
  await env.STATE.put(pendingPrefix+conn,JSON.stringify({gid,via}),{expirationTtl:30*86400});
  await markDeferred(env);
}
