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
export async function incident(env, role, runner, attempts, probe, recover) {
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
  const entry = {until:Date.now()+35000};
  records.set(key,entry);
  try {
    const alive = await check();
    const answer = alive ? null : await recover();
    Object.assign(entry,{done:true,answer,until:Date.now()+(alive || answer?.startsWith('error') ? 2000 : 15000)});
    return answer;
  } finally {
    if (!entry.done && records.get(key)===entry) records.delete(key);
  }
}

// Identity also fences same-hash replacements. A single bounded slot keeps
// the largest catalog from multiplying by the number of callers.
export function listSlot(env, catalog, parts) {
  const slot = state(env,'a');
  const key = JSON.stringify([catalog.hash,...parts]);
  if (slot.list?.catalog === catalog && slot.list.key === key) return slot.list;
  return slot.list = {catalog,key};
}

export function listResponse(id, text) {
  // Only the result is shared. IDs can be strings containing JSON syntax.
  return new Response(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${text}}`, {
    headers:{'content-type':'application/json','cache-control':'no-store'}
  });
}
