// #77 follow-up: one write at a time per branch ACROSS runners (hand-over overlap, split layout), taken in the
// Worker through a Durable Object per owner/repo#branch (src/branch-lock.js).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings, BranchLock } from "../src/index.js";
import { keyId } from "../src/profiles.js";
import { lockKeyFor, acquireBranch, releaseBranch, branchLockOn, BranchBusy } from "../src/branch-lock.js";
import { lockKeyFor as runnerKey } from "../../runner/queue.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Fake namespace running the real class; requests run concurrently (a Durable Object serves several at once while one
// waits, and BranchLock keeps no storage, so there are no input gates to mimic).
function namespace() {
  const objs = new Map();
  return {
    objs,
    idFromName: (n) => n,
    get: (n) => {
      if (!objs.has(n)) objs.set(n, new BranchLock({}, {}));
      const o = objs.get(n);
      return { fetch: (url, init) => o.fetch(new Request(url, init)) };
    },
  };
}
const post = (o, path) => o.fetch(new Request(`https://branch-lock${path}`, { method: "POST" })).then((r) => r.json());
const T = (n) => `ticket-${String(n).padStart(4, "0")}`;

test("lockKeyFor is one function for the Worker and the runner", () => {
  assert.equal(runnerKey, lockKeyFor);
  const c = (name, a) => ({ method: "tools/call", params: { name, arguments: a } });
  assert.equal(lockKeyFor(c("commit_files", { owner: "Me", repo: "App", branch: "refs/heads/main" }), true), "me/app#main");
  assert.equal(lockKeyFor(c("get_file_contents", { owner: "me", repo: "app", ref: "main" }), true), null, "reads never");
  assert.equal(lockKeyFor(c("issue_write", { owner: "me", repo: "app" }), true), null, "no branch named");
});

test("BranchLock: first come first served; release only with the holder's token; next one gets the turn", async () => {
  const o = new BranchLock({}, {});
  const a = await post(o, `/acquire?ticket=${T(1)}&lease=60000&poll=0`);
  assert.equal(a.granted, true);
  const pending = post(o, `/acquire?ticket=${T(2)}&lease=60000&poll=2000`);
  const c = await post(o, `/acquire?ticket=${T(3)}&lease=60000&poll=0`);
  assert.deepEqual([c.granted, c.position], [false, 2], "third in line behind the waiting second");
  assert.equal((await post(o, `/release?token=wrong-token`)).released, false);
  assert.equal((await post(o, `/release?token=${a.token}`)).released, true);
  const b = await pending;
  assert.equal(b.granted, true, "the long-poll is woken at once");
  const c2 = await post(o, `/acquire?ticket=${T(3)}&lease=60000&poll=0`);
  assert.equal(c2.granted, false);
  await post(o, `/release?token=${b.token}`);
  const c3 = await post(o, `/acquire?ticket=${T(3)}&lease=60000&poll=0`);
  assert.equal(c3.granted, true, "a waiter between two polls keeps its turn and gets it on the next poll");
  await post(o, `/release?token=${c3.token}`);
  assert.deepEqual(await (await o.fetch(new Request("https://branch-lock/state"))).json(), { held: false, until: null, waiting: 0 });
});

test("BranchLock: a lease ends by itself; a waiter that stopped polling loses its place; leave works", async () => {
  let now = 1_000_000;
  const o = new BranchLock({}, {}, () => now);
  const a = await post(o, `/acquire?ticket=${T(1)}&lease=1000&poll=0`);
  assert.equal(a.granted, true);
  await post(o, `/acquire?ticket=${T(2)}&lease=1000&poll=0`); // waits, then goes away (never polls again)
  await post(o, `/acquire?ticket=${T(3)}&lease=1000&poll=0`);
  now += 1001; // holder's lease over -> T2 is offered the turn (grace), but T2 is gone
  now += 6000; // grace over, and T2 / T3 both missed their poll window
  const d = await post(o, `/acquire?ticket=${T(4)}&lease=1000&poll=0`);
  assert.equal(d.granted, true, "expired lease and vanished waiters never block the branch");
  assert.equal((await post(o, `/release?token=${a.token}`)).released, false, "an expired token can't release the new holder");
  await post(o, `/acquire?ticket=${T(5)}&lease=1000&poll=0`);
  await post(o, `/leave?ticket=${T(5)}`);
  await post(o, `/release?token=${d.token}`);
  assert.equal((await (await o.fetch(new Request("https://branch-lock/state"))).json()).waiting, 0);
  assert.equal((await post(o, "/acquire?ticket=x&poll=0")).error, "bad ticket");
});

test("BranchLock: a turn picked up after waiting between polls gets the FULL lease, not the 5 s grace", async () => {
  let now = 2_000_000;
  const o = new BranchLock({}, {}, () => now);
  const a = await post(o, `/acquire?ticket=${T(1)}&lease=60000&poll=0`);
  await post(o, `/acquire?ticket=${T(2)}&lease=60000&poll=0`); // waiting, between polls
  await post(o, `/release?token=${a.token}`); // T2's turn is reserved (grace)
  now += 1000;
  const b = await post(o, `/acquire?ticket=${T(2)}&lease=60000&poll=0`);
  assert.equal(b.granted, true);
  now += 30000; // long write: well past the grace, inside the lease
  const c = await post(o, `/acquire?ticket=${T(3)}&lease=60000&poll=0`);
  assert.equal(c.granted, false, "T2 still holds the branch");
  await post(o, `/release?token=${b.token}`);
  assert.equal((await post(o, `/acquire?ticket=${T(3)}&lease=60000&poll=0`)).granted, true);
});

test("acquireBranch: off without the binding or with WORKER_BRANCH_LOCK=off; times out with BranchBusy; fails open", async () => {
  const msg = { method: "tools/call", params: { name: "commit_files", arguments: { owner: "me", repo: "app", branch: "main" } } };
  assert.equal(await acquireBranch({}, msg), null);
  assert.equal(branchLockOn({ BRANCH_LOCKS: namespace(), WORKER_BRANCH_LOCK: "off" }), false);
  const env = { BRANCH_LOCKS: namespace(), BRANCH_LOCK_WAIT_MS: "300" };
  const h = await acquireBranch(env, msg);
  assert.equal(h.key, "me/app#main");
  await assert.rejects(acquireBranch(env, msg), (e) => e instanceof BranchBusy && /waited 300 ms for another write to me\/app#main/.test(e.message));
  await releaseBranch(h);
  const h2 = await acquireBranch(env, msg);
  assert.ok(h2, "free again after release (the timed-out waiter left the line)");
  await releaseBranch(h2);
  const broken = { BRANCH_LOCKS: { idFromName: (n) => n, get: () => ({ fetch: async () => { throw new Error("DO down"); } }) } };
  const o = await acquireBranch(broken, msg);
  assert.deepEqual([o.open, o.key, o.token], [true, "me/app#main", undefined], "lock unreachable: the call goes ahead (runner lock still applies)");
  assert.match(o.reason, /^acquire: DO down/);
  const bad = { BRANCH_LOCKS: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response(JSON.stringify({ error: "bad ticket" })) }) } };
  assert.equal((await acquireBranch(bad, msg)).reason, "acquire: bad ticket");
  await releaseBranch(o); // no-op, never throws
});

// ---------- Worker: two runners serving at once (hand-over) never run two writes to one branch together ----------
const MCP_KEY = "client-key-bbbbbbbbbbbbbbbbb";
const OLD = "https://old-runner-tunnel.trycloudflare.com", NEW = "https://new-runner-tunnel.trycloudflare.com";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
let log = [];
let delay = 80;
let streamed = false; // the runner answers at once with headers and finishes the body (= the write) later
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u === `${OLD}/mcp` || u === `${NEW}/mcp`) {
    const m = JSON.parse(init.body);
    const who = u === `${OLD}/mcp` ? "old" : "new";
    log.push(`start ${who} ${m.params.arguments.branch || m.params.arguments.path}`);
    if (streamed) {
      const body = new ReadableStream({ async start(c) {
        await sleep(delay);
        log.push(`end ${who} ${m.params.arguments.branch}`);
        c.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `ran on ${who}` }], isError: false } })));
        c.close();
      } });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    }
    await sleep(delay);
    log.push(`end ${who} ${m.params.arguments.branch || m.params.arguments.path}`);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `ran on ${who}` }], isError: false } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(null, { status: 204 });
};
async function setup(extra = {}) {
  _resetMemory(); _resetSettings();
  const env = { MCP_KEY, RUNNER_KEY: "runner-key-zzzzzzzzzzzzzzzz", MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "off", BRANCH_LOCKS: namespace(), ...extra };
  env.STATE.m.set("runner", JSON.stringify({ url: OLD, run_id: "7", at: Date.now(), caps: ["unwrap"] }));
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "x", connections: { [await keyId(MCP_KEY)]: { tier: "full" } } }));
  return env;
}
const call = (env, name, args) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } }),
}), env, { waitUntil() {} }).then((r) => r.json());
const write = (branch) => ({ owner: "me", repo: "app", branch, message: "m", files: [{ path: "a.txt", text: "x" }] });

test("Worker: the second write to a branch reaches the NEW runner only after the old runner's write finished", async () => {
  const env = await setup(); log = []; delay = 80;
  const first = call(env, "commit_files", write("main"));
  // Wait until the first write has really started on the old runner (a fixed 20 ms was too short on slow macOS Intel
  // runners: platform-e2e run 49255888945), then the hand-over registers the new one.
  for (let t = 0; !log.includes("start old main") && t < 500; t++) await sleep(5);
  assert.ok(log.includes("start old main"), "the first write started on the old runner");
  env.STATE.m.set("runner", JSON.stringify({ url: NEW, run_id: "8", at: Date.now(), caps: ["unwrap"] }));
  _resetMemory();
  const second = call(env, "commit_files", write("main"));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.result.content[0].text, "ran on old");
  assert.equal(b.result.content[0].text, "ran on new");
  assert.deepEqual(log, ["start old main", "end old main", "start new main", "end new main"]);
});

test("Worker: the turn ends only when the runner's reply is complete (streamed reply)", async () => {
  const env = await setup(); log = []; delay = 80; streamed = true;
  try {
    const [a, b] = await Promise.all([call(env, "commit_files", write("main")), sleep(10).then(() => call(env, "commit_files", write("main")))]);
    assert.equal(a.result.content[0].text, "ran on old");
    assert.equal(b.result.content[0].text, "ran on old");
    assert.deepEqual(log, ["start old main", "end old main", "start old main", "end old main"]);
  } finally { streamed = false; }
});

test("Worker: other branches and reads never wait; WORKER_BRANCH_LOCK=off restores the old behaviour", async () => {
  let env = await setup(); log = []; delay = 60;
  await Promise.all([call(env, "commit_files", write("main")), call(env, "commit_files", write("dev")), call(env, "get_file_contents", { owner: "me", repo: "app", path: "r.md" })]);
  assert.deepEqual(log.slice(0, 3).map((x) => x.split(" ")[0]), ["start", "start", "start"], "all three ran together");
  env = await setup({ WORKER_BRANCH_LOCK: "off" }); log = [];
  await Promise.all([call(env, "commit_files", write("main")), call(env, "commit_files", write("main"))]);
  assert.deepEqual(log.slice(0, 2), ["start old main", "start old main"], "off: no Worker lock (the runner's lock still serialises)");
});

test("Worker: waiting too long -> QUEUE_TIMEOUT, retryable, nothing forwarded", async () => {
  const env = await setup({ BRANCH_LOCK_WAIT_MS: "100" }); log = []; delay = 400;
  const [a, b] = await Promise.all([call(env, "commit_files", write("main")), sleep(20).then(() => call(env, "commit_files", write("main")))]);
  assert.equal(a.result.isError, false);
  assert.equal(b.result.isError, true);
  assert.match(b.result.content[0].text, /^QUEUE_TIMEOUT \(retryable\): waited 100 ms for another write to me\/app#main.*Nothing was read or changed/);
  assert.equal(log.filter((x) => x.startsWith("start")).length, 1);
});

test("Worker: lock unreachable -> write still forwarded, but recorded (KV note for /status, audit lock: open)", async () => {
  const seen = [];
  const env = await setup({ AUDIT: "on", BRANCH_LOCKS: { idFromName: (n) => n, get: () => ({ fetch: async () => { throw new Error("DO down"); } }) } });
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { if (String(url) === `${OLD}/mcp`) seen.push(init.headers); return orig(url, init); };
  const warn = console.warn; const warned = []; console.warn = (m) => warned.push(String(m));
  const waits = [];
  try {
    log = []; delay = 10;
    const r = await worker.fetch(new Request("https://w.example.workers.dev/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "commit_files", arguments: write("main") } }),
    }), env, { waitUntil(p) { waits.push(p); } }).then((x) => x.json());
    await Promise.all(waits);
    assert.equal(r.result.content[0].text, "ran on old", "fails open: the write went ahead");
    const note = JSON.parse(env.STATE.m.get("branch_lock_open"));
    assert.equal(note.count, 1);
    assert.match(note.reason, /^acquire: DO down/);
    assert.equal(JSON.stringify(note).includes("me/app"), false, "no repo name in KV");
    assert.ok(warned.some((m) => /branch lock unavailable/.test(m)));
    const h = seen[0] instanceof Headers ? seen[0].get("x-audit") : (seen[0] || {})["x-audit"];
    const events = JSON.parse(decodeURIComponent(escape(atob(h.replace(/-/g, "+").replace(/_/g, "/")))));
    assert.equal(events[events.length - 1].lock, "open");
    // second pass counts up; a normal (locked) call has no lock field
    await worker.fetch(new Request("https://w.example.workers.dev/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "commit_files", arguments: write("main") } }),
    }), env, { waitUntil(p) { waits.push(p); } });
    await Promise.all(waits);
    assert.equal(JSON.parse(env.STATE.m.get("branch_lock_open")).count, 2);
    assert.equal(JSON.parse(env.STATE.m.get("branch_lock_open")).first_at, note.first_at);
    const env2 = await setup({ AUDIT: "on" }); seen.length = 0;
    await call(env2, "commit_files", write("main"));
    const h2 = seen[0] instanceof Headers ? seen[0].get("x-audit") : (seen[0] || {})["x-audit"];
    const ev2 = JSON.parse(decodeURIComponent(escape(atob(h2.replace(/-/g, "+").replace(/_/g, "/")))));
    assert.equal(ev2[ev2.length - 1].lock, undefined);
    assert.equal(env2.STATE.m.get("branch_lock_open"), undefined);
  } finally { globalThis.fetch = orig; console.warn = warn; }
});
