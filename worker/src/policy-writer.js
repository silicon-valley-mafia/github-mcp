// No environment variable selects a writer. The private adapter is installed
// on a derived env by the cutover layer (fixtures only in 4.5a). The Book
// confirms the actual mode on each writer read. Never cache mode in KV.
const source = Symbol('policy writer');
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
export function hasWriter(env) { return !!env[source]; }
export function replayPolicy(env,fn) {
  if (!hasWriter(env)) return fn();
  return (async()=>{
    for (let attempt=0;;attempt++) {
      try { return await fn(); }
      catch (err) { if (!(err instanceof Retry) || attempt===3) throw err; }
    }
  })();
}
export async function readForWrite(env,classic,stop=false) {
  let snapshot,book;
  try {
    book=env[source](env);
    snapshot=await book.writerRead();
    if (snapshot.mode==='kv'||snapshot.mode==='follow') return classic(env);
    if (snapshot.fenced && !stop) throw new PolicyError('live copy differs',409);
    if (snapshot.mode!=='book'||snapshot.fenced||!snapshot.digest) throw new PolicyError();
    const data=JSON.parse(snapshot.text);
    if (!data?.connections) throw new PolicyError();
    bases.set(data,{book,digest:snapshot.digest});
    return data;
  } catch (error) {
    if (!stop) throw error instanceof PolicyError ? error : new PolicyError();
    const data=await classic(env);
    bases.set(data,{emergency:true});
    return data;
  }
}
export function bookBase(data) { return bases.get(data); }
export async function bookPut(env,kind,data,text,base,put) {
  let result;
  if (!base.emergency) {
    try { result=await base.book.commit(base.digest,text,kind); }
    catch { if (kind!=='stop') throw new PolicyError(); }
    if (result?.committed) {
      base.digest=result.digest;
      if (kind!=='stop'||!result.publish_pending) return result;
    } else if (result?.code==='base_changed') throw new Retry();
    else if (result?.code==='fenced' && kind!=='stop') throw new PolicyError('live copy differs',409);
  }
  if (kind!=='stop'||!data.paused?.at) throw new PolicyError();
  data.policy_stop=data.paused.at;
  await put(JSON.stringify(data));
  return {committed:true,published:true,emergency:true};
}
// Queue one key per sign-in to avoid a lost read/modify/write of a shared list.
// This queue cannot issue a grant. Recovery separately checks the live grant.
export const pendingPrefix='policy_registration:';
export async function queueRegistration(env,conn,gid,via) {
  await env.STATE.put(pendingPrefix+conn,JSON.stringify({gid,via}),{expirationTtl:30*86400});
}
