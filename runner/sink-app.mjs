// One private key, installation, repository and in-memory token cache per local sink.
import fs from 'node:fs';
import path from 'node:path';
import { createPrivateKey, sign } from 'node:crypto';

const EARLY = 5 * 60_000, MAX_PEM = 64 * 1024;
const fail = code => Object.assign(new Error(code), { code });
const id = value => /^[1-9]\d{0,18}$/.test(String(value ?? '')) ? String(value) : null;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

function loadKey(file, remember) {
  if (!file) throw fail('app_config');
  let fd;
  try {
    const name = path.resolve(file);
    for (let p = name; ; p = path.dirname(p)) {
      if (fs.lstatSync(p).isSymbolicLink()) throw fail('app_key');
      if (p === path.dirname(p)) break;
    }
    const before = fs.lstatSync(name, { bigint: true });
    if (!before.isFile()) throw fail('app_key');
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    fd = fs.openSync(name, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
    const st = fs.fstatSync(fd, { bigint: true }), mode = st.mode & 0o7777n;
    if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino || st.nlink !== 1n ||
        st.size <= 0n || st.size > BigInt(MAX_PEM) || (process.platform !== 'win32' &&
        (st.uid !== BigInt(process.getuid()) || (mode !== 0o400n && mode !== 0o600n)))) throw fail('app_key');
    const buf = Buffer.alloc(Number(st.size) + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n !== Number(st.size)) throw fail('app_key');
    const bytes = buf.subarray(0,n), pem = bytes.toString('utf8');
    remember(pem.trim()); remember(bytes.toString('base64'));
    // Cover a PEM echoed from a nested JSON string, or with different line endings.
    for (const line of pem.split(/\r?\n/)) if (/^[A-Za-z0-9+/=]{12,}$/.test(line)) remember(line);
    const key = createPrivateKey({ key: bytes, format: 'pem', passphrase: '' });
    if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) throw fail('app_key');
    return key;
  } catch { throw fail('app_key'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function makeSinkApp({ prefix, env, repo, repoId, enabled, fetchImpl, now, remember }) {
  const appId = id(env[prefix+'APP_ID']), installation = id(env[prefix+'INSTALLATION_ID']);
  let key, error = null, cached = null, pending = null;
  if (enabled) {
    if (!appId || !installation || !env[prefix+'PRIVATE_KEY_FILE']) error = 'app_config';
    else { try { key = loadKey(env[prefix+'PRIVATE_KEY_FILE'], remember); } catch { error = 'app_key'; } }
  }
  async function mint() {
    const time = Math.floor(now()/1000);
    const input = encode({ alg:'RS256', typ:'JWT' })+'.'+encode({ iat:time-60, exp:time+540, iss:appId });
    const jwt = input+'.'+sign('RSA-SHA256', Buffer.from(input), key).toString('base64url');
    remember(jwt);
    // Only this fixed HTTPS endpoint ever receives an App JWT. Never follow a redirect.
    const res = await fetchImpl(`https://api.github.com/app/installations/${installation}/access_tokens`, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(10000),
      headers:{ authorization:`Bearer ${jwt}`, accept:'application/vnd.github+json',
        'content-type':'application/json', 'user-agent':'custom-github-mcp', 'x-github-api-version':'2022-11-28' },
      body:JSON.stringify({ ...(repoId?{repository_ids:[repoId]}:{repositories:[repo.split('/')[1]]}), permissions:{ contents:'write', metadata:'read' } }),
    });
    if (res.status !== 201) {
      await res.body?.cancel().catch(()=>{});
      // JWT/setup refusals pause the sink; only a rejected *installation token* gets a re-mint.
      if (res.status === 422) throw fail('app_scope');
      if (res.status === 404) throw fail('app_installation');
      if (res.status === 401 || res.status === 403) throw fail(`http_${res.status}`);
      throw fail('app_mint_failed');
    }
    const d = await res.json(), p = d?.permissions, list = d?.repositories;
    if (typeof d?.token === 'string' && d.token) remember(d.token); // even a refused grant must not be echoed
    if (repoId && list?.length===1 && list[0]?.id!==repoId) throw fail('dest_mismatch');
    if (!Array.isArray(list) || list.length !== 1 || typeof list[0]?.full_name !== 'string' ||
        (repoId ? list[0].id!==repoId : list[0].full_name.toLowerCase() !== repo.toLowerCase()) ||
        (d.repository_selection !== undefined && d.repository_selection !== 'selected') ||
        (d.installation_id !== undefined && String(d.installation_id) !== installation) ||
        !p || p.contents !== 'write' || p.metadata !== 'read' ||
        Object.keys(p).some(k => k !== 'contents' && k !== 'metadata')) throw fail('app_scope');
    const until = typeof d.expires_at === 'string' ? Date.parse(d.expires_at) : NaN;
    if (!/^[\x21-\x7e]{12,8192}$/.test(typeof d.token === 'string' ? d.token : '') ||
        !Number.isFinite(until) || until <= now()) throw fail('app_grant');
    cached = { token:d.token, until };
    return cached.token;
  }
  return {
    error, status: () => ({ app_id:appId, installation_id:installation,
      token_expires_at:cached ? new Date(cached.until).toISOString() : null }),
    invalidate(used) { if (cached?.token === used) cached = null; },
    get() {
      if (!key) throw fail(error || 'sink_off');
      if (pending) return pending;
      if (cached && now() < cached.until - EARLY) return cached.token;
      cached = null;
      pending = mint().finally(() => { pending = null; });
      return pending;
    },
  };
}
