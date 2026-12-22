// Agent review 2026-12-13, low list (batch G-G): scheduled() settings, top-level catch, /health KV cost,
// capped OAuth/admin bodies, no false "more access" prompt, App list after login + visible session end.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import worker, { _resetMemory, _resetHealthMemo, HEALTH_MEMO_MS } from "../src/index.js";
import { readCapped, BODY_MAX } from "../src/oauth.js";
import { wideningChanges } from "../src/admin-status.js";

const MCP_KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-bbbbbbbbbbbbbbbb";
function kv(reads) {
  const m = new Map();
  return { m, async get(k, t) { reads && reads.push(k); const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const ctx = { waitUntil() {} };

test("/health anonymous: at most 4 KV reads, then served from memory for 10 s; keys still get the full record", async () => {
  _resetMemory(); _resetHealthMemo();
  const reads = [];
  const env = { MCP_KEY, RUNNER_KEY, STATE: kv(reads), AUDIT: "off", PROFILES: "off" };
  await env.STATE.put("settings", JSON.stringify({ values: {} })); // settings are read once by withSettings
  await env.STATE.put("runner", JSON.stringify({ url: "https://x.trycloudflare.com", at: Date.now() }));
  reads.length = 0;
  const h = () => worker.fetch(new Request("https://w.example.workers.dev/health"), env, ctx);
  const j = await (await h()).json();
  assert.deepEqual(Object.keys(j).sort(), ["name", "ok", "runner", "runner_b", "version"]);
  assert.equal(j.runner, "up");
  const healthReads = reads.filter((k) => k !== "settings");
  assert.ok(healthReads.length <= 3, `reads: ${healthReads.join(",")}`); // runner, runner_b, waking_b
  assert.ok(!healthReads.includes("tools") && !healthReads.includes("waking"), "no tools / settings / waking when up");
  reads.length = 0;
  for (let i = 0; i < 5; i++) await h();
  assert.deepEqual(reads.filter((k) => k !== "settings"), [], "memo: no KV reads");
  assert.equal(HEALTH_MEMO_MS, 10000);
  const full = await (await worker.fetch(new Request("https://w.example.workers.dev/health", { headers: { "x-runner-key": RUNNER_KEY } }), env, ctx)).json();
  assert.equal(full.configured.kv, true);
});

test("top-level catch: logs and answers /mcp with a JSON-RPC error", async () => {
  _resetMemory(); _resetHealthMemo();
  const boom = { get: async (k) => { if (k === "settings") return null; throw new Error("kv down"); }, put: async () => { throw new Error("kv down"); }, delete: async () => {} };
  const env = { MCP_KEY, RUNNER_KEY, STATE: boom, AUDIT: "off", PROFILES: "off" };
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.join(" "));
  try {
    // anonymous /health has no try/catch of its own: the KV failure reaches the top-level catch
    const r = await worker.fetch(new Request("https://w.example.workers.dev/health"), env, ctx);
    assert.equal(r.status, 500);
    assert.deepEqual(await r.json(), { error: "internal error" });
    assert.ok(logged.some((l) => /unhandled GET \/health/.test(l) && /kv down/.test(l)), "logged with path and cause");
    boom.get=async()=>{throw Error('kv down: Bearer synthetic-only-0123456789abcdefgh');};
    _resetHealthMemo();
    const failed=await worker.fetch(new Request('https://w.example.workers.dev/health'),env,ctx);
    assert.equal(failed.status,500);
    assert.match(logged.at(-1),/kv down.*redacted/);
    assert.doesNotMatch(logged.join(' '),/synthetic-only/);
  } finally { console.error = orig; }
  const src = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(src, /if \(path === "\/mcp"\) return json\(\{ jsonrpc: "2\.0", id: null, error: \{ code: -32603/);
});

test("scheduled() gets the runtime settings like fetch", () => {
  const src = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const sch = src.slice(src.indexOf("async scheduled(event, rawEnv, ctx)"));
  assert.match(sch.slice(0, 200), /wrapState\(await withSettings\(rawEnv\)\)/);
});

test("capped bodies: readCapped stops at the limit; OAuth form, registration, CIMD and admin bodies use it", async () => {
  const big = new Response("x".repeat(BODY_MAX + 1)).body;
  assert.equal(await readCapped(big), null);
  assert.equal(await readCapped(new Response("héllo").body), "héllo");
  assert.equal(await readCapped(null), "");
  // a body that never ends is cut, not read to the end
  let pulled = 0;
  const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(4096)); } });
  assert.equal(await readCapped(endless, 10000), null);
  assert.ok(pulled < 10, "stopped early");
  const oa = fs.readFileSync(new URL("../src/oauth.js", import.meta.url), "utf8");
  assert.doesNotMatch(oa, /await request\.text\(\)|await request\.json\(\)|await r\.text\(\)/);
  assert.match(oa, /CIMD_CACHE_MAX/);
  const ad = fs.readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.match(ad, /async function readBody\(request\) \{ try \{ const t = await readCapped\(request\.body, ADMIN_BODY_MAX\)/);
});

test("no false 'more access' prompt: the page's typed token lists equal the stored arrays", () => {
  const tiers = ["read-only", "write", "full"];
  const stored = { tier: "write", extra_tokens: ["friend-a", "friend-b"], token_access: ["main", "friend-a"] };
  const page = { tier: "write", extra_tokens: "friend-a, friend-b", token_access: "main, friend-a" };
  assert.deepEqual(wideningChanges(stored, page, tiers), []);
  assert.deepEqual(wideningChanges(stored, { ...page, extra_tokens: "FRIEND-B friend-a", token_access: "friend-a,main" }, tiers), [], "order, case and separators");
  // real widenings are still caught
  assert.deepEqual(wideningChanges(stored, { ...page, token_access: "default" }, tiers), ["GitHub tokens: main, friend-a -> all (default)"]);
  assert.deepEqual(wideningChanges(stored, { ...page, token_access: "main, friend-a, friend-c" }, tiers), ["GitHub tokens added: friend-c"]);
  assert.deepEqual(wideningChanges(stored, { ...page, extra_tokens: "friend-a, friend-b, friend-c" }, tiers), ["extra tokens: friend-a, friend-b -> friend-a, friend-b, friend-c"]);
  assert.deepEqual(wideningChanges({ extra_tokens: "default" }, { extra_tokens: "" }, tiers), []);
  // the function still runs on its own inside the page (it is injected with toString)
  const fn = new Function("return " + wideningChanges.toString())();
  assert.deepEqual(fn(stored, page, tiers), []);
});

test("admin page: the App list loads after login; an ended login shows the login box with a message", () => {
  const ad = fs.readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.match(ad, /if\(s===200\)\{\$\("lmsg"\)\.textContent="";load\(\);xLoad\(\);bLoad\(\);cLoad\(\);faLoad\(\)\}/);
  assert.match(ad, /if\(r\.status===401&&p!=="\/admin\/login"&&\$\("app"\)\.style\.display==="block"\)\{\$\("login"\)\.style\.display="";\$\("lmsg"\)\.textContent="Your admin login ended/);
});
