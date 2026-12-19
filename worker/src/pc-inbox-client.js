// No queue of raw requests. Only validated audit projections cross this boundary.
import { pcConnectionId } from './pc-provider.js';
import { projectInboxEvent } from './pc-audit-inbox.js';

export const inboxOn = env => env.PC_PROVIDER === 'on' && env.PC_AUDIT_INBOX === 'on' &&
  String(env.AUDIT || 'on').toLowerCase() !== 'off';
export function peerInbox(env,id) {
  if (!inboxOn(env)) return null;
  const ns=env.PC_INBOX;
  return ns.get(ns.idFromName('pc:'+id));
}
// Owner routes may still need to recover a seal with the archive switch off.
export function ownerInbox(env,name) {
  if (!inboxOn(env)) return null;
  return env.PC_INBOX.get(env.PC_INBOX.idFromName(name));
}
const counted = new Set(['inbox_full','bad_record','too_large']);
const windows = new Map();
const debt = new Map();
const remember = (map,key,value) => {
  if (!map.has(key) && map.size >= 256) map.delete(map.keys().next().value);
  map.set(key,value);
};

async function until(end, operation) {
  const ms = end - Date.now();
  if (ms <= 0) return null;
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(operation),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); })]);
  } catch { return null; } finally { clearTimeout(timer); }
}

// Concurrent retries share one counted request. Flush even a short final batch before replying:
// never rely on a later incoming request or waitUntil to make the tail durable.
function batch(state, send) {
  if (!state.pending) {
    let release;
    const ready = new Promise(resolve => { release = resolve; });
    const group = {n:0,release};
    state.pending = group;
    const timer = setTimeout(release, 25);
    group.done = ready.then(() => {
      clearTimeout(timer);
      if (state.pending === group) state.pending = null;
      return send(group.n);
    });
  }
  const group = state.pending;
  if (++group.n === 10) { state.pending = null; group.release(); }
  return group.done;
}

const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
const carry = (name,n) => remember(debt,name,(debt.get(name) || 0)+n);

function lateGap(ctx,stub,name,n) {
  console.error(`PC inbox gap unconfirmed: inbox=${name} count=${n}`);
  if (!ctx?.waitUntil) { carry(name,n); return; }
  // This task owns just its count. A concurrent submit cannot replay it, and success
  // must not erase a newer failure for the same inbox.
  const task = pause(0).then(async () => {
    const gap = await until(Date.now()+1500, () => stub().archiveGap(n));
    if (!gap?.ok) carry(name,n);
  });
  try { ctx.waitUntil(task); } catch { /* task already scheduled */ }
}

// One fixed-window quota for all untrusted sources in this isolate, including retries.
// Only fixed reason/source pairs are retained, never a request, key, IP or stub.
const anonymous = new Map();
let minute = -1, used = 0, scheduled = -1;
function reserve(limit=6) {
  const now = Math.floor(Date.now()/60000);
  if (minute !== now) { minute = now; used = 0; }
  if (used >= limit) return false;
  used++;
  return true;
}

function flushAnonymous(ns,ctx,closing=false) {
  const tasks = [];
  for (const [key,group] of anonymous) {
    // Keep a slot for the final summary instead of spending all six on singletons.
    if (!reserve(closing ? 6 : 5)) break;
    anonymous.delete(key);
    const start = Date.now();
    const event = group.n === 1 && !group.deferred ? group.event :
      {...group.event,n:group.n,at_least:true};
    tasks.push(deliver(ns,'unattributed',event,{},start,start+1500,ctx,reserve));
  }
  if (anonymous.size && ctx?.waitUntil) {
    const boundary = (minute+1)*60000;
    // Re-arm from a later request if the original timer could outlive waitUntil.
    const slot = Math.floor(Date.now()/20000);
    if (scheduled !== slot) {
      scheduled = slot;
      ctx.waitUntil(pause(Math.min(25000,Math.max(1,boundary-Date.now()))).then(() => {
        if (anonymous.size) return flushAnonymous(ns,null,true);
      }));
    }
  }
  return Promise.all(tasks);
}

function anonymousSubmit(ns,event,ctx) {
  const key = `${event.body.code}:${event.body.tool}`;
  const group = anonymous.get(key) || {event,n:0};
  group.n++;
  anonymous.set(key,group);
  const done = flushAnonymous(ns,ctx);
  if (anonymous.has(key)) group.deferred = true;
  return done;
}

async function deliver(ns, name, event, state, start, end, ctx, retryAllowed) {
  // Reacquire the stub after a disconnect. Same ID on both attempts, including ambiguous timeouts.
  const stub = () => ns.get(ns.idFromName(name));
  const span = end - start;
  let missed = 0;
  for (const fraction of [0.4,0.8]) {
    const r = await until(start + Math.floor(span*fraction), () => stub().submit(event));
    if (r?.ok === true) break;
    if (counted.has(r?.code)) {
      state.pressureUntil = Date.now()+60000;
      break; // already counted by the transaction, never resubmit
    }
    if (fraction === 0.8 || (retryAllowed && !retryAllowed())) {
      missed = event.n || 1;
      break;
    }
  }
  // If the object itself is unavailable there is no second durable service. Carry a bounded
  // count only (never content) to the next call for this inbox. A lost ack may over-count.
  missed += debt.get(name) || 0;
  if (!missed) return;
  debt.delete(name);
  const gap = await until(end, () => stub().archiveGap(missed));
  if (!gap?.ok) lateGap(ctx,stub,name,missed);
}

export async function sendRefusal(env, body, ctx, budget = 1500) {
  if (!inboxOn(env)) return;
  const start = Date.now(), end = start + Math.min(1500,budget);
  try {
    const ns = env.PC_INBOX;
    const connection = body.conn && pcConnectionId(env,body.conn);
    const name = connection ? `pc:${connection}` : 'unattributed';
    const at = body.at;
    if (!connection) {
      // Fixed vocabulary, no supplied name, principal, network address, header or argument.
      const code = ['bad_key','missing_key'].includes(body.code) ? body.code : 'unmapped';
      body = {at,conn:'0000000000000000',decision:'refuse',code,tool:body.tool === 'pc_connect' ? 'pc_connect' : 'mcp'};
    }
    const event = {id:crypto.randomUUID().replaceAll('-',''),at,body};
    if (!connection) {
      await until(end, () => anonymousSubmit(ns,event,ctx));
      return;
    }
    // Sanitize locally, before a rejected submit would already have committed a gap.
    if (projectInboxEvent(event).code) {
      event.body = {...body,path:'[removed]',branch:'[removed]'};
      if (projectInboxEvent(event).code) event.body = {at,conn:body.conn,decision:body.decision,code:body.code};
    }
    const {at:time,trace,...fields} = event.body;
    const bucket = time.slice(0,16);
    const key = JSON.stringify([name,fields]);
    const state = windows.get(key) || {pressureUntil:0};
    if (state.bucket !== bucket) Object.assign(state,{bucket,seen:0,pending:null});
    remember(windows,key,state);
    const send = n => deliver(ns,name,n === 1 ? event : {...event,n,at_least:true},state,start,end,ctx);
    // Each waiter has its own deadline even if the request owning a shared batch is cancelled.
    if (++state.seen > 20 || state.pressureUntil > start) {
      if (state.pending?.expires <= start) state.pending = null;
      const done = batch(state,send);
      if (state.pending) state.pending.expires ??= end;
      await until(end, () => done);
    }
    else await send(1);
  } catch { /* telemetry must not replace the original reply */ }
}

export function unauthenticated(env, request, ctx, tool = 'mcp') {
  return sendRefusal(env,{at:new Date().toISOString(),tool,
    code:request.headers.has('authorization') ? 'bad_key' : 'missing_key'},ctx);
}
