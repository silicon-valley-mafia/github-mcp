// No queue of raw requests. Only validated audit projections cross this boundary.
import { pcConnectionId } from './pc-provider.js';
import { projectInboxEvent } from './pc-audit-inbox.js';

export const inboxOn = env => env.PC_PROVIDER === 'on' && env.PC_AUDIT_INBOX === 'on' &&
  String(env.AUDIT || 'on').toLowerCase() !== 'off';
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

async function deliver(ns, name, event, state, start, end) {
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
    if (fraction === 0.8) missed = event.n || 1;
  }
  // If the object itself is unavailable there is no second durable service. Carry a bounded
  // count only (never content) to the next call for this inbox. A lost ack may over-count.
  missed += debt.get(name) || 0;
  if (!missed) return;
  debt.delete(name);
  const gap = await until(end, () => stub().archiveGap(missed));
  if (!gap?.ok) remember(debt,name,(debt.get(name) || 0)+missed);
}

export async function sendRefusal(env, body, budget = 1500) {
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
    // Sanitize locally, before a rejected submit would already have committed a gap.
    if (projectInboxEvent(event).code) {
      event.body = {...body,path:'[removed]',branch:'[removed]'};
      if (projectInboxEvent(event).code) event.body = {at,conn:body.conn,decision:body.decision,code:body.code};
    }
    const {at:time,trace,...fields} = event.body;
    const bucket = time.slice(0,connection ? 16 : 13);
    const key = JSON.stringify([name,fields]);
    const state = windows.get(key) || {pressureUntil:0};
    if (state.bucket !== bucket) Object.assign(state,{bucket,seen:0,pending:null});
    remember(windows,key,state);
    const send = n => deliver(ns,name,n === 1 ? event : {...event,n,at_least:true},state,start,end);
    // Each waiter has its own deadline even if the request owning a shared batch is cancelled.
    if (++state.seen > 20 || state.pressureUntil > start || !connection) {
      if (state.pending?.expires <= start) state.pending = null;
      const done = batch(state,send);
      if (state.pending) state.pending.expires ??= end;
      await until(end, () => done);
    }
    else await send(1);
  } catch { /* telemetry must not replace the original reply */ }
}

export function unauthenticated(env, request, tool = 'mcp') {
  return sendRefusal(env,{at:new Date().toISOString(),tool,
    code:request.headers.has('authorization') ? 'bad_key' : 'missing_key'});
}
