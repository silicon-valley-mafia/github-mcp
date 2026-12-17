// Test-only probe (see wrangler.toml here): exercises the real TimedShadow Durable Object in workerd through a stub,
// i.e. exactly the RPC path the production binding will use later. GET /health -> "ok" (no object touched);
// GET /run?name=<object> -> JSON of the stub calls.
export { TimedShadow } from "../src/timed-shadow-entry.js";

const ID = "aaaaaaaaaaaaaaaa";
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname !== "/run") return new Response("not found", { status: 404 });
    const stub = env.TIMED_SHADOW.get(env.TIMED_SHADOW.idFromName(url.searchParams.get("name") || "probe"));
    const out = {};
    const step = async (k, f) => { try { out[k] = await f(); } catch (e) { out[k] = { thrown: String((e && e.message) || e) }; } };
    await step("read", () => stub.read(ID));
    await step("enable", () => stub.command({ type: "enable_feature", request_id: "e1", expected_epoch: 0 }));
    await step("replay", () => stub.command({ type: "enable_feature", request_id: "e1", expected_epoch: 0 }));
    await step("bad", () => stub.command({ type: "enable_feature", request_id: "e2", expected_epoch: 7 }));
    await step("readAfter", () => stub.read(ID));
    await step("fetchStatus", async () => (await stub.fetch("https://shadow/anything")).status);
    await step("noOtherRpc", async () => { try { await stub.listRows(); return "callable"; } catch { return "refused"; } });
    return Response.json(out);
  },
};
