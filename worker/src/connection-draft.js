// Opaque version IDs are compared for equality, never ordered as strings.
export function pageBuild(env) {
  const id = env.ADMIN_BUILD?.id;
  return typeof id === 'string' && /^[a-zA-Z0-9._-]+$/.test(id) ? id : 'local-editor-2';
}
// Self-contained: the admin HTML embeds this same implementation.
export function connectionDraft(formatApp, storage = () => globalThis.sessionStorage, revisionOf = () => undefined) {
  const latest = new Map(), outcomes = new Map();
  let generation = 0, current = null, base, revision;
  function freeze(value) {
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  }
  function open(id, profile, rev=revisionOf(id)) {
    revision=rev;
    generation++;
    current = id;
    base = profile && freeze(JSON.parse(JSON.stringify(profile)));
  }
  const drafts = new Map();
  const key = id => 'admin:connection-draft:v1:' + id;
  function remember(fields, exactExpiry, historyAt) {
    if (!current || !base) return false;
    const raw = JSON.stringify({id:current, base, fields, exactExpiry, historyAt,revision});
    drafts.set(current, raw);
    try { storage().setItem(key(current), raw); return true; }
    catch { return false; }
  }
  function restore(id, profile, controls) {
    try {
      const raw = drafts.get(id) ?? storage().getItem(key(id));
      if (!raw) return null;
      const item = JSON.parse(raw);
      const matches = (obj, model) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
        Object.keys(model).length === Object.keys(obj).length && Object.keys(model).every(k => Object.hasOwn(obj,k));
      if (item?.id !== id || !matches(item.base,profile) || !matches(item.fields,controls) ||
          Object.keys(controls).some(k => typeof controls[k] !== typeof item.fields[k]) ||
          (item.exactExpiry != null && (typeof item.exactExpiry !== 'string' || !Number.isFinite(Date.parse(item.exactExpiry)))) ||
          (item.historyAt != null && typeof item.historyAt !== 'string')) return null;
      item.stale=!equal(item.base,profile);
      if(!item.stale)open(id,profile,item.revision);
      drafts.set(id,raw);
      return item;
    } catch { return null; }
  }
  function saved(ticket) {
    // Remove the submitted snapshot, even after switching panels. Only a
    // genuinely newer edit of the same row may survive a successful reply.
    if(latest.get(ticket.id)!==ticket)return;
    const newer=drafts.get(ticket.id);
    discard(ticket.id);
    if(newer && newer!==ticket.snapshot && !owns(ticket)) {
      drafts.set(ticket.id,newer);
      try{storage().setItem(key(ticket.id),newer);}catch{}
    }
  }
  function discard(id){
    if(!id)return;
    drafts.delete(id);
    try{storage().removeItem(key(id));}catch{}
  }
  function clearAll(){
    generation++;latest.clear();outcomes.clear();drafts.clear();current=null;base=null;
    try{
      const store=storage();
      for(let i=store.length-1;i>=0;i--){
        const name=store.key(i);
        if(name?.startsWith('admin:connection-draft:'))store.removeItem(name);
      }
    }catch{}
  }
  function submit(id) {
    const ticket = {id, generation, base, snapshot:drafts.get(id)};
    latest.set(id, ticket);
    return ticket;
  }
  function owns(ticket) {
    return current === ticket.id && generation === ticket.generation && latest.get(current) === ticket;
  }
  function comparable(key, value) {
    if (key === 'calls_per_minute' && value != null && value !== '') return Number(value);
    if (key === 'oauth_idle_days' && value != null) return value === 'off' ? 0 : Number(value);
    if (key === 'full_app') return formatApp(value);
    if (['extra_tokens','workflow_writes','token_access'].includes(key) && typeof value === 'string') {
      if (!['off','on','default','all','none'].includes(value)) return value.split(',').map(x=>x.trim()).filter(Boolean);
    }
    return value;
  }
  const same = (k,a,b) => JSON.stringify(comparable(k,a)) === JSON.stringify(comparable(k,b));
  const equal = (a,b) => !!a && !!b && Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(k=>Object.hasOwn(b,k) && same(k,a[k],b[k]));
  function differences(original,mine,theirs) {
    return [...new Set([...Object.keys(original),...Object.keys(theirs)])].filter(k=>
      !same(k,original[k],theirs[k]) && !same(k,mine[k],theirs[k]));
  }
  function verify(ticket,submitted,reply) {
    if (!submitted || reply?.s !== 200 || !Array.isArray(reply.d?.rows) || reply.d.error || reply.d.publish_pending) return 'still unknown';
    const rows = reply.d.rows.filter(r=>r?.id === ticket.id);
    if (rows.length !== 1 || !rows[0].profile) return 'still unknown';
    const stored = rows[0].profile;
    if (equal(submitted,stored)) return 'saved';
    return equal(ticket.base,stored) ? 'Not saved' : 'still unknown';
  }
  function takeField(input,key,value,local,fill) {
    if (!input) return false;
    if (key==='enabled') input.checked=value;
    else if (key==='label') input.value=value;
    else if (key==='expires_at') input.value=local(value);
    else if (key==='oauth_idle_days') input.value=value===0?'off':value??'';
    else fill({[key]:value});
    return true;
  }
  return {open, remember, restore, saved, discard, clearAll, equal, takeField, edit(){ generation++; }, submit, owns, differences, verify, outcomes,
    latest:ticket=>latest.get(ticket.id)===ticket, get base(){return base;}, get revision(){return revision;}};
}
