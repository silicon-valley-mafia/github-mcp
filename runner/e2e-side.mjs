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
  const ingress = withE2eReads(next, {...config, exclusive: true});
  let session, stopped = false;

  function close(s) {
    if (!s || session !== s) return;
    session = undefined;
    clock.clearTimeout(s.timer);
    s.resolve(null);
    s.child?.kill('SIGKILL');
    s.server?.close();
    s.server?.closeAllConnections();
  }

  function open() {
    if (session) return session.ready; // concurrent jobs and 50-call checkpoints share one deadline
    const s = session = {};
    s.ready = new Promise(resolve => { s.resolve = resolve; });
    const end = () => close(s);
    s.timer = clock.setTimeout(end, 30000);
    try {
      s.server = listen(async (req, res) => {
        if (session !== s || !s.origin) return res.writeHead(503).end();
        try { await ingress(req, res); }
        catch { res.destroy(); }
      });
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
            s.resolve(origin);
          });
        } catch { end(); }
      });
    } catch { end(); }
    return s.ready;
  }

  return {
    async control(req, res) {
      const supplied = req.headers['x-e2e-tunnel-key'];
      const reply = (code, data = {}) => {
        res.writeHead(code, {'cache-control':'no-store', 'content-type':'application/json'});
        res.end(JSON.stringify(data));
      };
      if (stopped || req.method !== 'POST' || !keyOk(req) || !key || key === runnerKey ||
          typeof supplied !== 'string' || !timingSafeEqual(expected, digest(supplied)) ||
          req.headers['x-mcp-test'] !== '1' || !/^\d{1,20}$/.test(runId) ||
          req.headers['x-e2e-run'] !== runId) return reply(403);
      const origin = await open();
      if (!origin || origin !== session?.origin) return reply(503);
      reply(200, {origin, run:runId});
    },
    stop() { stopped = true; close(session); }
  };
}
