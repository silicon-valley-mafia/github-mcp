// Only plain data crosses requests. Never share a pending I/O promise, timer,
// request, Response or execution context between Worker invocations.
let bindings = new WeakMap();
export function resetBursts() { bindings = new WeakMap(); }
function state(env, role) {
  const raw = env.__rawState || env.STATE;
  if (!bindings.has(raw)) bindings.set(raw, {a:{},b:{}});
  return bindings.get(raw)[role];
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Each waiter owns its own deadline. One reader per tick, including after a
// cancelled leader. The existing runner memo is the registration/forget fence.
export async function waitShared(env, role, current, read) {
  const until = Date.now() + Number(env.WAKE_WAIT_MS ?? 40000);
  const interval = Math.max(1, Number(env.WAKE_POLL_MS ?? 3000) || 1);
  const slot = state(env,role);
  slot.next ??= Date.now() + interval;
  while (Date.now() < until) {
    const now = Date.now();
    const known = current();
    if (known) return known;
    if (now < slot.next) {
      await sleep(Math.min(until-now, slot.next-now, slot.reading ? 50 : interval));
      continue;
    }
    slot.next = now + interval;
    const ticket = slot.reading = {};
    let timer;
    try {
      const result = await Promise.race([read(), new Promise(resolve => {
        timer = setTimeout(() => resolve(null), Math.max(0,until-Date.now()));
      })]);
      if (Date.now() >= until) return null;
      if (result && current()) return current();
    } finally {
      clearTimeout(timer);
      if (slot.reading === ticket) slot.reading = null;
    }
  }
  return null;
}

// A synchronous lease prevents a claim stampede before the first DO reply.
// The DO remains authoritative across isolates.
export async function claimOnce(env, role, claim) {
  const slot = state(env,role);
  const now = Date.now();
  if (slot.claim > now) return {granted:false};
  const lease = slot.claim = now + 3000;
  try { return await claim(); }
  finally { if (slot.claim === lease) slot.claim = 0; }
}

// One incident for a specific registration. Never use a URL as a generation.
// Followers wait on their own timers; an abandoned leader cannot pin a slot.
export async function incident(env, role, runner, attempts, probe, recover, signal) {
  async function check() {
    for (let i=0;i<attempts;i++) if (await probe()) return true;
    return false;
  }
  if (!runner.gen) return await check() ? null : recover();
  const slot = state(env,role);
  const records = slot.records ??= new Map();
  const key = runner.gen;
  for (;;) {
    const now = Date.now();
    const prior = records.get(key);
    if (!prior || now >= prior.until) break;
    if (prior.done) return prior.answer;
    await sleep(Math.min(50,prior.until-now));
  }
  if (records.size >= 16) records.delete(records.keys().next().value);
  // Only the leader owns a timer. If its request vanishes without an abort
  // notification, the heartbeat stops and a follower can take over.
  const entry = {until:Date.now()+500};
  records.set(key,entry);
  const release = () => {
    clearInterval(heartbeat);
    if (records.get(key)===entry) records.delete(key);
  };
  const limit = Date.now()+35000;
  const heartbeat = setInterval(()=>{
    if (records.get(key)!==entry || Date.now()>=limit) return clearInterval(heartbeat);
    entry.until=Date.now()+500;
  },100);
  signal?.addEventListener('abort',release,{once:true});
  try {
    if (signal?.aborted) throw signal.reason;
    const alive = await check();
    if (signal?.aborted) throw signal.reason;
    if (records.get(key)!==entry) return alive ? null : 'already-starting';
    const answer = alive ? null : await recover();
    Object.assign(entry,{done:true,answer,until:Date.now()+(alive || answer?.startsWith('error') ? 2000 : 15000)});
    return answer;
  } finally {
    clearInterval(heartbeat);
    signal?.removeEventListener('abort',release);
    if (!entry.done) release();
  }
}

// Store only the unfiltered catalogue. Caller-specific policy, icons, App
// visibility and listing mode still run independently on every result miss.
export function orderedTools(env,catalog,wake) {
  if (!Array.isArray(catalog?.tools)) return [wake];
  const slot = state(env,'a');
  if (catalog.hash && slot.ordered?.hash === catalog.hash) return slot.ordered.tools;
  const tools = catalog.tools.slice();
  if (!tools.some(t=>t.name===wake.name)) tools.push(wake);
  tools.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  Object.freeze(tools);
  if (catalog.hash) slot.ordered = {hash:catalog.hash,tools};
  return tools;
}

// Drop the entire LRU on catalog replacement, even for the same hash.
export function listSlot(env, catalog, parts) {
  const slot = state(env,'a');
  const key = JSON.stringify([catalog.hash,...parts]);
  if (slot.catalog !== catalog) {
    slot.catalog = catalog;
    slot.lists = new Map();
  }
  const lists = slot.lists;
  const entry = lists.get(key) ?? {};
  lists.delete(key);
  lists.set(key,entry);
  if (lists.size > 8) lists.delete(lists.keys().next().value);
  return entry;
}

export function listResponse(id, text) {
  // Only the result is shared. IDs can be strings containing JSON syntax.
  return new Response(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${text}}`, {
    headers:{'content-type':'application/json','cache-control':'no-store'}
  });
}
