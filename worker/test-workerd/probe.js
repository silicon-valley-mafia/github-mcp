import {quotaTick, quotaStatus, collectDay} from '../src/cf-quota.js';
// Test-only probe (see wrangler.toml here): exercises the real TimedShadow Durable Object in workerd through a stub,
// i.e. exactly the RPC path the production binding will use later. GET /health -> "ok" (no object touched);
// GET /run?name=<object> -> JSON of the stub calls.
export { TimedShadow } from "../src/timed-shadow-entry.js";
export { PolicyBook } from '../src/policy-book-entry.js';

const ID = "aaaaaaaaaaaaaaaa";
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === '/quota-redirect') {
      const fixture={GH_REPO:'test/source',MCP_GH_PAT:'fixture',CF_ANALYTICS_ACCOUNT:'fixture',CF_ANALYTICS_TOKEN:'fixture'};
      const modes=[];
      const send=async (target,init)=>{
        // Use the real runtime Request parser, but never contact either upstream.
        modes.push(new Request(target,init).redirect);
        return Response.redirect('https://invalid.example/never',307);
      };
      const now=Date.UTC(2026,11,21,4,5);
      let rejected=false;
      try {await quotaTick(fixture,{left:()=>40,fetch:send},now);} catch {rejected=true;}
      const status=await quotaStatus(fixture,now,send);
      const day=await collectDay(fixture,send,now-10000,now,{objects:null,sql:null});
      return Response.json({rejected,modes,outcome:status.outcome,analyticsRejected:!!day.error});
    }
    if (url.pathname === '/book') {
      const book = env.POLICY_BOOK.get(env.POLICY_BOOK.idFromName(crypto.randomUUID()));
      const text = ` {"connections":{"${ID}":{ "label":"local-marker", "old":1.0 }}}\r\n`;
      const seeded = await book.seed(text);
      const replay = await book.seed(text);
      const status = await book.status();
      const proof = await book.digests(['bbbbbbbbbbbbbbbb']);
      const same = (await book.read()).text === text;
      const stale = await book.commit(null,'{}');
      const accepted = await book.commit(status.digest,'{}');
      const observation = await book.observe(accepted.digest,text,'connection');
      const checked = await book.seed(text,true);
      await env.STATE.put('profiles',text);
      const flip=await book.setMode('book',checked.digest,'kv');
      const base=await book.writerRead();
      const published=await book.commit(base.digest,text+' ','connection');
      const exact=await env.STATE.get('profiles')===text+' ';
      const back=await book.setMode('kv',published.digest,'book');
      if (!flip.ok || !published.published || !exact || !back.ok) throw Error('local writer probe failed');
      return Response.json({seeded,replay,status,proof,same,stale,accepted,observation,checked});
    }
    if (url.pathname !== "/run") return new Response("not found", { status: 404 });
    const stub = env.TIMED_SHADOW.get(env.TIMED_SHADOW.idFromName(url.searchParams.get("name") || "probe"));
    const out = {};
    const step = async (k, f) => { try { out[k] = await f(); } catch (e) { out[k] = { thrown: String((e && e.message) || e) }; } };
    await step("read", () => stub.read(ID));
    await step("enable", () => stub.command({ type: "enable_feature", request_id: "e1", expected_epoch: 0 }));
    await step("replay", () => stub.command({ type: "enable_feature", request_id: "e1", expected_epoch: 0 }));
    await step("bad", () => stub.command({ type: "enable_feature", request_id: "e2", expected_epoch: 7 }));
    await step("readAfter", () => stub.read(ID));
    // step 3c: seed selected classic rows over RPC (one stored with a label + opaque member, one inherited)
    const snapshot_at = new Date(Date.now() - 1000).toISOString();
    await step("seed", () => stub.command({ type: "seed", request_id: "sd-" + Date.now(), snapshot_at, default_tier: "read-only",
      rows: [{ id: ID, classic: { tier: "read-only", label: "probe", repos: ["o/r"], expires_at: "", opaque: 1 } }, { id: "bbbbbbbbbbbbbbbb", classic: null }] }));
    await step("readSeeded", () => stub.read(ID));
    await step("fetchStatus", async () => (await stub.fetch("https://shadow/anything")).status);
    await step("noOtherRpc", async () => { try { await stub.listRows(); return "callable"; } catch { return "refused"; } });
    return Response.json(out);
  },
};
