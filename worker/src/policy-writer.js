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
// One shared wait budget for Book RPCs, not five seconds per phase.
async function boundedStop(operation,deadline){
  let timer;
  try{
    return await Promise.race([operation,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('Stop fallback')),Math.max(0,deadline-Date.now()));
    })]);
  }finally{clearTimeout(timer)}
}
async function markStop(book,data,deadline){
  if(Date.now()>=deadline)return false;
  try{return await boundedStop(book?.markStop?.(data.updated_at),deadline)!==false}
  catch{return false}
}
async function emergency(book,data,put){
  data.policy_stop=data.paused.at;
  const text=JSON.stringify(data);
  await put(text);
  try{await boundedStop(book?.confirmStop?.(text),Date.now()+250)}catch{} // KV already stopped
  return {committed:true,published:true,emergency:true};
}
export async function guardedPut(data,text,put,kind) {
  const old=classicBases.get(data);
  if (!old) return put(text);
  let token,call;
  try {
    if(kind==='stop' && Date.now()>=old.deadline)return emergency(old.book,data,put);
    call=kind==='stop'?old.book.beginClassic(old.epoch,old.deadline):old.book.beginClassic(old.epoch);
    token=kind==='stop'?await boundedStop(call,old.deadline):await call;
  }
  catch { if (kind!=='stop') throw new PolicyError(); }
  if (!token) {
    if (kind!=='stop') throw new Retry();
    await markStop(old.book,data,old.deadline);
    try{return await emergency(old.book,data,put)}
    finally{
      // A late reply may carry a token allocated just before the deadline.
      // Release only that token, after the emergency write has settled.
      if(call)Promise.resolve(call).then(late=>late && old.book.endClassic(late)).catch(()=>{});
    }
  }
  let digest;
  try {
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
    const sha=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
    await put(text);digest=sha;
  } finally {
    try {
      const release=old.book.endClassic(token,digest);
      if(kind==='stop')await boundedStop(release,old.deadline);
      else await release;
    } catch { /* an unresolved interlock blocks the flip */ }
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
  const deadline=stop ? env.__stopDeadline ?? Date.now()+5000 : undefined;
  try {
    book=(env[source] || env[candidate])(env);
    if(stop && Date.now()>=deadline)throw new Error('Stop fallback');
    const call=book.writerRead(stop);
    snapshot=stop?await boundedStop(call,deadline):await call;
    if (snapshot.mode==='kv'||snapshot.mode==='follow') {
      const data=await classic(env);
      classicBases.set(data,{book,epoch:snapshot.epoch,deadline});
      return data;
    }
    if (snapshot.fenced && !stop) throw new PolicyError('live copy differs',409);
    if (snapshot.mode!=='book'||snapshot.fenced||!snapshot.digest) throw new PolicyError();
    const data=JSON.parse(snapshot.text);
    if (!data?.connections) throw new PolicyError();
    const selected=env[source] ? env : writerScope(env,()=>book);
    bases.set(data,{book:selected[source](selected),digest:snapshot.digest,deadline});
    return data;
  } catch (error) {
    if (!stop) throw error instanceof PolicyError ? error : new PolicyError();
    // A cached pre-flip AuthGuard row can be older than a Book publication.
    const data=await classic(env.__rawState ? Object.assign(Object.create(env),{STATE:env.__rawState}) : env);
    bases.set(data,{emergency:true,book,deadline});
    return data;
  }
}
export function bookBase(data) { return bases.get(data); }
export async function bookPut(env,kind,data,text,base,put) {
  let result;
  if (kind==='stop' && !await markStop(base.book,data,base.deadline))return emergency(base.book,data,put);
  if (kind==='stop' && Date.now()>=base.deadline)return emergency(base.book,data,put);
  if (!base.emergency) {
    try {
      const call=base.book.commit(base.digest,text,kind);
      result=kind==='stop'?await boundedStop(call,base.deadline):await call;
    }
    catch { if (kind!=='stop') throw new PolicyError('save outcome unknown; compare copies before retrying',503); }
    if (result?.committed) {
      base.digest=result.digest;
      if (kind!=='stop'||!result.publish_pending) {
        if (env[notice]) env[notice].pending=!!result.publish_pending;
        return result;
      }
    } else if (result?.code==='base_changed' && !(kind==='stop' && (env.__lastPolicyAttempt || Date.now()>=base.deadline))) throw new Retry();
    else if (result?.code==='fenced' && kind!=='stop') throw new PolicyError('live copy differs',409);
  }
  if (kind!=='stop'||!data.paused?.at) throw new PolicyError();
  // The disabled Book head may have committed but failed publication.
  // Re-arm the guard before writing the emergency KV copy.
  if (!base.emergency) await markStop(base.book,data,base.deadline);
  return emergency(base.book,data,put);
}
// Queue one key per sign-in to avoid a lost read/modify/write of a shared list.
// This queue cannot issue a grant. Recovery separately checks the live grant.
export const pendingPrefix='policy_registration:';
export async function queueRegistration(env,conn,gid,via) {
  await env.STATE.put(pendingPrefix+conn,JSON.stringify({gid,via}),{expirationTtl:30*86400});
  await markDeferred(env);
}
