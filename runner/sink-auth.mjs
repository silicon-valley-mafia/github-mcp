// PC upload identities are destinations, never candidates in the tool token pool.
import { AsyncLocalStorage } from 'node:async_hooks';
import { makeGh, commitChanges } from './aggregator.mjs';
import { tokenFromEnv } from './local-core.mjs';

// commitChanges normally uses the process-wide tool git pusher for oversized blobs (also
// after a REST 422). Never let an isolated upload use that pusher, even on parallel calls.
const isolatedCommit = new AsyncLocalStorage();
const failure = (code, status) => Object.assign(new Error(code), { code, status });
export const guardToolBlobPusher = push => (...args) => {
  if (isolatedCommit.getStore()) throw failure('sink_requires_rest_blob');
  return push(...args);
};

export function makeSinkAuth({ sink, repo, enabled, env = process.env, legacyGh, log = () => {}, fetchImpl = fetch }) {
  const audit = sink === 'audit', prefix = `MCP_${audit ? 'AUDIT' : 'TAIL'}_UPLOAD_`;
  const tokenKey = audit ? 'AUDIT_LOG_TOKEN' : 'LOG_KEEP_TOKEN';
  const readToken = () => String(env[tokenKey] || '').trim();
  const requested = String(env[prefix + 'AUTH'] || '').trim().toLowerCase();
  const appSet = ['APP_ID','INSTALLATION_ID','PRIVATE_KEY_FILE','APP_INSTALLATION_ID','APP_PRIVATE_KEY_FILE'].some(k => !!env[prefix + k]);
  const inferred = appSet ? (readToken() ? 'invalid' : 'app') : readToken() ? 'token' : 'main';
  const mode = requested || inferred, auth = ['main','token','app'].includes(mode) ? mode : 'invalid';
  const legacy = !requested && auth === 'main';
  const branch = !audit && String(env.LOG_KEEP_BRANCH || '').trim();
  const spec = String(repo || '').trim();
  const root = `/repos/${spec}`;
  let code = null;
  const pause = (reason, announce = true) => {
    if (!code) {
      code = reason;
      if (announce) log(`${sink} upload paused: ${reason === 'app_not_supported' ? 'app is not yet supported' : reason}`);
    }
  };
  const ready = () => { if (!enabled || code) throw failure(code || 'sink_off'); };
  const readIdentity = () => auth === 'token' ? readToken() : tokenFromEnv(env).token;
  const seen = new Set([readToken()].filter(Boolean));
  let credential = legacy ? '' : readIdentity();
  if (credential) seen.add(credential);
  if (enabled) {
    if (auth === 'app') pause('app_not_supported');
    else if (auth === 'invalid') pause('invalid_auth');
    else if (!/^[\w-]+\/[\w.-]+$/.test(spec) || ['.','..'].includes(spec.split('/')[1])) pause('invalid_destination');
    else if (branch && (!/^[\w./-]{1,200}$/.test(branch) || branch.includes('..') || branch.split('/').some(s => !s || s.startsWith('.') || s.endsWith('.lock')) || branch.endsWith('.'))) pause('invalid_branch');
    else if (!legacy && !credential) pause('missing_token');
  }
  // Reuse the audited JSON/raw response handling, but not pool routing, automatic identity
  // changes or redirects. Never expose a remote error body in local audit status or stderr.
  const direct = t => makeGh(t, (url, init) => fetchImpl(url, { ...init, redirect: 'error' }), { retries: 0 });
  function inspect(response, announce = true) {
    if (response?.data?.private !== true) pause(response?.data?.private === false ? 'not_private' : 'private_unknown', announce);
    return branch && response?.data ? { ...response, data: { ...response.data, default_branch: branch } } : response;
  }
  async function gh(method, url, body, opts) {
    ready();
    const path = new URL(url, 'https://api.github.com').pathname;
    if (!url.startsWith(root) || (path !== root && !path.startsWith(root + '/'))) throw failure('invalid_destination');
    const meta = method === 'GET' && url === root;
    for (let attempt = 0; ; attempt++) {
      const used = credential, client = legacy ? legacyGh : direct(used);
      let checking = meta;
      try {
        if (method !== 'GET' && method !== 'HEAD') {
          checking = true; inspect(await client('GET', root)); ready(); checking = false;
        }
        const result = await client(method, url, body, opts);
        // The existing tail privacy check already prints the stop reason for this metadata GET.
        return meta ? inspect(result, audit) : result;
      } catch (e) {
        if (!code && !legacy && e.status === 401 && !attempt) {
          const next = readIdentity(); // only this sink's configured source; at most one retry
          if (next) { seen.add(next); credential = next; continue; }
        }
        if (!legacy && (e.status === 401 || e.status === 403)) pause(`http_${e.status}`);
        else if (checking && e.status === 404) pause('private_unknown');
        throw failure(code || (Number.isInteger(e.status) ? `http_${e.status}` : 'sink_request_failed'), e.status);
      }
    }
  }
  return {
    gh,
    async commit(_gh, options) {
      ready();
      if (`${options.owner}/${options.repo}` !== spec) throw failure('invalid_destination');
      // Audit may already know its branch. Check privacy before even building the batch:
      // legacy large-blob writes can bypass the REST client and go straight to git.
      if (audit) { await gh('GET', root); ready(); }
      try { return await isolatedCommit.run(!legacy, () => commitChanges(gh, options)); }
      catch (e) {
        // Tail claim retries need only the conflict class, not the upstream message or branch.
        if (/not the expected|moved while writing/.test(String(e.message))) throw new Error('branch moved while writing');
        throw failure(code || (e.code === 'sink_requires_rest_blob' ? e.code : Number.isInteger(e.status) ? `http_${e.status}` : 'sink_commit_failed'), e.status);
      }
    },
    status: () => ({ auth, state: !enabled ? 'off' : code ? 'paused' : 'ready', ...(code ? { code } : {}) }),
    secrets: () => [...seen, readToken()].filter(Boolean),
  };
}
