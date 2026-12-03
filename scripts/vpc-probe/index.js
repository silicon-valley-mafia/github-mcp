// Throw-away Worker for .github/workflows/vpc-probe.yml (#104): calls the runner side of a named tunnel through the
// Workers VPC Service binding RUNNER_VPC and reports what came back. Deployed and deleted by the same workflow run.
export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (!env.PROBE_KEY || u.searchParams.get("k") !== env.PROBE_KEY) return new Response("no", { status: 403 });
    const size = Math.min(Number(u.searchParams.get("bytes") || 0), 8 * 1024 * 1024);
    const t0 = Date.now();
    const out = { binding: Boolean(env.RUNNER_VPC) };
    try {
      const init = size > 0
        ? { method: "POST", body: "x".repeat(size), headers: { "content-type": "text/plain", "x-probe": "1" } }
        : { method: "GET", headers: { "x-probe": "1" } };
      const r = await env.RUNNER_VPC.fetch("http://127.0.0.1:8090/probe", { ...init, signal: AbortSignal.timeout(20000) });
      out.status = r.status;
      out.body = (await r.text()).slice(0, 400);
    } catch (e) {
      out.error = String((e && e.message) || e).slice(0, 300);
    }
    out.ms = Date.now() - t0;
    return Response.json(out);
  },
};
