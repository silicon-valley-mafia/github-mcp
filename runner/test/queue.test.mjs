import test from "node:test";
import assert from "node:assert/strict";
import { queueConfig, lockKeyFor, makeQueue, withQueue } from "../queue.mjs";
import { createHandler } from "../aggregator.mjs";

test("integration: queue ON in front of the real aggregator handler gives the same replies as queue OFF", async () => {
  const KEY = "runner-key-xxxxxxxxxxxxxxxx";
  let active = 0, maxActive = 0;
  const callOfficialImpl = async (url, token, msg) => {
    active++; maxActive = Math.max(maxActive, active);
    await sleep(10);
    active--;
    return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `did ${msg.params && msg.params.name}` }] } };
  };
  const agg = createHandler({ runnerKey: KEY, token: "t", gmsUrl: "http://x/", tools: {}, callOfficialImpl });
  const req = (id, name, args) => {
    const buf = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
    return { url: "/mcp", method: "POST", headers: { "x-runner-key": KEY }, async *[Symbol.asyncIterator]() { yield buf; } };
  };
  const send = async (h, id, name, args) => { const r = fakeRes(); await h(req(id, name, args), r); return JSON.parse(r.body); };
  const off = withQueue(agg.http, makeQueue({ enabled: false, concurrency: 1, maxPending: 0, maxWaitMs: 100 }));
  const on = withQueue(agg.http, makeQueue({ enabled: true, concurrency: 4, maxPending: 50, maxWaitMs: 5000 }));
  const a = await send(off, 1, "create_or_update_file", { owner: "o", repo: "r", branch: "main" });
  const b = await send(on, 1, "create_or_update_file", { owner: "o", repo: "r", branch: "main" });
  assert.deepEqual(b, a);
  maxActive = 0;
  const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => send(on, i + 10, "create_or_update_file", { owner: "o", repo: "r", branch: "main" })));
  assert.equal(maxActive, 1, "same-branch writes reached GitHub one at a time");
  assert.deepEqual(replies.map((r) => r.id), [10, 11, 12, 13, 14, 15]);
  maxActive = 0;
  await Promise.all(Array.from({ length: 6 }, (_, i) => send(on, i + 20, "get_file_contents", { owner: "o", repo: "r" })));
  assert.ok(maxActive > 1 && maxActive <= 4, `reads overlapped up to the limit (saw ${maxActive})`);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (name, args = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
// A task that records how many tasks ran at the same time.
function tracker() {
  let now = 0;
  const t = { max: 0, order: [] };
  t.task = (label, ms = 15) => async () => { now++; t.max = Math.max(t.max, now); t.order.push(`start:${label}`); await sleep(ms); t.order.push(`end:${label}`); now--; return label; };
  return t;
}

test("config: off by default; numbers validated with safe fallbacks", () => {
  assert.equal(queueConfig({}).enabled, false);
  assert.deepEqual(queueConfig({ QUEUE: "ON", QUEUE_CONCURRENCY: "2", QUEUE_MAX_PENDING: "5", QUEUE_MAX_WAIT_MS: "1000" }),
    { enabled: true, branchLock: true, mode: "queue", concurrency: 2, maxPending: 5, shareMax: 50, maxWaitMs: 1000 });
  const bad = queueConfig({ QUEUE: "on", QUEUE_CONCURRENCY: "0", QUEUE_MAX_WAIT_MS: "999999" });
  assert.equal(bad.concurrency, 4);
  assert.equal(bad.maxWaitMs, 60000);
});

test("config: unset workflow variables arrive as empty strings -> defaults (live bug 2026-12-01: '' became maxPending 0)", () => {
  const c = queueConfig({ QUEUE: "on", QUEUE_CONCURRENCY: "", QUEUE_MAX_PENDING: "", QUEUE_MAX_WAIT_MS: "  " });
  assert.deepEqual(c, { enabled: true, branchLock: true, mode: "queue", concurrency: 4, maxPending: 100, shareMax: 50, maxWaitMs: 60000 });
  assert.equal(queueConfig({ QUEUE: "on", QUEUE_MAX_PENDING: "0" }).maxPending, 0, "an explicit 0 is still allowed");
});

test("lock keys: reads none; writes per owner/repo#branch (case-insensitive); repo-less writes per tool", () => {
  assert.equal(lockKeyFor(call("get_file_contents", { owner: "O", repo: "R" })), null);
  assert.equal(lockKeyFor(call("create_or_update_file", { owner: "O", repo: "R", branch: "refs/heads/dev" })), "o/r#dev");
  assert.equal(lockKeyFor(call("commit_files", { owner: "o", repo: "r" })), "o/r#*");
  assert.equal(lockKeyFor(call("create_gist", {})), "tool:create_gist");
  assert.equal(lockKeyFor({ method: "tools/list" }), null);
});

test("BRANCH_LOCK: on by default (also when the variable arrives empty), off only when set to off", () => {
  assert.equal(queueConfig({}).mode, "branch_lock");
  assert.equal(queueConfig({ BRANCH_LOCK: "" }).mode, "branch_lock");
  assert.equal(queueConfig({ BRANCH_LOCK: " ON " }).mode, "branch_lock");
  assert.equal(queueConfig({ BRANCH_LOCK: "Off" }).mode, "off");
  assert.equal(queueConfig({ BRANCH_LOCK: "off", QUEUE: "on" }).mode, "queue", "the queue always locks branches");
  assert.equal(queueConfig({}).enabled, false, "the full queue stays off by default");
});

test("lock keys in branch-lock mode: only writes that name a branch", () => {
  assert.equal(lockKeyFor(call("create_or_update_file", { owner: "O", repo: "R", branch: "refs/heads/dev" }), true), "o/r#dev");
  assert.equal(lockKeyFor(call("update_ref", { owner: "o", repo: "r", ref: "heads/x", sha: "a" }), true), "o/r#x");
  assert.equal(lockKeyFor(call("upload_chunk", { seq: 0, data_base64: "AA==" }), true), null, "uploads never wait");
  assert.equal(lockKeyFor(call("issue_write", { owner: "o", repo: "r", method: "create" }), true), null);
  assert.equal(lockKeyFor(call("create_gist", {}), true), null);
  assert.equal(lockKeyFor(call("get_file_contents", { owner: "o", repo: "r", ref: "main" }), true), null, "reads never lock");
});

test("branch-lock mode: same-branch writes one at a time in order; everything else unlimited", async () => {
  const q = makeQueue({ enabled: false, branchLock: true, mode: "branch_lock", concurrency: 1, maxPending: 100, maxWaitMs: 5000 });
  const same = tracker();
  await Promise.all([1, 2, 3, 4].map((i) => q.run("o/r#main", same.task(i))));
  assert.equal(same.max, 1);
  assert.deepEqual(same.order.filter((s) => s.startsWith("start:")), ["start:1", "start:2", "start:3", "start:4"]);
  const other = tracker();
  await Promise.all(Array.from({ length: 20 }, (_, i) => q.run(i < 10 ? null : `o/r#b${i}`, other.task(i))));
  assert.equal(other.max, 20, "concurrency 1 is ignored: reads + different branches all overlap");
  assert.equal(q.stats().mode, "branch_lock");
  assert.equal(q.stats().started, 14, "4 same-branch + 10 branch writes counted; key-less calls are not");
});

test("withQueue in branch-lock mode: two writes to one branch reach the tool one at a time; uploads in parallel", async () => {
  let active = 0, max = 0;
  const inner = async (req, res) => { for await (const _ of req) {} active++; max = Math.max(max, active); await sleep(15); active--; res.writeHead(200); res.end("{}"); };
  const h = withQueue(inner, makeQueue(queueConfig({})));
  assert.notEqual(h, inner, "default config wraps the handler");
  const send = (name, args) => h(fakeReq(JSON.stringify(call(name, args))), fakeRes());
  await Promise.all([1, 2, 3].map(() => send("commit_files", { owner: "o", repo: "r", branch: "main" })));
  assert.equal(max, 1);
  max = 0;
  await Promise.all([1, 2, 3].map((i) => send("upload_chunk", { seq: i, data_base64: "AA==" })));
  assert.equal(max, 3);
  assert.equal(withQueue(inner, makeQueue(queueConfig({ BRANCH_LOCK: "off" }))), inner, "BRANCH_LOCK=off: untouched");
});

test("off: run() calls straight through, no limits", async () => {
  const q = makeQueue({ enabled: false, concurrency: 1, maxPending: 0, maxWaitMs: 100 });
  const t = tracker();
  await Promise.all([1, 2, 3].map((i) => q.run("o/r#main", t.task(i))));
  assert.equal(t.max, 3);
});

test("concurrency limit is never exceeded, even when many slots free up at once", async () => {
  const q = makeQueue({ enabled: true, concurrency: 2, maxPending: 100, maxWaitMs: 5000 });
  const t = tracker();
  const r = await Promise.all(Array.from({ length: 10 }, (_, i) => q.run(null, t.task(i, 5 + (i % 3)))));
  assert.equal(t.max, 2);
  assert.equal(r.length, 10);
  assert.equal(q.stats().running, 0);
  assert.equal(q.stats().finished, 10);
});

test("same branch writes run one at a time in arrival order; other branches and reads overlap", async () => {
  const q = makeQueue({ enabled: true, concurrency: 8, maxPending: 100, maxWaitMs: 5000 });
  const t = tracker();
  await Promise.all([
    q.run("o/r#main", t.task("m1")), q.run("o/r#main", t.task("m2")), q.run("o/r#main", t.task("m3")),
    q.run("o/r#dev", t.task("d1")), q.run(null, t.task("read")),
  ]);
  const idx = (s) => t.order.indexOf(s);
  assert.ok(idx("end:m1") < idx("start:m2") && idx("end:m2") < idx("start:m3"), "main writes serialised in order");
  assert.ok(idx("start:d1") < idx("end:m1") && idx("start:read") < idx("end:m1"), "dev write and read overlap main");
});

test("a waiting write does not block calls behind it that need other keys", async () => {
  const q = makeQueue({ enabled: true, concurrency: 3, maxPending: 100, maxWaitMs: 5000 });
  // Hold a explicitly: a slow scheduler must not let a 40 ms timer win.
  const order=[];
  let release, started;
  const held=new Promise(resolve=>{release=resolve;});
  const ready=new Promise(resolve=>{started=resolve;});
  const a=q.run('k',async()=>{order.push('start:a'); started(); await held; order.push('end:a');});
  await ready;
  const b=q.run('k',async()=>{order.push('start:b');});
  try {
    await q.run('other',async()=>{order.push('end:c');});
    assert.deepEqual(order,['start:a','end:c'],'c finished while a held k and b was waiting');
  } finally { release(); await Promise.all([a,b]); }
  assert.deepEqual(order,['start:a','end:c','end:a','start:b']);
});

test("QUEUE_FULL when too many are waiting; QUEUE_TIMEOUT after the max wait; slots freed after errors", async () => {
  const q = makeQueue({ enabled: true, concurrency: 1, maxPending: 1, maxWaitMs: 30 });
  const slow = q.run(null, () => sleep(80));
  const waiter = q.run(null, async () => "never").catch((e) => e.code);
  await assert.rejects(q.run(null, async () => 1), (e) => e.code === "QUEUE_FULL");
  assert.equal(await waiter, "QUEUE_TIMEOUT");
  await slow;
  await assert.rejects(q.run(null, async () => { throw new Error("tool broke"); }), /tool broke/);
  assert.equal(await q.run("k", async () => "ok"), "ok", "slot and lock released after an error");
  const s = q.stats();
  assert.equal(s.refused_full, 1);
  assert.equal(s.timed_out, 1);
  assert.equal(s.failed, 1);
  assert.equal(s.running, 0);
  assert.equal(s.locked, 0);
});

function fakeReq(body, url = "/mcp") {
  const buf = Buffer.from(body);
  return { url, method: "POST", headers: {}, async *[Symbol.asyncIterator]() { yield buf; } };
}
function fakeRes() {
  const res = { status: 0, body: "", writeHead(s) { res.status = s; }, end(c) { if (c) res.body += c; } };
  return res;
}

test("withQueue: off returns the same handler; on replays the body and answers refusals as retryable tool errors", async () => {
  const inner = async (req, res) => { const parts = []; for await (const c of req) parts.push(c); res.writeHead(200); res.end(Buffer.concat(parts).toString()); };
  assert.equal(withQueue(inner, makeQueue({ enabled: false, concurrency: 1, maxPending: 0, maxWaitMs: 100 })), inner);
  const q = makeQueue({ enabled: true, concurrency: 1, maxPending: 0, maxWaitMs: 100 });
  const h = withQueue(inner, q);
  const body = JSON.stringify(call("commit_files", { owner: "o", repo: "r", branch: "main" }));
  const r1 = fakeRes();
  await h(fakeReq(body), r1);
  assert.equal(r1.body, body, "tool handler got the exact body");
  // occupy the only slot, then a second call is refused at once (maxPending 0)
  let release;
  const busy = q.run(null, () => new Promise((r) => { release = r; }));
  const r2 = fakeRes();
  await h(fakeReq(body), r2);
  const out = JSON.parse(r2.body);
  assert.equal(out.id, 1);
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text, /^QUEUE_FULL \(retryable\).*Nothing was read or changed/);
  assert.equal(r2.status,200);
  release(); await busy;
  const r3 = fakeRes();
  await h(fakeReq(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })), r3);
  assert.match(r3.body, /tools\/list/, "non-call methods pass through");
});

test('same key writes in arrival order across agents',async()=>{
  const q=makeQueue(queueConfig({QUEUE:'on',QUEUE_CONCURRENCY:'1'}));
  const order=[];
  await Promise.all(['A','A','A','B','C'].map((id,i)=>q.run([2,3].includes(i)?'branch':null,()=>order.push(i),undefined,id)));
  assert.deepEqual(order,[0,1,4,2,3]);
});

test('S5b-03: declared and streamed bodies stop at the runner byte limit',async()=>{
  const old=process.env.RUNNER_MCP_MAX_BYTES;
  const body=JSON.stringify(call('get_me',{text:'界'})), size=Buffer.byteLength(body);
  let handler,ran=0;
  try {
    process.env.RUNNER_MCP_MAX_BYTES=String(size);
    handler=withQueue(async()=>{ran++;},makeQueue(queueConfig({})));
  } finally {
    if(old===undefined)delete process.env.RUNNER_MCP_MAX_BYTES;
    else process.env.RUNNER_MCP_MAX_BYTES=old;
  }
  await handler(fakeReq(body),fakeRes());
  assert.equal(ran,1);
  for(const length of [size+1,1,undefined]){
    let reads=0;
    const req={...fakeReq(body),headers:{'content-length':length},async *[Symbol.asyncIterator](){
      reads++;yield body;reads++;yield ' ';assert.fail('read past overflow');
    }};
    const res=fakeRes();
    await handler(req,res);
    assert.equal(res.status,413);
    assert.match(JSON.parse(res.body).error,/MCP request too large/);
    assert.equal(reads,length===size+1?0:2);
  }
  assert.equal(ran,1);
});

test('S5b-03: queue preserves 4 MiB inline files and 100 MiB staged writes',async()=>{
  const piece=Buffer.alloc(4*1048576,7).toString('base64');
  let staged=0, written=0;
  const handler=withQueue(async req=>{
    let text='';
    for await(const chunk of req)text+=chunk;
    const {name,arguments:a}=JSON.parse(text).params;
    if(name==='upload_chunk')staged+=Buffer.from(a.data_base64,'base64').length;
    else written=a.upload_id ? staged : Buffer.from(a.content_base64,'base64').length;
  },makeQueue(queueConfig({QUEUE:'on'})));
  const send=(name,args)=>handler(fakeReq(JSON.stringify(call(name,args))),fakeRes());
  await send('write_binary',{content_base64:piece});
  assert.equal(written,4*1048576);
  for(let seq=0;seq<25;seq++)await send('upload_chunk',{seq,data_base64:piece,upload_id:seq?'fixture':undefined});
  await send('write_binary',{upload_id:'fixture'});
  assert.equal(written,100*1048576);
});

test('S5b-04/05: missing connection IDs use stable distinct principals and private refusals',async()=>{
  const q=makeQueue(queueConfig({QUEUE:'on',QUEUE_CONCURRENCY:'1',QUEUE_MAX_PENDING:'2'}));
  let release;
  const busy=q.run(null,()=>new Promise(r=>{release=r;}));
  const served=[];
  const handler=withQueue(async(req,res)=>{served.push(req.headers.authorization);res.writeHead(200);res.end();},q);
  const send=async auth=>{
    const req=fakeReq(JSON.stringify(call('get_me'))),res=fakeRes();
    req.headers.authorization=auth;
    res.writeHead=(status,headers)=>Object.assign(res,{status,headers});
    await handler(req,res);
    return res;
  };
  const a=send('Bearer fixture-a');
  await sleep(0);
  try {
    const refused=await send('Bearer fixture-a');
    assert.equal(refused.status,200);
    const seconds=Number(refused.headers['retry-after']);
    assert.ok(seconds>=1 && seconds<=120);
    assert.equal(JSON.parse(refused.body).result.content[0].text,`QUEUE_FULL (retryable): queue full. Nothing was read or changed. Wait a few seconds and repeat the same call.\n{"retry_after_s":${seconds}}`);
    const b=send('Bearer fixture-b');
    await sleep(0);
    assert.equal(q.stats().waiting,2);
    assert.equal(q.stats().refused_full,1);
    release();await Promise.all([busy,a,b]);
    assert.deepEqual(served,['Bearer fixture-a','Bearer fixture-b']);
  } finally {release();}
});

test('share reduction never evicts existing waiters, abort releases share',async()=>{
  const q=makeQueue(queueConfig({QUEUE:'on',QUEUE_CONCURRENCY:'1',QUEUE_MAX_PENDING:'4'}));
  let done; const gate=new Promise(r=>done=r);
  const holder=q.run(null,()=>gate);
  const c=new AbortController();
  const queued=q.run(null,()=>1,c.signal,'A');
  const other=q.run(null,()=>2,undefined,'A');
  await assert.rejects(q.run(null,()=>3,undefined,'A',25),{code:'QUEUE_FULL'});
  c.abort();await assert.rejects(queued,{code:'CLIENT_GONE'});
  const last=q.run(null,()=>4,undefined,'A');
  done(); await holder;
  assert.deepEqual(await Promise.all([other,last]),[2,4]);
});
