import { Locks } from '../src/auth-guard.js';
import { cronOperation, quotaRecord } from '../src/cron-state.js';

// Separate from classic fixtures. No warm module cache required, including
// when the Worker is loaded from the production bundle.
export async function seedQuota(env) {
  const locks = new Locks();
  const map = new Map();
  const state = {storage:{get:key => map.get(key), put:(key,value) => map.set(key,value)}};
  env.AUTH_GUARD = {
    idFromName:name => name,
    get:name => ({fetch:async (_,init) => {
      if (name === 'auth') {
        const b = JSON.parse(init.body);
        if (b.op === 'lock') return Response.json(await locks.acquire(b.name, b.ttl_ms, b.wait_ms));
        if (b.op === 'unlock') return Response.json({ok:locks.release(b.name, b.token)});
      }
      if (name !== 'cron-state-v1') return Response.json({ok:true,locked:false,left:5});
      return cronOperation(state,JSON.parse(init.body));
    }})
  };
  const at = Date.now();
  await quotaRecord(env, {
    lastAttempt:at,lastSuccess:at,outcome:'published',attemptError:null,
    sampleScope:JSON.stringify([env.GH_REPO,env.CF_ANALYTICS_ACCOUNT]),
    sample:{at,date:new Date(at).toISOString().slice(0,10),used:{
      workers:91000,reads:121,writes:22,deletes:3,lists:4,objects:5,rowsRead:6,rowsWritten:7
    }}
  });
}
