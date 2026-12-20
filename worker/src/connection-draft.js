// Self-contained: the admin HTML embeds this same implementation.
export function connectionDraft(formatApp) {
  const latest = new Map(), outcomes = new Map();
  let generation = 0, current = null, base;
  function freeze(value) {
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  }
  function open(id, profile) {
    generation++;
    current = id;
    base = profile && freeze(JSON.parse(JSON.stringify(profile)));
  }
  function submit(id) {
    const ticket = {id, generation, base};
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
  return {open, edit(){ generation++; }, submit, owns, differences, verify, outcomes,
    latest:ticket=>latest.get(ticket.id)===ticket, get base(){return base;}};
}
