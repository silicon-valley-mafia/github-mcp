// PC upload identities are destinations, never candidates in the tool token pool.
import { AsyncLocalStorage } from 'node:async_hooks';
import { makeGh, commitChanges } from './aggregator.mjs';
import { tokenFromEnv } from './local-core.mjs';
import { makeSinkApp } from './sink-app.mjs';

// commitChanges normally uses the process-wide tool git pusher for oversized blobs (also
// after a REST 422). Never let an isolated upload use that pusher, even on parallel calls.
const uploadScope = new AsyncLocalStorage();
const failure = (code, status) => Object.assign(new Error(code), { code, status });
export const guardToolBlobPusher = push => (...args) => {
  if (uploadScope.getStore()?.commit) throw failure('sink_requires_rest_blob');
  return push(...args);
};

// GitHub throttles with 403 or 429: primary limit (x-ratelimit-remaining: 0), secondary limit
// (retry-after and/or its message). Only the bounded wait in seconds leaves this module.
function rateLimit(e, res) {
  if (e?.status !== 403 && e?.status !== 429) return null;
  const header = name => { try { return res?.headers?.get(name) ?? null; } catch { return null; } };
  const wait = header('retry-after');
  if (header('x-ratelimit-remaining')?.trim() !== '0' && wait === null &&
      !/secondary rate limit|abuse detection/i.test(String(e.message))) return null;
  return /^\s*\d{1,9}\s*$/.test(wait ?? '') ? { retry_after: Math.min(Number(wait), 3600) } : {};
}

export function makeSinkAuth({ sink, repo, repoId, enabled, env = process.env, legacyGh, log = () => {}, fetchImpl = fetch, now = Date.now }) {
  const audit = sink === 'audit', prefix = `MCP_${audit ? 'AUDIT' : 'TAIL'}_UPLOAD_`;
  const tokenKey = audit ? 'AUDIT_LOG_TOKEN' : 'LOG_KEEP_TOKEN';
  const readToken = () => String(env[tokenKey] || '').trim();
  const requested = String(env[prefix + 'AUTH'] || '').trim().toLowerCase();
  const legacy = !requested;
  const initialToken = env[tokenKey];
  // auth describes the identity; only a selector opts into the strict upload policy.
  const mode = requested || (audit && initialToken ? 'token' : 'main');
  const auth = ['main','token','app'].includes(mode) ? mode : 'invalid';
  const branch = !audit && String(env.LOG_KEEP_BRANCH || '').trim();
  const spec = String(repo || '').trim();
  const byId = !legacy && Number.isSafeInteger(repoId) && repoId>0;
  const root = byId ? `/repositories/${repoId}` : `/repos/${spec}`;
  const overrideBranch = r => branch && r?.data ? { ...r, data: { ...r.data, default_branch: branch } } : r;
  const invalidBranch = branch && (!/^[\w./-]{1,200}$/.test(branch) || branch.includes('..') || branch.split('/').some(s => !s || s.startsWith('.') || s.endsWith('.lock')) || branch.endsWith('.'));
  let code = null, app = null;
  const pause = (reason, announce = true) => {
    if (!code) {
      code = reason;
      const help = reason === 'app_config' ? ` (set ${prefix}APP_ID and ${prefix}INSTALLATION_ID to positive numeric IDs and ${prefix}PRIVATE_KEY_FILE to the RSA PEM path)` :
        reason === 'app_key' ? ' (expected a private, regular RSA PEM file, no symlinks)' :
        reason === 'app_scope' ? ' (check the installation repository and Contents: write / Metadata: read permissions)' :
        auth === 'app' && reason === 'http_401' ? ' (check the system clock, App ID and signing key)' :
        auth === 'app' && reason === 'http_403' ? ' (check the installation access and permissions)' : '';
      if (announce) log(`${sink} upload paused: ${reason}${help}`);
    }
  };
  const ready = () => { if (!enabled || code) throw failure(code || 'sink_off'); };
  const status = () => ({ auth, state: !enabled ? 'off' : code ? 'paused' : 'ready', ...app?.status(), ...(code ? { code } : {}) });
  if (legacy) {
    // Main captured AUDIT_LOG_TOKEN at startup with the ordinary makeGh defaults.
    // A selector-less audit keeps that client (including its read retries and errors).
    const client = audit && initialToken ? makeGh(initialToken, fetchImpl) : legacyGh;
    const capturedSecret = readToken();
    if (!audit && capturedSecret) log('LOG_KEEP_TOKEN ignored: set MCP_TAIL_UPLOAD_AUTH=token to use it for tail uploads.');
    // A branch override changes only the answer to the tail's existing metadata lookup.
    if (enabled && invalidBranch) pause('invalid_branch');
    return {
      gh: branch ? async (method, url, ...args) => {
        ready();
        const r = await client(method, url, ...args);
        return method === 'GET' && url === root ? overrideBranch(r) : r;
      } : client,
      commit: commitChanges, runUpload: fn => fn(), status, secrets: () => [capturedSecret, readToken()].filter(Boolean),
    };
  }
  const owner = Symbol(sink);
  const currentScope = () => { const s = uploadScope.getStore(); return s?.owner === owner ? s : null; };
  const readIdentity = () => auth === 'token' ? readToken() : auth === 'main' ? tokenFromEnv(env).token : null;
  const seen = new Set([readToken()].filter(Boolean));
  let credential = readIdentity();
  if (credential) seen.add(credential);
  if (enabled) {
    if (auth === 'invalid') pause('invalid_auth');
    else if (!/^[\w-]+\/[\w.-]+$/.test(spec) || ['.','..'].includes(spec.split('/')[1])) pause('invalid_destination');
    else if (invalidBranch) pause('invalid_branch');
    else if (auth !== 'app' && !credential) pause('missing_token');
  }
  if (auth === 'app') {
    app = makeSinkApp({ prefix, env, repo:spec, repoId:byId?repoId:undefined, enabled:enabled && !code, now, fetchImpl, remember:s => seen.add(s) });
    if (app.error) pause(app.error);
  }
  async function appToken() {
    try { const token = await app.get(); ready(); return token; }
    catch (e) {
      if (['app_scope','app_installation','app_grant','http_401','http_403','dest_mismatch'].includes(e?.code)) pause(e.code);
      throw failure(code || 'app_mint_failed');
    }
  }
  // Reuse the audited JSON/raw response handling, but not pool routing, automatic identity
  // changes or redirects. Never expose a remote error body in local audit status or stderr.
  // Each request sees its own response, so a shared privacy proof rejects with one classified error.
  const direct = t => async (...args) => {
    let res;
    try { return await makeGh(t, async (url, init) => (res = await fetchImpl(url, { ...init, redirect: 'error' })), { retries: 0 })(...args); }
    catch (e) {
      const limit = byId && rateLimit(e, res);
      if (limit) e.rateLimit = limit;
      throw e;
    }
  };
  function inspect(response, announce = true) {
    if (repoId !== undefined && response?.data?.id !== repoId) pause('dest_mismatch', announce);
    if (response?.data?.private !== true) pause(response?.data?.private === false ? 'not_private' : 'private_unknown', announce);
    return overrideBranch(response);
  }
  async function gh(method, url, body, opts) {
    ready();
    const path = new URL(url, 'https://api.github.com').pathname;
    if (!url.startsWith(root) || (path !== root && !path.startsWith(root + '/')) ||
        (byId && path===root && (method!=='GET'||url!==root))) throw failure('invalid_destination');
    const meta = method === 'GET' && url === root;
    for (let attempt = 0; ; attempt++) {
      const used = app ? await appToken() : credential, client = direct(used), scope = currentScope();
      if (app) credential = used;
      let checking = meta;
      try {
        if (method !== 'GET' && method !== 'HEAD') {
          checking = true;
          // Parallel blobs share a pending verification, but only inside this commit and for
          // this identity. A standalone write or a rotated credential must check for itself.
          let proof = scope?.commit && scope.proof;
          if (!proof || proof.token !== used) {
            proof = { token: used, done: client('GET', root).then(r => { inspect(r); ready(); }) };
            if (scope?.commit) scope.proof = proof;
          }
          await proof.done; ready(); checking = false;
        }
        const result = await client(method, url, body, opts);
        // The existing tail privacy check already prints the stop reason for this metadata GET.
        if (!meta) return result;
        const info = inspect(result, audit);
        if (scope && info?.data?.private === true) scope.proof = { token: used, done: Promise.resolve() };
        return info;
      } catch (e) {
        if (!code && e.status === 401 && !attempt) {
          // A rejected privacy lookup must be retried. A successful proof is still
          // usable for the same credential; a replacement will never match its token.
          if (checking && scope?.proof?.token === used) scope.proof = null;
          if (app) { app.invalidate(used); continue; }
          const next = readIdentity(); // only this sink's configured source; at most one retry
          if (next) { seen.add(next); credential = next; continue; }
        }
        // Throttling says nothing about the identity or its access: no pause, ask again later.
        if (e.rateLimit) throw Object.assign(failure('rate_limited', e.status), e.rateLimit);
        if (e.status === 401 || e.status === 403) pause(`http_${e.status}`);
        else if (checking && e.status === 404) pause('private_unknown');
        throw failure(code || (Number.isInteger(e.status) ? `http_${e.status}` : 'sink_request_failed'), e.status);
      }
    }
  }
  return {
    gh,
    runUpload: fn => uploadScope.run({ owner }, fn),
    async commit(_gh, options) {
      ready();
      if (`${options.owner}/${options.repo}` !== spec) throw failure('invalid_destination');
      // Consume the enclosing upload's branch/privacy lookup once. Never carry it to the
      // next commit, including a second UTC day in the same audit flush or a tail retry.
      const parent = currentScope();
      const scope = { owner, commit: true, proof: parent && !parent.commit ? parent.proof : null };
      if (parent && !parent.commit) parent.proof = null;
      try { return await uploadScope.run(scope, async () => {
        if (scope.proof?.token !== credential) { await gh('GET', root); ready(); }
        return commitChanges(gh, options);
      }); }
      catch (e) {
        // Tail claim retries need only the conflict class, not the upstream message or branch.
        if (/not the expected|moved while writing/.test(String(e.message))) throw new Error('branch moved while writing');
        throw failure(code || (e.code === 'sink_requires_rest_blob' || (app && e.code === 'app_mint_failed') ? e.code : Number.isInteger(e.status) ? `http_${e.status}` : 'sink_commit_failed'), e.status);
      }
    },
    status,
    secrets: () => [...seen, readToken()].filter(Boolean),
  };
}
