import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {createHash,timingSafeEqual} from 'node:crypto';
import {withE2eReads} from './e2e-read.mjs';

const digest = value => createHash('sha256').update(value).digest();

// Use the pinned binary from run.sh, not a second installation. Never inherit
// the runner's credentials. On Linux, also terminate the connector on parent
// death (including OOM), before another process can reuse the listener port.
function launch(port, spawnProcess) {
  const host = `127.0.0.1:${port}`;
  return spawnProcess('/usr/bin/setpriv', ['--pdeathsig', 'KILL', './bin/cloudflared',
    'tunnel', '--no-autoupdate', '--url', `http://${host}`, '--http-host-header', host], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {PATH: '/usr/bin:/bin', RUNNER_TRACKING_ID: process.env.RUNNER_TRACKING_ID || ''}
  });
}

// Only the primary server mounts control(). The ephemeral listener has no
// fallback to the primary router, even for requests with no E2E header.
export function createSideTunnel(next, config, {listen = createServer, spawnProcess = spawn, clock = globalThis} = {}) {
  const {key, runnerKey, runId, keyOk} = config;
  const expected = digest(key || '');
  let session, stopped = false;
  let stoppedAt = -Infinity, policyAt = -Infinity, blocked = false, primaryId;
  const gate = {...config, blocked:()=>stopped || blocked};
  const ingress = withE2eReads(next, {...gate, exclusive: true});

  function resetIdle(s) {
    if (session !== s) return;
    clock.clearTimeout(s.idle);
    s.idle = clock.setTimeout(() => close(s), 180000);
  }

  function close(s) {
    if (!s || session !== s) return;
    session = undefined;
    clock.clearTimeout(s.timer);
    clock.clearTimeout(s.idle);
    s.resolve(null);
    s.child?.kill('SIGKILL');
    s.server?.close();
    s.server?.closeAllConnections();
  }

  function open(opener) {
    if (session && session.opener !== opener) close(session);
    if (session) return session.ready; // concurrent jobs and 50-call checkpoints share one deadline
    const s = session = {opener};
    s.ready = new Promise(resolve => { s.resolve = resolve; });
    const end = () => close(s);
    s.timer = clock.setTimeout(end, 30000);
    try {
      s.server = listen(async (req, res) => {
        if (blocked) return res.writeHead(403).end();
        if (session !== s || !s.origin) return res.writeHead(503).end();
        res.once('finish', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resetIdle(s);
        });
        try { await ingress(req, res); }
        catch { res.destroy(); }
      });
      s.server.maxConnections = 32;
      s.server.headersTimeout = 10000;
      s.server.requestTimeout = 30000;
      s.server.on('error', end);
      s.server.listen(0, '127.0.0.1', () => {
        if (session !== s) return s.server.close();
        try {
          const child = s.child = launch(s.server.address().port, spawnProcess);
          child.on('error', end);
          child.once('exit', () => { s.child = null; end(); });
          // Consume stderr privately, retaining only a bounded window until
          // both the assigned origin and actual edge registration are seen.
          let text = '', origin, connected = false;
          child.stderr.on('error', end);
          child.stderr.setEncoding('utf8').on('data', chunk => {
            if (session !== s || s.origin) return;
            text = (text + chunk).slice(-8192);
            origin ||= text.match(/https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com(?=\s|[|"])/)?.[0];
            connected ||= text.includes('Registered tunnel connection');
            if (!origin || !connected) return;
            text = '';
            clock.clearTimeout(s.timer);
            s.timer = clock.setTimeout(end, 20 * 60 * 1000);
            s.origin = origin;
            resetIdle(s);
            s.resolve(origin);
          });
        } catch { end(); }
      });
    } catch { end(); }
    return s.ready;
  }

  return {
    primary: withE2eReads(next,gate),
    async control(req, res) {
      const supplied = req.headers['x-e2e-tunnel-key'];
      const reply = (code, data = {}) => {
        res.writeHead(code, {'cache-control':'no-store', 'content-type':'application/json'});
        res.end(JSON.stringify(data));
      };
      if (req.method !== 'POST' || !keyOk(req)) return reply(403);
      // Private Stop must work even during E2E key rotation and handover.
      if (req.url === '/e2e/close') {
        const at = Date.parse(req.headers['x-e2e-stop']);
        if (!Number.isFinite(at)) return reply(400);
        const stamp=Math.min(at,Date.now()+60000);
        if(req.headers['x-e2e-fence']==='policy'){
          const ids=String(req.headers['x-e2e-connections']||'').split(',');
          if(!ids.every(id=>/^[a-f0-9]{16}$/.test(id)))return reply(400);
          // Fence stale discoveries even when an unrelated session stays up.
          policyAt=Math.max(policyAt,stamp);
          if(!ids.includes(session?.opener ?? primaryId))return reply(200);
        }else stoppedAt=Math.max(stoppedAt,stamp);
        blocked = true;
        primaryId=undefined;
        close(session);
        return reply(200);
      }
      // A stale discovery in flight before Stop cannot reopen the listener.
      const policy=Date.parse(req.headers['x-e2e-policy']);
      if (Number.isFinite(stoppedAt) && !(policy > stoppedAt)) return reply(403);
      if (Number.isFinite(policyAt) && !(policy >= policyAt)) return reply(403);
      const opener=req.headers['x-e2e-connection'];
      if(typeof opener!=='string' || !/^[a-f0-9]{16}$/.test(opener))return reply(403);
      if (stopped || req.url !== '/e2e/open' || !key || key === runnerKey ||
          typeof supplied !== 'string' || !timingSafeEqual(expected, digest(supplied)) ||
          req.headers['x-mcp-test'] !== '1' || !/^\d{1,20}$/.test(runId) ||
          req.headers['x-e2e-run'] !== runId) return reply(403);
      // Quick already has a public listener. Never launch another connector.
      if (req.headers['x-e2e-primary']==='1') {
        close(session);
        primaryId=opener;
        blocked=false;
        return reply(200,{run:runId,primary:true});
      }
      const origin = await open(opener);
      if (!origin || origin !== session?.origin) return reply(503);
      primaryId=opener;
      blocked=false;
      reply(200, {origin, run:runId});
    },
    stop() { stopped = true; close(session); }
  };
}
