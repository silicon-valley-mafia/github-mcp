// No Worker polling. The shell owns the PID; Node probes only the local
// protocol endpoint and marks the generation ready after discovery succeeds.
export function officialHealth({generation, probe, refresh, requestRestart, timeoutMs=5000}) {
  let busy=false, current=null, failures=0, degraded=true, probes=0, restarts=0;
  async function tick() {
    if (busy) return;
    busy=true;
    try {
      const pid=generation();
      if (!pid) throw Error('missing official generation');
      const list=await probe(AbortSignal.timeout(timeoutMs));
      if (!Array.isArray(list) || !list.length || list.some(t=>!t?.name)) throw Error('invalid tools/list');
      if (generation() !== pid) { degraded=true; return; }
      if (current!==pid || degraded) await refresh(list);
      current=pid; failures=0; degraded=false;
    } catch {
      degraded=true;
      if (++failures>=3) {
        try { requestRestart(); restarts++; failures=0; } catch { /* retry next tick */ }
      }
    } finally { probes++; busy=false; }
  }
  return {tick, stats:()=>({degraded,failures,probes,restart_requests:restarts})};
}
