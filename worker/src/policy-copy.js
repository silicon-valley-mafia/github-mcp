// No policy writer here. Only read the literal KV text; never seed client keys.
import { routeScope } from './policy-writer.js';
import { followScope } from './policy-follow.js';
import { keyId } from './profiles.js';
import { policyDigests } from './policy-digest.js';

export const policyOn = env => env.POLICY_COPY === 'on' && !!env.POLICY_BOOK && !!env.STATE;
export const followOn = env => env.POLICY_FOLLOW === 'on' && policyOn(env);
export const policyScope = env => followOn(env) ? routeScope(followScope(env,true,book),book) : env;
export const policyPath = '/admin/api/policy/';
function book(env) {
  const namespace = env.POLICY_BOOK;
  return namespace.get(namespace.idFromName('profiles'));
}
async function snapshot(env) {
  const text = await env.STATE.get('profiles');
  if (typeof text !== 'string') throw new Error('No profiles snapshot');
  return text;
}
export async function seedPolicy(env, cron = false) {
  if (!policyOn(env)) return;
  const text = await snapshot(env);
  return cron && followOn(env) ? book(env).seed(text, true) : book(env).seed(text);
}

// Neither an exception nor a raw RPC result is an admin response.
function metadata(value) {
  const {revision, digest, last_seed_at} = value;
  if (!Number.isSafeInteger(revision) || revision < 0 ||
      !(revision === 0 ? digest === null : validHash(digest)) ||
      !(last_seed_at === null || new Date(last_seed_at).toISOString() === last_seed_at)) throw new Error();
  const mode=value.mode;
  if (!['kv','follow','book'].includes(mode)) throw new Error();
  return {mode,revision,digest,last_seed_at,publish_pending:value.publish_pending===true,
    behind:value.behind===true,fenced:value.fenced===true};
}
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function rows(map,ids) {
  return Object.fromEntries(ids.map(id => {
    if (!/^[a-f0-9]{16}$/.test(id)) throw new Error();
    const row = map[id];
    if (row === undefined || (row.stored === false && row.sha256 === null)) return [id,{stored:false,sha256:null}];
    if (row.stored !== true || !validHash(row.sha256)) throw new Error();
    return [id,{stored:true,sha256:row.sha256}];
  }));
}
// Repeat-until-stable rather than holding the state lease over an RPC.
// This is a point-in-time comparison, not a future flip authorization.
export async function compareUnderLock(env, known, detail = true) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await snapshot(env);
    const copy = detail ? await book(env).digests(known) : await book(env).status();
    if (before === await snapshot(env)) return {kv:await policyDigests(before,known),copy};
  }
  throw new Error('Unstable profiles snapshot');
}
function counters(value) {
  const out = {};
  for (const k of ['followed','gap','would_conflict']) {
    const n = value?.[k] ?? 0;
    if (!Number.isSafeInteger(n) || n < 0) throw new Error();
    out[k] = n;
  }
  out.seed_equal = typeof value?.seed_equal === 'boolean' ? value.seed_equal : null;
  return out;
}
export async function policyResponse(env, action, clientKeys) {
  if (!policyOn(env)) throw new Error();
  if (action === 'seed') {
    const result = await seedPolicy(env);
    return {...metadata(result),changed:result.changed === true};
  }
  const known = await Promise.all(clientKeys(env).map(key => keyId(key)));
  const detail = action === 'digests';
  const {kv,copy} = await compareUnderLock(env,known,detail);
  const result = {...metadata(copy), kv_digest:kv.sha256, identical:kv.sha256 === copy.digest};
  const ids = [...new Set([...Object.keys(kv.connections),...(detail ? Object.keys(copy.connections) : [])])].sort();
  result.count = ids.length;
  result.follow = followOn(env);
  result.counters = counters(copy.counters);
  if (detail) {
    result.kv = rows(kv.connections,ids);
    result.book = rows(copy.connections,ids);
    result.different = ids.filter(id => result.kv[id].sha256 !== result.book[id].sha256);
    result.identical = result.identical && !result.different.length;
  }
  return result;
}

export const policyPanel = `<h3>Policy store</h3>
<p class="muted">KV controls access. Re-seeding only copies the current KV document to the comparison store. It does not change permissions.</p>
<p><button type="button" id="policyCheck">Compare copies</button> <button type="button" id="policySeed">Re-seed copy</button></p>
<p role="status" aria-live="polite" id="policyResult">Choose Compare copies to check the stored rules.</p>`;

// Inserted into the existing nonced script. Never put policy data in HTML.
export const policyScript = `
if ($('policyCheck')) {
  const check = $('policyCheck'), seed = $('policySeed'), out = $('policyResult');
  const compare = async reseed => {
    check.disabled = seed.disabled = true;
    out.textContent = 'Checking the policy copy…';
    try {
      let prefix = '';
      if (reseed) {
        const saved = await api('/admin/api/policy/seed', {});
        if (saved.s !== 200) throw new Error();
        prefix = saved.d.changed ? 'Copy refreshed. ' : 'Copy already current. ';
      }
      const {s,d} = await api('/admin/api/policy/digests');
      if (s !== 200 || typeof d.identical !== 'boolean') throw new Error();
      out.textContent = prefix + 'All connections identical: ' + (d.identical ? 'yes' : 'no') +
        ' (' + d.count + '). Mode: ' + d.mode + '. Revision: ' + d.revision + '. Last seed: ' +
        (d.last_seed_at || 'not seeded') + '.' + (d.different.length ? ' Different IDs: ' + d.different.join(', ') : '');
      const c = d.counters;
      out.textContent += ' Follow: ' + (d.follow ? 'on' : 'off') + '. followed: ' + c.followed +
        ', gap: ' + c.gap + ', would_conflict: ' + c.would_conflict + ', seed_equal: ' +
        (c.seed_equal === null ? 'not checked' : c.seed_equal ? 'yes' : 'no') + '.';
    } catch { out.textContent = 'Policy comparison unavailable. KV permissions are unchanged.'; }
    finally { check.disabled = seed.disabled = false; }
  };
  check.addEventListener('click', () => compare(false));
  seed.addEventListener('click', () => compare(true));
}
`;
