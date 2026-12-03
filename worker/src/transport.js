// Runner transport (#104). The Worker reaches the runner one of two ways:
//   quick: a Cloudflare Quick Tunnel - public https://<random>.trycloudflare.com address (the default, no setup).
//   vpc:   a NAMED Cloudflare Tunnel reached through a Workers VPC Service binding (no public address, no domain
//          needed). One tunnel + VPC Service per hand-over slot: binding RUNNER_VPC (default slot) and RUNNER_VPC_H
//          (slot "h"). deploy.yml adds the bindings when the services exist (scripts/cf-vpc.sh).
// The runner picks with the repository variable RUNNER_TUNNEL = quick (default) | named | auto (named, else quick).
// Every Worker -> runner request goes through runnerFetch, so the rest of the Worker never sees the difference.

// The VPC Service routes to 127.0.0.1:8090 whatever the URL says; this host also matches what the runner server
// expects as Host (same as the Quick Tunnel's --http-host-header).
export const VPC_ORIGIN = "http://127.0.0.1:8090";

export const vpcSlot = (v) => (v === "h" ? "h" : "");
export const vpcBinding = (env, slot) => {
  const b = vpcSlot(slot) === "h" ? env.RUNNER_VPC_H : env.RUNNER_VPC;
  return b && typeof b.fetch === "function" ? b : null;
};
export const vpcBindings = (env) => ({ default: !!vpcBinding(env, ""), h: !!vpcBinding(env, "h") });

export function runnerFetch(env, runner, path, init) {
  if (runner && runner.transport === "vpc") {
    const b = vpcBinding(env, runner.slot);
    if (!b) return Promise.reject(new Error(`no Workers VPC binding for runner slot ${runner.slot || "default"}`));
    return b.fetch(`${VPC_ORIGIN}${path}`, init);
  }
  return fetch(`${runner.url}${path}`, init);
}

// Registration check for a vpc runner: there is no public address the runner could test itself through, so the
// Worker calls GET /status through the binding before accepting it. The reply must come from THIS run (a named
// tunnel can still hold a connector of an older run for a short while).
export async function vpcSelfTest(env, slot, runId, timeoutMs = 10000) {
  const b = vpcBinding(env, slot);
  if (!b) return { ok: false, detail: `this Worker has no Workers VPC binding for slot ${slot || "default"} (redeploy after scripts/cf-vpc.sh ensure)`, missing: true };
  const t0 = Date.now();
  try {
    const r = await b.fetch(`${VPC_ORIGIN}/status`, { headers: { "x-runner-key": env.RUNNER_KEY }, signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    if (r.status !== 200) return { ok: false, detail: `GET /status through the binding answered HTTP ${r.status}` };
    let s = {};
    try { s = JSON.parse(text); } catch { return { ok: false, detail: "GET /status through the binding did not return JSON" }; }
    if (runId && s.run_id && String(s.run_id) !== String(runId)) return { ok: false, detail: "the binding reached another runner run (old connector still attached); retry in a moment" };
    return { ok: true, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, detail: `GET /status through the binding failed: ${String((e && e.message) || e).slice(0, 200)}` };
  }
}
