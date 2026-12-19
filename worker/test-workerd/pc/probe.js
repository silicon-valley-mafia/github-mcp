// Local-only entry. No probe endpoints or instrumentation in the deployed bundle.
import worker, { PcHub } from '../../src/index.js';

export class ObservedHub extends PcHub {
  constructor(ctx, env) {
    super(ctx, env);
    this.instance = crypto.randomUUID();
    const sql = this.sql;
    this.writes = 0;
    // Observe real cursor counters without adding persistence or keeping the DO awake.
    this.sql = { exec: (...args) => {
      const cursor = sql.exec(...args);
      if (typeof cursor.rowsWritten !== 'number') this.writes = null;
      else if (this.writes !== null) this.writes += cursor.rowsWritten;
      return cursor;
    }};
  }
  fetch(request) {
    if (new URL(request.url).pathname !== '/observe') return super.fetch(request);
    const a = this.socket()?.deserializeAttachment();
    return Response.json({ instance: this.instance, writes: this.writes,
      attachment: a ? [a.connection_id, a.boot_id, a.generation] : null });
  }
}

export default {
  fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === '/ready') return new Response('local-pc-w1');
    if (path === '/observe') return env.PC_HUB.get(env.PC_HUB.idFromName('home')).fetch('https://pc.internal/observe');
    if (!['/mcp','/pc/connect'].includes(path) || env.PC_PROVIDER !== 'on') return new Response(null,{status:404});
    return worker.fetch(request, { PC_PROVIDER: env.PC_PROVIDER, PC_HUB: env.PC_HUB,
      PC_CONNECTIONS: env.PC_CONNECTIONS, MCP_KEY: env.MCP_KEY, PROFILES: 'off' }, ctx);
  }
};
