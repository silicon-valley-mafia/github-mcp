// Timed access step 3b-1 (+ fix after gaOA01's review of bb10c976): the TimedShadow SQLite Durable Object (not bound).
// Runs against an in-memory SQL shim that accepts ONLY the statements the object declares (anything else throws), and,
// when this Node has node:sqlite, the same scenarios against a real SQLite database.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TimedShadowCore as TimedShadow, TABLES, SQL, ALL_STATEMENTS, COMPACT_BATCH, parseGrantId, SEED_TABLES, SEED_KV, DEFAULT_MARK } from "../src/timed-shadow-do.js";
import { emptyState, rowFrom, applyTimed, fingerprint } from "../src/timed-access.js";
import { normalizeProfile } from "../src/profiles.js";

const ID = "aaaaaaaaaaaaaaaa", ID2 = "bbbbbbbbbbbbbbbb";
const T0 = Date.parse("2026-12-16T09:00:00.000Z"), MIN = 60000, DAY = 86400000;
const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const HOUR = () => 60 * MIN;

// ---------- in-memory shim of ctx.storage (sql.exec + transactionSync); one handler per declared statement ----------
function shimStorage() {
  let tables = new Map();
  const tbl = (t) => { if (!tables.has(t)) throw new Error("no such table: " + t); return tables.get(t); };
  const out = (rows) => rows.map((r) => ({ ...r }));
  const H = new Map();
  H.set(SQL.createSpent,()=>{if(!tables.has("spent"))tables.set("spent",new Map());return []});
  H.set(SQL.anyRow("spent"),()=>[...tbl("spent").values()].slice(0,1));
  H.set(SQL.isSpent,id=>tbl("spent").has(id)?[{id}]:[]);
  H.set(SQL.markSpent,id=>{tbl("spent").set(id,{id});return []});
  H.set(SQL.quarantineReceipt,id=>{tbl("receipts").get(id).protected=2;return [];});
  H.set(SQL.oldTombstones,(cutoff,n)=>[...tbl("receipts").values()]
    .filter(r=>r.protected===0 && r.tombstone===1 && r.at_ms<cutoff)
    .sort((a,b)=>a.at_ms-b.at_ms).slice(0,n));
  H.set(SQL.dropReceipt,id=>{
    const row=tbl("receipts").get(id);
    if(row?.tombstone===1 && !row.protected)tbl("receipts").delete(id);
    return [];
  });
  H.set(SQL.createSeeds, () => { if (!tables.has("seeds")) tables.set("seeds", new Map()); return []; });
  H.set(SQL.indexSeeds, () => []);
  H.set(SQL.oldSeedTombstones, (h, lim) => [...tbl("seeds").values()].filter((r) => r.tombstone === 1 && r.at_ms < h).sort((a, b) => a.at_ms - b.at_ms).slice(0, lim).map((r) => ({ id: r.id, at_ms: r.at_ms, body: r.body })));
  H.set(SQL.deleteSeed, (id) => { tbl("seeds").delete(id); return []; });
  H.set(SQL.countRows, () => [{ n: tbl("rows").size }]);
  H.set(SQL.upsertSeed, (id, at_ms, tombstone, body) => { if (typeof body !== "string" || !Number.isFinite(at_ms) || !Number.isInteger(tombstone)) throw new Error("NOT NULL"); tbl("seeds").set(id, { id, at_ms, tombstone, body }); return []; });
  H.set(SQL.byId("seeds"), (id) => (tbl("seeds").has(id) ? [{ id, body: tbl("seeds").get(id).body }] : []));
  H.set(SQL.anyRow("seeds"), () => [...tbl("seeds").keys()].slice(0, 1).map((id) => ({ id })));
  H.set(SQL.expiredSeeds, (h, lim) => [...tbl("seeds").values()].filter((r) => r.tombstone === 0 && r.at_ms < h).sort((a, b) => a.at_ms - b.at_ms).slice(0, lim).map((r) => ({ id: r.id, at_ms: r.at_ms, body: r.body })));
  for (const t of ["rows", "epochs", "events", ...SEED_KV, "observe"]) { // 3f-1: + the observation counters table
    H.set(SQL.createKV(t), () => { if (!tables.has(t)) tables.set(t, new Map()); return []; });
    H.set(SQL.upsertKV(t), (id, body) => { if (typeof body !== "string") throw new Error("NOT NULL"); tbl(t).set(id, { id, body }); return []; });
    H.set(SQL.byId(t), (id) => out(tbl(t).has(id) ? [tbl(t).get(id)] : []).map(({ id: i, body }) => ({ id: i, body })));
    H.set(SQL.anyRow(t), () => [...tbl(t).keys()].slice(0, 1).map((id) => ({ id })));
  }
  H.set(SQL.createGrants, () => { if (!tables.has("grants")) tables.set("grants", new Map()); return []; });
  H.set(SQL.createReceipts, () => { if (!tables.has("receipts")) tables.set("receipts", new Map()); return []; });
  H.set(SQL.indexActive, () => []); H.set(SQL.indexConn, () => []); H.set(SQL.indexReceipts, () => []); H.set(SQL.indexReceiptGrant, () => []);
  H.set(SQL.byId("receipts"), (id) => (tbl("receipts").has(id) ? [{ id, body: tbl("receipts").get(id).body }] : []));
  H.set(SQL.anyRow("receipts"), () => [...tbl("receipts").keys()].slice(0, 1).map((id) => ({ id })));
  H.set(SQL.upsertReceipt, (id, at_ms, tombstone, prot, grant_id, body) => { if (typeof body !== "string" || !Number.isFinite(at_ms) || !Number.isInteger(prot)) throw new Error("NOT NULL"); tbl("receipts").set(id, { id, at_ms, tombstone, protected: prot, grant_id, body }); return []; });
  H.set(SQL.expiredReceipts, (h, lim) => [...tbl("receipts").values()].filter((r) => r.protected === 0 && r.tombstone === 0 && r.at_ms < h)
    .sort((a, b) => a.at_ms - b.at_ms).slice(0, lim).map((r) => ({ id: r.id, at_ms: r.at_ms, protected: r.protected, grant_id: r.grant_id ?? null, body: r.body })));
  H.set(SQL.createReleases, () => { if (!tables.has("releases")) tables.set("releases", new Map()); return []; });
  H.set(SQL.anyRow("releases"), () => [...tbl("releases").keys()].slice(0, 1).map((id) => ({ id })));
  H.set(SQL.nextRelease, () => [...tbl("releases").keys()].sort().slice(0, 1).map((id) => ({ id })));
  H.set(SQL.enqueueRelease, (gid) => { if (!tbl("releases").has(gid)) tbl("releases").set(gid, { id: gid }); return []; });
  H.set(SQL.deleteRelease, (gid) => { tbl("releases").delete(gid); return []; });
  H.set(SQL.protectedOf, (gid, lim) => [...tbl("receipts").values()].filter((r) => r.grant_id === gid && r.protected === 1).slice(0, lim)
    .map((r) => ({ id: r.id, at_ms: r.at_ms, grant_id: r.grant_id, body: r.body })));
  H.set(SQL.anyRow("grants"), () => [...tbl("grants").keys()].slice(0, 1).map((id) => ({ id })));
  H.set(SQL.gate, () => out([...tbl("epochs").values()]));
  const g4 = (r) => ({ id: r.id, connection_id: r.connection_id, state: r.state, body: r.body });
  H.set(SQL.grantById, (id) => (tbl("grants").has(id) ? [g4(tbl("grants").get(id))] : []));
  H.set(SQL.grantsActive, (st) => [...tbl("grants").values()].filter((r) => r.state === st).sort((a, b) => (a.due_ms ?? -1) - (b.due_ms ?? -1)).map(g4));
  H.set(SQL.grantsActiveFor, (c, st) => [...tbl("grants").values()].filter((r) => r.connection_id === c && r.state === st).map(g4));
  H.set(SQL.upsertGrant, (id, connection_id, state, due_ms, body) => { tbl("grants").set(id, { id, connection_id, state, due_ms, body }); return []; });
  H.set(SQL.insertEvent, (id, body) => { const t = tbl("events"); if (t.has(id)) throw new Error("UNIQUE constraint failed: events.id"); t.set(id, { id, body }); return []; });
  H.set(SQL.trimEvents, (limit,keep) => {
    const events=tbl("events");
    for (const id of [...events.keys()].slice(0,Math.max(0,Math.min(limit,events.size-keep)))) events.delete(id);
    return [];
  });
  const ended=()=>[...tbl("grants").values()].filter(g=>g.state==="ended");
  H.set(SQL.legacyEnded, limit=>ended().filter(g=>g.due_ms===null).slice(0,limit));
  H.set(SQL.oldEnded, (cutoff,limit)=>ended().filter(g=>g.due_ms!==null && g.due_ms<cutoff)
    .sort((a,b)=>a.due_ms-b.due_ms).slice(0,limit));
  H.set(SQL.dateEnded, (at,id)=>{const g=tbl("grants").get(id);if(g?.state==="ended")g.due_ms=at;return [];});
  H.set(SQL.dropEnded, id=>{if(tbl("grants").get(id)?.state==="ended")tbl("grants").delete(id);return [];});
  const sql = {
    exec(q, ...args) {
      const h = H.get(q);
      if (!h) throw new Error("shim: unsupported SQL: " + q);
      const rows = h(...args);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  return {
    sql,
    transactionSync(fn) {
      const snap = new Map([...tables].map(([k, v]) => [k, new Map([...v].map(([i, r]) => [i, { ...r }]))]));
      try { return fn(); } catch (e) { tables = snap; throw e; }
    },
    _tables: () => new Map([...tables].map(([t, m]) => [t, new Map([...m].map(([i, r]) => [i, r.body]))])),
    _drop: (t, id) => tables.get(t).delete(id),
    _raw: () => new Map([...tables].flatMap(([t, m]) => [...m].map(([i, r]) => [t + "/" + i, JSON.stringify(r)]))),
  };
}
// fix 5: rows CHANGED between two raw snapshots (every column, every table incl. the release queue)
const changed = (a, b) => { let n = 0; for (const k of new Set([...a.keys(), ...b.keys()])) if (a.get(k) !== b.get(k)) n += 1; return n; };

// ---------- real SQLite (node:sqlite), same API surface ----------
let DatabaseSync = null;
try { ({ DatabaseSync } = await import("node:sqlite")); } catch { DatabaseSync = null; }
function realStorage() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(q, ...args) {
      const st = db.prepare(q);
      if (/^SELECT/.test(q)) { const rows = st.all(...args).map((r) => ({ ...r })); return { toArray: () => rows, one: () => rows[0] }; }
      st.run(...args); return { toArray: () => [], one: () => undefined };
    },
  };
  return {
    sql, db,
    transactionSync(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
    _tables: () => new Map([...TABLES, ...SEED_TABLES].map((t) => [t, new Map(db.prepare(`SELECT id, body FROM ${t}`).all().map((r) => [r.id, r.body]))])),
    _drop: (t, id) => db.prepare(`DELETE FROM ${t} WHERE id = ?`).run(id),
    _raw: () => new Map([...TABLES, "releases"].flatMap((t) => db.prepare(`SELECT * FROM ${t}`).all().map((r) => [t + "/" + r.id, JSON.stringify({ ...r })]))),
  };
}

// PolicyBook uses the same real SQLite transaction harness, with the DO
// ArrayBuffer binding converted to node:sqlite's binary parameter type.
import { PolicyBookCore, PART_BYTES } from '../src/policy-book.js';
import { createHash as bookHash } from 'node:crypto';
function bookTest(name, run) {
  test('4.2 SQLite: ' + name, {skip: !DatabaseSync && 'requires node:sqlite'}, async t => {
    const storage = realStorage();
    t.after(() => storage.db.close());
    const exec = storage.sql.exec;
    storage.sql.exec = (q,...args) => exec(q,...args.map(x => x instanceof ArrayBuffer ? new Uint8Array(x) : x));
    const reopen = () => new PolicyBookCore({storage});
    await run(reopen(), reopen, storage.db);
  });
}
bookTest('S5d-03 policy text caps UTF-8 bytes before hashing',async book=>{
  const max=25*1024*1024;
  const text='x'.repeat(max-2)+'é';
  assert.ok((await book.commit(null,text)).committed);
  const hash=crypto.subtle.digest;
  let calls=0;
  try {
    crypto.subtle.digest=(...args)=>{calls++;return hash.apply(crypto.subtle,args);};
    await assert.rejects(book.commit(null,text+'a'),/25 MiB/);
    assert.equal(calls,0);
  } finally { crypto.subtle.digest=hash; }
});

test('S5d-04 invalid connection IDs do not reach storage',()=>{
  const storage=shimStorage(), core=new TimedShadow({storage},{},{now:()=>T0});
  let calls=0;
  storage.sql.exec=()=>{calls++;throw Error('unexpected lookup');};
  for(const id of [null,'bad',ID+'0',[ID]])assert.equal(core.read(id).detail,'no_identity');
  assert.equal(calls,0);
});

bookTest('unseeded version 0, verbatim document, stale refusal and monotone version', async (book,reopen) => {
  assert.deepEqual(await book.read(), {text:null,digest:null,version:0});
  const text = '\ufeff { "connections": { "abcdef0123456789": {"z":1.0, "old":"\\u0041"} } }\r\n';
  const digest = bookHash('sha256').update(text).digest('hex');
  assert.deepEqual(await book.commit(null,text), {committed:true,digest,version:1});
  assert.deepEqual(await reopen().read(), {text,digest,version:1});
  assert.deepEqual(await book.commit(null,'{}'), {committed:false,digest,version:1});
  assert.deepEqual(await book.read(), {text,digest,version:1});
  const next = await book.commit(digest,'{}');
  assert.equal(next.version,2); assert.equal(next.committed,true);
  assert.equal((await reopen().commit(next.digest,'{}')).version,3);
  assert.equal((await book.read()).version,3);
});
bookTest('two competing commits on one base have exactly one winner', async (book,reopen) => {
  const base = await book.commit(null,'{}');
  const texts = ['{"a":1}','{"a":2}'];
  const results = await Promise.all(texts.map(s => book.commit(base.digest,s)));
  assert.equal(results.filter(r => r.committed).length,1);
  const winner = results.findIndex(r => r.committed);
  assert.deepEqual(results[1-winner], {...results[winner], committed:false});
  assert.deepEqual(await reopen().read(), {text:texts[winner],version:2,digest:results[winner].digest});
});
bookTest('2 MiB split UTF-8 scalar, restart, smaller replacement removes trailing chunks', async (book,reopen,db) => {
  const text = '"' + 'x'.repeat(PART_BYTES-2) + '🌍' + 'y'.repeat(2*1024*1024-PART_BYTES-4) + '"';
  assert.equal(Buffer.byteLength(text),2097152);
  const {digest} = await book.commit(null,text);
  assert.equal(db.prepare('SELECT count(*) n FROM book_parts').get().n,8);
  assert.equal((await reopen().read()).text,text);
  await book.commit(digest,'{}');
  assert.equal(db.prepare('SELECT count(*) n FROM book_parts').get().n,1);
  assert.equal((await reopen().read()).text,'{}');
});
bookTest('failed chunk insert rolls back bytes and version; retry succeeds', async (book,reopen,db) => {
  const base = await book.commit(null,'{}');
  db.exec("CREATE TRIGGER fail_part BEFORE INSERT ON book_parts WHEN NEW.seq=1 BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  const text = 'x'.repeat(PART_BYTES+1);
  await assert.rejects(book.commit(base.digest,text), /fixture failure/);
  assert.deepEqual(await reopen().read(), {text:'{}',version:1,digest:base.digest});
  db.exec('DROP TRIGGER fail_part');
  assert.equal((await book.commit(base.digest,text)).version,2);
  assert.equal((await reopen().read()).text,text);
});
bookTest('invalid scalar rejected before write and corrupt stored bytes never returned', async (book,reopen,db) => {
  await assert.rejects(book.commit(null,'\ud800'),TypeError);
  assert.equal((await book.read()).version,0);
  await book.commit(null,'{}');
  db.exec("UPDATE book_parts SET body=x'5b5d'");
  await assert.rejects(reopen().read(), /Invalid policy snapshot/);
});
const BACKENDS = [["shim", shimStorage], ...(DatabaseSync ? [["node:sqlite", realStorage]] : [])];
// 3e-3 guard: in CI the node:sqlite backend MUST run (every "[node:sqlite]" test of this file); a run without it fails
// 3e-5: where node:sqlite is expected. Node 20 has no node:sqlite (its CI rows run the shim tests only), so the guard
// applies in CI on Node >= 22.5, or anywhere when REQUIRE_NODE_SQLITE=1 is set.
const [NODE_MAJOR, NODE_MINOR] = process.versions.node.split(".").map(Number);
const SQLITE_EXPECTED = NODE_MAJOR > 22 || (NODE_MAJOR === 22 && NODE_MINOR >= 5);
const SQLITE_REQUIRED = process.env.REQUIRE_NODE_SQLITE === "1" || ((process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true") && SQLITE_EXPECTED);
test("3e-3 guard: the node:sqlite backend runs in CI (not skipped)", () => {
  if (SQLITE_REQUIRED) assert.deepEqual(BACKENDS.map(([n]) => n), ["shim", "node:sqlite"], "node:sqlite is missing in CI (Node " + process.version + ")");
});

// count rows returned by SELECTs and every write statement (both backends): the Free plan meters rows read/written
function meter(storage) {
  const exec = storage.sql.exec.bind(storage.sql);
  const m = { rowsRead: 0, writes: [], failWrites: false };
  storage.sql.exec = (q, ...a) => {
    if (!/^(SELECT|CREATE)/.test(q)) { m.writes.push(q); if (m.failWrites) throw new Error("injected write failure"); }
    const c = exec(q, ...a);
    if (/^SELECT/.test(q)) { const rows = c.toArray(); m.rowsRead += rows.length; return { toArray: () => rows, one: () => rows[0] }; }
    return c;
  };
  m.reset = () => { m.rowsRead = 0; m.writes = []; };
  m.off = () => { storage.sql.exec = exec; };
  return m;
}

// write a whole model state into the tables (the layout the object uses) - stands in for 3c's seeding
function writeState(storage, state) {
  new TimedShadow({ storage }, {}, { now: () => T0 }); // creates the schema
  const { rows, grants, receipts, ...gate } = state;
  for (const [id, r] of Object.entries(rows)) storage.sql.exec(SQL.upsertKV("rows"), id, JSON.stringify(r));
  // fix 2: a live row needs sync evidence (as if seeded at T0) to be compared
  for (const [id, r] of Object.entries(rows)) storage.sql.exec(SQL.upsertKV("sync"), id, JSON.stringify({ snapshot_at: new Date(T0).toISOString(), digest: "0123456789abcdef0123456789abcdef", state: "synced", generation: r.generation, at: new Date(T0).toISOString() }));
  for (const [id, g] of Object.entries(grants)) storage.sql.exec(SQL.upsertGrant, id, g.connection_id, g.state, null, JSON.stringify(g));
  for (const [id, r] of Object.entries(receipts)) {
    const gid = r.receipt && r.receipt.grant_id ? r.receipt.grant_id : null;
    storage.sql.exec(SQL.upsertReceipt, id, Date.parse(r.at), r.tombstone ? 1 : 0, gid && grants[gid] && grants[gid].state === "active" ? 1 : 0, gid, JSON.stringify(r));
  }
  storage.sql.exec(SQL.upsertKV("epochs"), "gate", JSON.stringify(gate));
}
const world = () => {
  const s = emptyState({ feature_enabled: true });
  s.rows[ID] = rowFrom(normalizeProfile({ tier: "read-only", repos: ["team/docs"] }));
  s.rows[ID2] = rowFrom(normalizeProfile({ tier: "read-only" }));
  return s;
};
const start = (extra = {}) => ({ type: "start", request_id: "r-start", id: ID, generation: 1, base_rev: 1, stop_epoch: 0, duration_minutes: 60, patch: { tier: "read-write" }, ...extra });
const label = (i, id = ID) => ({ type: "permanent_edit", request_id: "lbl-" + id.slice(0, 2) + "-" + i, id, generation: 1, base_rev:1, edit: { kind: "owned", fields: { label: "name " + i } } });
const dump = (storage) => JSON.stringify([...storage._tables()].map(([t, m]) => [t, [...m].sort()]).sort());
const dumpState = (storage) => JSON.stringify([...storage._tables()].filter(([t]) => t !== "seeds").map(([t, m]) => [t, [...m].sort()]).sort()); // all but the id-binding receipts
const mk = (storage, clock) => new TimedShadow({ storage }, {}, { now: () => clock.t });
const UNAVAILABLE_KEYS = ["available", "detail", "ok", "reason", "shadow_only"];

for (const [name, make] of BACKENDS) {
  test(`[${name}] S6d history retention: prune bodies in batches, never replay a spent id`,()=>{
    const storage=make(),clock={t:T0};
    writeState(storage,world());
    const open=()=>new TimedShadow({storage},{TIMED_HISTORY_DAYS:"10"},{now:()=>clock.t});
    const d=open(),live=d.command(start({duration_minutes:null})).receipt.grant_id;
    const old=d.command(start({id:ID2,request_id:"old"})).receipt.grant_id;
    assert.ok(d.command({type:"end",id:ID2,generation:1,grant_id:old,grant_rev:1,request_id:"end-old"}).ok);
    for(let i=0;i<25;i++)assert.ok(d.command(label(i)).ok);
    const tick=()=>d.command({type:"reconcile"});
    clock.t+=10*DAY;tick();tick();
    assert.ok(storage._tables().get("grants").has(old));
    clock.t+=7*DAY;tick();
    assert.ok(!storage._tables().get("grants").has(old));
    assert.equal(storage._tables().get("receipts").size,28);
    clock.t++;tick();
    assert.equal(storage._tables().get("receipts").size,8);
    tick();
    assert.deepEqual([...storage._tables().get("receipts").keys()],["r-start"]);
    assert.equal(open().command(label(0)).receipt.code,"request_expired");
    assert.equal(open().read(ID).grant.grant_id,live);
    storage.db?.close();
  });
  test(`[${name}] S6d keyed shadow: authenticates terms and receipts, rejects rotation and downgrade`,()=>{
    const storage=make();
    writeState(storage,world());
    const open=key=>new TimedShadow({storage},key?{TIMED_FINGERPRINT_KEY:key}:{},{now:()=>T0});
    const key="synthetic-timed-secret-for-tests-only",d=open(key);
    const issued=d.command(start()),id=issued.receipt.grant_id;
    assert.equal(issued.ok,true);
    assert.equal(open(key).read(ID).decision.elevated,true);
    assert.deepEqual(open(key).command(start()).receipt,issued.receipt);
    assert.equal(d.command(start({duration_minutes:61})).receipt.code,"request_id_reused");
    const tables=storage._tables(),g=JSON.parse(tables.get("grants").get(id));
    assert.match(g.terms_hash,/^h1:[0-9a-f]{64}$/);
    assert.match(JSON.parse(tables.get("receipts").get("r-start")).fp,/^h1:[0-9a-f]{64}$/);
    assert.ok(!dump(storage).includes(key));
    for(const other of ["different-synthetic-key-of-at-least-32-characters","short",null]){
      assert.equal(open(other).read(ID).available,false);
      assert.equal(open(other).command(start()).receipt.code,"request_id_reused");
    }
    g.patch.tier="full";
    storage.sql.exec(SQL.upsertGrant,id,ID,"active",null,JSON.stringify(g));
    assert.equal(d.read(ID).detail,"terms_mismatch");
    storage.db?.close();
  });
  test(`[${name}] blank and short fingerprint keys use the absent-key shadow checksum`,()=>{
    const storage=make();writeState(storage,world());
    const open=secret=>new TimedShadow({storage},{TIMED_FINGERPRINT_KEY:secret},{now:()=>T0});
    const first=open(undefined).command(start());
    assert.ok(first.ok);
    for(const value of [""," ".repeat(40),"x".repeat(31),"   short   "]){
      assert.deepEqual(open(value).command(start()).receipt,first.receipt);
      assert.equal(open(value).read(ID).decision.elevated,true);
    }
    assert.equal(open("x".repeat(32)).read(ID).available,false);
    storage.db?.close();
  });
  test(`[${name}] S5e-02 ended grants age out in batches; active grants and spent IDs survive`,()=>{
    const storage=make(), clock={t:T0};
    writeState(storage,world());
    const d=mk(storage,clock), live=d.command(start({duration_minutes:null})).receipt.grant_id;
    const first=start({id:ID2,request_id:"old0"});
    for(let i=0;i<22;i++){
      const grant=d.command({...first,request_id:"old"+i}).receipt.grant_id;
      assert.ok(d.command({type:"end",id:ID2,generation:1,grant_id:grant,grant_rev:1,request_id:"end"+i}).ok);
    }
    const tables=()=>storage._tables(), grants=()=>tables().get("grants");
    const [id,body]=[...grants()].find(([id])=>id!==live);
    storage.sql.exec(SQL.upsertGrant,id,ID2,"ended",null,body);
    clock.t+=30*DAY;
    d.command({type:"reconcile"});
    assert.equal(grants().size,23);
    clock.t++;
    d.command({type:"reconcile"});
    assert.equal(grants().size,3);
    const next=mk(storage,clock);
    next.command({type:"reconcile"});
    assert.deepEqual([...grants().keys()],[live]);
    assert.equal(next.read(ID).decision.elevated,true);
    assert.equal(JSON.parse(tables().get("receipts").get("old0")).tombstone,true);
    clock.t+=365*DAY;
    assert.equal(next.command(first).receipt.code,"request_expired");
    assert.deepEqual([...grants().keys()],[live]);
    storage.db?.close();
  });

  test(`[${name}] 6f maintenance skips corrupt release and expired receipts without weakening direct reads`,()=>{
    const storage=make(),clock={t:T0};
    writeState(storage,world());
    const d=mk(storage,clock),gid=`tg_${ID}_1_999`;
    assert.ok(d.command(label(0,ID2)).ok);
    storage.sql.exec(SQL.enqueueRelease,"bad-grant-id");
    storage.sql.exec(SQL.enqueueRelease,gid);
    for(let i=0;i<COMPACT_BATCH;i++){
      storage.sql.exec(SQL.upsertReceipt,"release"+i,T0-1,0,1,gid,"{broken");
      storage.sql.exec(SQL.upsertReceipt,"expire"+i,T0-1,0,0,null,i===0?"{broken":"{}");
    }
    clock.t+=9*DAY;
    assert.ok(d.command(label(1,ID2)).ok);
    const expected=2*COMPACT_BATCH+1;
    assert.equal(d.command({type:"status"}).maintenance_skipped,expected);
    const next=mk(storage,clock);
    assert.ok(next.command({type:"reconcile"}).ok);
    assert.equal(next.command({type:"status"}).maintenance_skipped,expected);
    const receipts=storage._tables().get("receipts");
    assert.equal(JSON.parse(receipts.get("lbl-bb-0")).tombstone,true);
    assert.equal(receipts.get("release0"),"{broken");
    const before=dump(storage);
    assert.equal(next.command({...label(2,ID2),request_id:"expire0"}).available,false);
    assert.equal(dump(storage),before);
  });

  test(`[${name}] 6f full windows of damaged history do not starve valid records`,()=>{
    const storage=make(),clock={t:T0+50*DAY};
    writeState(storage,world());
    const d=mk(storage,clock),put=(...args)=>storage.sql.exec(...args);
    for(let i=0;i<COMPACT_BATCH;i++){
      put(SQL.upsertReceipt,"tomb"+i,T0-1,1,0,null,"{}");
      put(SQL.upsertGrant,"legacy"+i,ID,"ended",null,"{");
      put(SQL.upsertGrant,"dated"+i,ID,"ended",T0-1,"{}");
    }
    const id=`tg_${ID}_1_9`,at=new Date(T0).toISOString();
    put(SQL.upsertGrant,id,ID,"ended",T0,JSON.stringify({grant_id:id,state:"ended",ended_at:at,recorded_at:at}));
    put(SQL.upsertReceipt,"good",T0,1,0,null,JSON.stringify({fp:"1".repeat(32),at,tombstone:true}));
    for(let i=0;i<4;i++)assert.ok(d.command({type:"reconcile"}).ok);
    assert.equal(d.command({type:"status"}).maintenance_skipped,3*COMPACT_BATCH);
    const tables=storage._tables();
    assert.ok(!tables.get("grants").has(id));
    assert.ok(!tables.get("receipts").has("good"));
    assert.equal(tables.get("receipts").get("tomb0"),"{}");
    assert.equal(tables.get("grants").get("legacy0"),"{");
    assert.equal(tables.get("grants").get("dated0"),"{}");
  });

  test(`[${name}] S5e-02 trim oldest shadow events only, 20 per pass, never on replay`,()=>{
    const storage=make(),clock={t:T0};
    writeState(storage,world());
    const d=mk(storage,clock);
    const first=d.command(label(1));
    assert.ok(first.ok);
    for(let i=0;i<1044;i++)storage.sql.exec(SQL.insertEvent,"event"+i,"{}");
    const events=()=>storage._tables().get("events");
    assert.deepEqual(d.command(label(1)).receipt,first.receipt);
    assert.equal(events().size,1045);
    d.command({type:"reconcile"});
    assert.equal(events().size,1025);
    d.command({type:"reconcile"});
    assert.equal(events().size,1024);
    assert.ok(!events().has("event19") && events().has("event20") && events().has("event1043"));
    storage.db?.close();
  });

  test(`[${name}] S5e-02 history cleanup failure rolls back the entire command`,()=>{
    const storage=make(), clock={t:T0};
    writeState(storage,world());
    const d=mk(storage,clock), grant=d.command(start()).receipt.grant_id;
    assert.ok(d.command({type:"end",id:ID,generation:1,grant_id:grant,grant_rev:1,request_id:"finish"}).ok);
    for(let i=0;i<1024;i++)storage.sql.exec(SQL.insertEvent,"old"+i,"{}");
    const before=storage._raw(),exec=storage.sql.exec.bind(storage.sql);
    storage.sql.exec=(q,...args)=>{
      if(q===SQL.dropEnded)throw Error("injected prune failure");
      return exec(q,...args);
    };
    clock.t+=31*DAY;
    assert.equal(d.command(label(8)).detail,"storage_error");
    assert.deepEqual(storage._raw(),before);
    storage.db?.close();
  });
}

for (const [name, make] of BACKENDS) {
  test(`[${name}] fresh object: no row -> not available (never a grant); no public fetch surface`, async () => {
    const storage = make(), clock = { t: T0 };
    const d = mk(storage, clock);
    const r = d.read(ID);
    assert.equal(r.available, false); assert.equal(r.shadow_only, true); assert.equal(r.reason, "no_row");
    assert.equal((await d.fetch(new Request("https://x/any"))).status, 404);
    const c = d.command(start());
    assert.equal(c.ok, false); assert.equal(c.shadow_only, true); assert.equal(c.receipt.ok, false);
    assert.equal(storage._tables().get("grants").size, 0);
    assert.equal(d.read(ID).available, false);
  });

  test(`[${name}] one command = one transaction; read returns row/generation + grant/revision + gate/epoch together`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    assert.deepEqual(d.read(ID).decision, { elevated: false, reason: "no_grant" });
    const c = d.command(start());
    assert.equal(c.ok, true, JSON.stringify(c)); assert.equal(c.events, 1);
    clock.t = T0 + MIN;
    const r = d.read(ID);
    assert.deepEqual(Object.keys(r).sort(), ["available", "decision", "gate", "grant", "ok", "row", "shadow_only"]);
    assert.deepEqual(r.row, { connection_id: ID, generation: 1, policy_rev: 1, row_rev: 1, stored: true });
    assert.equal(r.grant.grant_id, c.receipt.grant_id); assert.equal(r.grant.grant_rev, 1); assert.equal(r.grant.generation, 1);
    assert.deepEqual(r.gate, { stop_epoch: 0, stop_active: false, feature_enabled: true });
    assert.deepEqual(r.decision, { elevated: true, reason: "active" });
    assert.equal(JSON.stringify(r).includes("read-write"), false, "no profile to act on is returned");
    assert.ok(storage._tables().get("events").has("grant-started:" + c.receipt.grant_id));
    clock.t = T0 + 60 * MIN;
    assert.deepEqual(d.read(ID).decision, { elevated: false, reason: "ended" }, "at the deadline: verified base");
  });

  test(`[${name}] blocker 1: rows read by a read AND by a command do not grow with history (5 vs 500 edits, ended grants)`, () => {
    const cost = (n) => {
      const storage = make(), clock = { t: T0 };
      const w = world();
      const others = Array.from({ length: Math.min(15, Math.ceil(n / 40)) }, (_, i) => (i + 1).toString(16).padStart(16, "c"));
      for (const o of others) w.rows[o] = rowFrom(normalizeProfile({ tier: "read-only" }));
      writeState(storage, w);
      const d = mk(storage, clock);
      // live grants on OTHER connections: a read of ID must not load them
      for (const o of others) assert.equal(d.command(start({ request_id: "o" + o, id: o })).ok, true);
      for (let i = 0; i < n; i++) assert.equal(d.command(label(i, i % 2 ? ID : ID2)).ok, true);
      for (let i = 0; i < Math.ceil(n / 50); i++) { // ended grants in history
        const s = d.command(start({ request_id: "h" + i, id: ID2 }));
        assert.equal(s.ok, true, JSON.stringify(s));
        assert.equal(d.command({ type: "end", request_id: "he" + i, id: ID2, generation: 1, grant_id: s.receipt.grant_id, grant_rev: 1 }).ok, true);
      }
      d.command(start());
      const m = meter(storage);
      clock.t = T0 + MIN;
      d.read(ID); const read = m.rowsRead; m.reset();
      d.command(start({ request_id: "fresh", id: ID2 })); const cmd = m.rowsRead; m.reset();
      d.command(start({ request_id: "fresh", id: ID2 })); const replay = m.rowsRead;
      m.off();
      return { read, cmd, replay, others: others.length, events: storage._tables().get("events").size };
    };
    const small = cost(5), big = cost(500);
    assert.ok(big.events > 500, "history really grew: " + big.events);
    // a read does not depend on history OR on other connections' grants
    assert.equal(big.read, small.read, JSON.stringify({ small, big }));
    assert.ok(big.read <= 5, JSON.stringify(big)); // gate + row + its active grant + its sync mark + the default mark (3c)
    // a command reads gate + its row + the request's receipt + ALL live grants and their rows (bounded by the hard
    // active ceiling), never history: cost grows only with the live grants, by exactly 2 rows each
    const live = (c) => c.others + 1;
    assert.equal(big.cmd - small.cmd, 2 * (live(big) - live(small)), JSON.stringify({ small, big }));
    assert.equal(big.replay - small.replay, 2 * (live(big) - live(small)));
  });

  test(`[${name}] blocker 2: a replay is READ-ONLY - same receipt, zero writes, even when every write would fail; across restart`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    assert.equal(mk(storage, clock).command(label(0, ID2)).ok, true); // unrelated receipt from day 0
    clock.t = T0 + 6 * DAY;
    const first = mk(storage, clock).command(start());
    assert.equal(first.ok, true, JSON.stringify(first));
    clock.t = T0 + 8 * DAY;
    const before = dump(storage);
    for (const fail of [false, true]) {
      const m = meter(storage); m.failWrites = fail;
      const again = mk(storage, clock).command(start()); // restart each time
      m.off();
      assert.deepEqual(again.receipt, first.receipt, "fail=" + fail);
      assert.equal(again.events, 0); assert.deepEqual(m.writes, [], "no write statement at all");
    }
    assert.equal(dump(storage), before);
    // the rules still hold read-only: another body -> request_id_reused; an expired edit receipt -> request_expired
    const m = meter(storage);
    assert.equal(mk(storage, clock).command(start({ duration_minutes: 30 })).receipt.code, "request_id_reused");
    assert.equal(mk(storage, clock).command(label(0, ID2)).receipt.code, "request_expired");
    m.off();
    assert.deepEqual(m.writes, []);
    assert.equal(dump(storage), before);
    // control: a NEW request still writes (and a failing write is unavailable, nothing committed)
    const m2 = meter(storage); m2.failWrites = true;
    assert.equal(mk(storage, clock).command(label(1, ID2)).detail, "storage_error");
    m2.off();
    assert.equal(dump(storage), before);
  });

  test(`[${name}] rollback: a throw inside the command (duplicate event id) leaves NOTHING of it in storage`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    const g = applyTimed(world(), start(), { now: T0 });
    storage.sql.exec(SQL.insertEvent, g.events[0].event_id, "{}");
    const before = dump(storage);
    const r = d.command(start());
    assert.equal(r.available, false); assert.equal(r.reason, "unavailable"); assert.equal(r.detail, "storage_error");
    assert.equal(dump(storage), before, "rows, grants, gate and receipt all rolled back");
    clock.t = T0 + MIN;
    assert.equal(d.read(ID).decision.elevated, false, "no grant after the failed command");
    const exec = storage.sql.exec.bind(storage.sql);
    let n = 0;
    storage.sql.exec = (q, ...a) => { if (/^INSERT INTO grants/.test(q) && ++n === 1) throw new Error("disk full"); return exec(q, ...a); };
    assert.equal(mk(storage, clock).command(start({ request_id: "r2" })).detail, "storage_error");
    storage.sql.exec = exec;
    assert.equal(dump(storage), before);
  });

  test(`[${name}] corrupt / unknown state -> unavailable for reads AND commands, never a grant, nothing written`, () => {
    const editGrant = (s, gid, f) => { const g = JSON.parse(s._tables().get("grants").get(gid)); f(g); s.sql.exec(SQL.upsertGrant, gid, g.connection_id, g.state, null, JSON.stringify(g)); };
    const editGate = (s, f) => { const g = JSON.parse(s._tables().get("epochs").get("gate")); f(g); s.sql.exec(SQL.upsertKV("epochs"), "gate", JSON.stringify(g)); };
    const cases = [
      ["bad json in a row", (s) => s.sql.exec(SQL.upsertKV("rows"), ID, "{not json")],
      ["row that fails the module's validation", (s) => s.sql.exec(SQL.upsertKV("rows"), ID, JSON.stringify({ generation: 0 }))],
      ["grant with a malformed hash", (s, gid) => editGrant(s, gid, (g) => { g.terms_hash = "forged"; })],
      ["grant patch with expires_at ''", (s, gid) => editGrant(s, gid, (g) => { g.patch.expires_at = ""; })],
      ["index column disagrees with the body", (s, gid) => { const b = s._tables().get("grants").get(gid); s.sql.exec(SQL.upsertGrant, gid, ID2, "active", null, b); }],
      ["active grant missing from the gate's list", (s) => editGate(s, (g) => { g.active_ids = []; })],
      ["gate lists a grant the index does not have", (s, gid) => editGate(s, (g) => { g.active_ids = [gid, `tg_${ID}_1_99`]; })],
      ["an extra gate-like record", (s) => s.sql.exec(SQL.upsertKV("epochs"), "other", "{}")],
      ["gate holding a split map", (s) => editGate(s, (g) => { g.rows = {}; })],
      ["gate stop_epoch not a counter", (s) => editGate(s, (g) => { g.stop_epoch = -1; })],
    ];
    for (const [label_, corrupt] of cases) {
      const storage = make(), clock = { t: T0 };
      writeState(storage, world());
      const d = mk(storage, clock);
      const gid = d.command(start()).receipt.grant_id;
      clock.t = T0 + MIN;
      assert.equal(d.read(ID).decision.elevated, true, label_ + ": control");
      corrupt(storage, gid);
      const before = dump(storage);
      const r = d.read(ID);
      assert.deepEqual(Object.keys(r).sort(), UNAVAILABLE_KEYS, label_ + ": whole envelope " + JSON.stringify(r));
      assert.equal(r.available, false, label_); assert.equal(r.reason, "unavailable", label_);
      const c = d.command({ type: "end", request_id: "r-end", id: ID, generation: 1, grant_id: gid, grant_rev: 1 });
      assert.equal(c.reason, "unavailable", label_);
      assert.equal(dump(storage), before, label_ + ": nothing written");
    }
    // records without a gate (deleted gate) -> unavailable, not a fresh empty state
    const storage = make();
    writeState(storage, world());
    storage._drop("epochs", "gate");
    const before = dump(storage);
    assert.equal(mk(storage, { t: T0 }).read(ID).detail, "no_gate");
    assert.equal(mk(storage, { t: T0 }).command(start()).detail, "no_gate");
    assert.equal(dump(storage), before);
  });

  test(`[${name}] blocker 3: tampered but well-formed terms -> comparison UNAVAILABLE (whole envelope, no grant metadata)`, () => {
    for (const [what, tamper] of [["other hash", (g) => { g.terms_hash = "0".repeat(32); }], ["other patch", (g) => { g.patch = { tier: "full" }; }], ["other end, same cutoff field", (g) => { g.end_at = new Date(T0 + 600 * MIN).toISOString(); delete g.effective_end_at; }]]) {
      const storage = make(), clock = { t: T0 };
      writeState(storage, world());
      const d = mk(storage, clock);
      const gid = d.command(start()).receipt.grant_id;
      const g = JSON.parse(storage._tables().get("grants").get(gid)); tamper(g);
      storage.sql.exec(SQL.upsertGrant, gid, g.connection_id, g.state, null, JSON.stringify(g));
      // fix 2 (item 3): at EVERY instant - before start, during, exactly at the 60-minute deadline, after - and under Stop
      for (const t of [T0 - MIN, T0 + MIN, T0 + 59 * MIN, T0 + 60 * MIN, T0 + 61 * MIN, T0 + 10 * DAY]) {
        clock.t = t;
        const r = d.read(ID);
        assert.deepEqual(Object.keys(r).sort(), UNAVAILABLE_KEYS, `${what} @${(t - T0) / MIN}min ${JSON.stringify(r)}`);
        assert.equal(r.available, false); assert.equal(r.reason, "unavailable");
        assert.equal(r.detail, "terms_mismatch", what);
      }
    }
    // verified baselines stay comparable and distinct
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    assert.deepEqual(d.read(ID).decision, { elevated: false, reason: "no_grant" });
    d.command(start()); d.command({ type: "stop", request_id: "s1" });
    const r = d.read(ID);
    assert.equal(r.available, true); assert.equal(r.grant, null); assert.equal(r.gate.stop_active, true);
  });

  test(`[${name}] fix 2 NEW a: a database with records but no gate is damaged (events-only too) - never re-initialised`, () => {
    for (const [what, fill] of [
      ["events only", (s) => s.sql.exec(SQL.insertEvent, "grant-started:x", "{}")],
      ["rows only", (s) => s.sql.exec(SQL.upsertKV("rows"), ID, JSON.stringify(rowFrom(normalizeProfile({}))))],
      ["receipts only", (s) => s.sql.exec(SQL.upsertReceipt, "r1", T0, 0, 0, null, JSON.stringify({ fp: "0".repeat(32), at: new Date(T0).toISOString(), tombstone: true }))],
      ["release queue only", (s) => s.sql.exec(SQL.enqueueRelease, `tg_${ID}_1_1`)],
    ]) {
      const storage = make(), clock = { t: T0 };
      const d = mk(storage, clock);
      fill(storage);
      const before = dump(storage);
      for (const action of [{ type: "reconcile" }, { type: "enable_feature", request_id: "e1", expected_epoch: 0 }, start()]) {
        const c = d.command(action);
        assert.equal(c.available, false, what + " " + JSON.stringify(c)); assert.equal(c.detail, "no_gate", what);
      }
      assert.equal(d.read(ID).detail, "no_gate", what);
      assert.equal(dump(storage), before, what + ": no gate written");
    }
    // a truly empty database is the fresh empty state (control)
    const storage = make();
    assert.equal(mk(storage, { t: T0 }).command({ type: "enable_feature", request_id: "e1", expected_epoch: 0 }).ok, true);
  });

  test(`[${name}] fix 2 NEW b: the shared active list is validated WHOLE before a read slices it`, () => {
    for (const [what, ids] of [["non-id entry", (g) => [...g, "nonsense"]], ["number", (g) => [...g, 7]], ["duplicate", (g) => [...g, ...g]], ["other connection malformed", (g) => [...g, `tg_${ID2}_x_1`]], ["over the ceiling", (g) => [...g, ...Array.from({ length: 1001 }, (_, i) => `tg_${ID2}_1_${i + 100}`)]]]) {
      const storage = make(), clock = { t: T0 };
      writeState(storage, world());
      const d = mk(storage, clock);
      d.command(start());
      const gate = JSON.parse(storage._tables().get("epochs").get("gate"));
      gate.active_ids = ids(gate.active_ids);
      if (what === "over the ceiling") gate.seq = 5000; // every id well-formed and within seq: only the ceiling is wrong
      storage.sql.exec(SQL.upsertKV("epochs"), "gate", JSON.stringify(gate));
      clock.t = T0 + MIN;
      for (const id of [ID, ID2]) {
        const r = d.read(id);
        assert.deepEqual(Object.keys(r).sort(), UNAVAILABLE_KEYS, what + " " + JSON.stringify(r));
        assert.equal(r.detail, "bad_gate_ids", what);
      }
      assert.equal(d.command({ type: "reconcile" }).detail, "bad_gate_ids", what + ": read and command agree");
    }
  });

  test(`[${name}] fix 2 NEW c: anything that throws during read/validation -> unavailable, never a throw or a decision`, () => {
    for (const [what, body] of [
      ["row profile not normalisable", (r) => { r.raw_base = { tier: "full", repos: { toString: null } }; }],
      ["row profile a string", (r) => { r.profile = "x"; }],
      ["raw_base with a throwing getter shape", (r) => { r.raw_base = { tier: "full", full_app: { max_risk: { valueOf: null } } }; }],
    ]) {
      const storage = make(), clock = { t: T0 };
      writeState(storage, world());
      const d = mk(storage, clock);
      const row = JSON.parse(storage._tables().get("rows").get(ID)); body(row);
      storage.sql.exec(SQL.upsertKV("rows"), ID, JSON.stringify(row));
      let r;
      assert.doesNotThrow(() => { r = d.read(ID); }, what);
      assert.deepEqual(Object.keys(r).sort(), UNAVAILABLE_KEYS, what + " " + JSON.stringify(r));
      assert.equal(r.available, false, what);
    }
    // a storage whose SELECT throws
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    const exec = storage.sql.exec.bind(storage.sql);
    storage.sql.exec = (q, ...a) => { if (/^SELECT/.test(q)) throw new TypeError("boom"); return exec(q, ...a); };
    let r;
    assert.doesNotThrow(() => { r = d.read(ID); });
    assert.deepEqual(Object.keys(r).sort(), UNAVAILABLE_KEYS); assert.equal(r.detail, "read_error");
    storage.sql.exec = exec;
  });

  test(`[${name}] fix 2 NEW d: bounded receipt compaction - at most ${COMPACT_BATCH} oldest expired per command, active-grant receipts kept, never on replay`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    const N = COMPACT_BATCH * 2 + 5;
    for (let i = 0; i < N; i++) { clock.t = T0 + i * 1000; assert.equal(d.command(label(i, ID2)).ok, true); }
    clock.t = T0 + N * 1000;
    const g = d.command(start({ duration_minutes: null })); // until-ended live grant: its receipt must survive
    assert.equal(g.ok, true, JSON.stringify(g));
    const tomb = () => [...storage._tables().get("receipts")].filter(([, b]) => JSON.parse(b).tombstone === true).map(([k]) => k);
    clock.t = T0 + 8 * DAY; // all receipts are past the 7-day window
    const replay = d.command(label(0, ID2));
    assert.equal(replay.receipt.code, "request_expired"); assert.equal(replay.compacted, 0);
    assert.equal(tomb().length, 0, "a replay compacts nothing");
    const m = meter(storage);
    const c1 = d.command(label(1000, ID2));
    m.off();
    assert.equal(c1.compacted, COMPACT_BATCH);
    assert.ok(m.rowsRead <= 3 + 2 + COMPACT_BATCH + 1 + 2, "bounded rows read: " + m.rowsRead);
    const t1 = tomb();
    assert.equal(t1.length, COMPACT_BATCH);
    // oldest first
    assert.deepEqual(t1.sort(), Array.from({ length: COMPACT_BATCH }, (_, i) => "lbl-bb-" + i).sort());
    // tombstone shape: fp + at only; the request id stays refused
    const one = JSON.parse(storage._tables().get("receipts").get("lbl-bb-0"));
    assert.deepEqual(Object.keys(one).sort(), ["at", "fp", "tombstone"]);
    assert.equal(d.command(label(0, ID2)).receipt.code, "request_expired");
    d.command(label(1001, ID2)); d.command(label(1002, ID2));
    const all = tomb();
    assert.equal(all.length, N, "every old edit receipt compacted over a few commands");
    assert.ok(!all.includes("r-start"), "the live grant's receipt is kept");
    assert.equal(d.command(start({ duration_minutes: null })).receipt.grant_id, g.receipt.grant_id, "its replay still answers");
  });

  test(`[${name}] fix 3 item 3: a grant whose epoch differs from the STORED gate epoch -> unavailable in every state (incl. stopped)`, () => {
    // reviewer repro: a mixed snapshot - Stop committed (gate epoch 1, stopped) but the grant record still says epoch 0
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    const gid = d.command(start()).receipt.grant_id;
    const liveBody = storage._tables().get("grants").get(gid);
    clock.t = T0 + MIN;
    assert.equal(d.command({ type: "stop", request_id: "s1" }).ok, true);
    const g0 = JSON.parse(liveBody); // the pre-Stop grant record (epoch 0, active) put back under the epoch-1 gate
    storage.sql.exec(SQL.upsertGrant, gid, g0.connection_id, "active", null, liveBody);
    const gate = JSON.parse(storage._tables().get("epochs").get("gate"));
    gate.active_ids = [gid]; storage.sql.exec(SQL.upsertKV("epochs"), "gate", JSON.stringify(gate));
    for (const [what, fix] of [["stopped", () => {}], ["resumed", () => { const g = JSON.parse(storage._tables().get("epochs").get("gate")); g.stop_active = false; storage.sql.exec(SQL.upsertKV("epochs"), "gate", JSON.stringify(g)); }],
      ["feature off", () => { const g = JSON.parse(storage._tables().get("epochs").get("gate")); g.feature_enabled = false; storage.sql.exec(SQL.upsertKV("epochs"), "gate", JSON.stringify(g)); }]]) {
      fix();
      for (const t of [T0 + 2 * MIN, T0 + 60 * MIN, T0 + 2 * DAY]) {
        clock.t = t;
        const r = d.read(ID);
        assert.deepEqual(Object.keys(r).sort(), UNAVAILABLE_KEYS, `${what} @${(t - T0) / MIN} ${JSON.stringify(r)}`);
        assert.equal(r.detail, "stop_epoch");
      }
    }
    // control: an intact Stop is a verified, comparable "stopped" with no grant
    const s2 = make(); writeState(s2, world());
    const d2 = mk(s2, { t: T0 }); d2.command(start()); d2.command({ type: "stop", request_id: "s1" });
    const ok = d2.read(ID);
    assert.equal(ok.available, true); assert.equal(ok.grant, null); assert.equal(ok.gate.stop_active, true); assert.equal(ok.gate.stop_epoch, 1);
    assert.deepEqual(ok.decision, { elevated: false, reason: "no_grant" }); // Stop ended it: no active grant remains
  });

  test(`[${name}] fix 3 item b: reads use the writer's id grammar (generation >= 1, sequence 1..gate.seq)`, () => {
    for (const bogus of [`tg_${ID2}_0_1`, `tg_${ID2}_1_0`, `tg_${ID2}_1_2`, `tg_${ID2}_1_999999`]) {
      const storage = make(), clock = { t: T0 };
      writeState(storage, world());
      const d = mk(storage, clock);
      d.command(start()); // gate seq 1
      const gate = JSON.parse(storage._tables().get("epochs").get("gate"));
      assert.equal(gate.seq, 1);
      gate.active_ids = [...gate.active_ids, bogus];
      storage.sql.exec(SQL.upsertKV("epochs"), "gate", JSON.stringify(gate));
      for (const id of [ID, ID2]) assert.equal(d.read(id).detail, "bad_gate_ids", bogus + " read " + id);
      assert.equal(d.command({ type: "reconcile" }).detail, "bad_gate_ids", bogus + " command");
    }
  });

  test(`[${name}] fix 3 item d: protected receipts of a live grant never block compaction (reviewer repro: Start + 20 Extends)`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    const g = d.command(start({ duration_minutes: 60 }));
    let rev = 1;
    for (let i = 0; i < 20; i++) {
      clock.t = T0 + (i + 1) * 1000;
      const e = d.command({ type: "extend", request_id: "x" + i, id: ID, generation: 1, grant_id: g.receipt.grant_id, grant_rev: rev, base_rev: 1, stop_epoch: 0, add_minutes: 60 * 24 });
      assert.equal(e.ok, true, JSON.stringify(e)); rev = e.receipt.grant_rev;
    }
    clock.t = T0 + 30000;
    assert.equal(d.command(label(0, ID2)).ok, true); // an ordinary edit receipt right behind the 21 protected ones
    clock.t = T0 + 8 * DAY; // the grant is still live (21 days)
    const c = d.command({ type: "reconcile" });
    assert.equal(c.compacted, 1, JSON.stringify(c));
    assert.equal(JSON.parse(storage._tables().get("receipts").get("lbl-bb-0")).tombstone, true);
    for (const k of ["r-start", ...Array.from({ length: 20 }, (_, i) => "x" + i)]) assert.equal(JSON.parse(storage._tables().get("receipts").get(k)).tombstone, undefined, k + " kept");
  });

  test(`[${name}] fix 3 NEW: a receipt's age comes from its own body; a stale index or a rejected clock never expires a fresh receipt`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    assert.equal(d.command(label(0, ID2)).ok, true);
    const body = storage._tables().get("receipts").get("lbl-bb-0");
    // (1) stale index: the age column claims 30 days old, the body says 1 minute
    storage.sql.exec(SQL.upsertReceipt, "lbl-bb-0", T0 - 30 * DAY, 0, 0, null, body);
    clock.t = T0 + MIN;
    const c1 = d.command({ type: "reconcile" });
    assert.equal(c1.compacted, 0, JSON.stringify(c1));
    assert.equal(storage._tables().get("receipts").get("lbl-bb-0"), body, "full receipt kept");
    assert.equal(d.command(label(0, ID2)).receipt.ok, true, "replay still answers");
    assert.equal(d.command({ type: "reconcile" }).compacted, 0, "index was repaired from the body");
    // (2) a rejected clock (9e15 ms) performs no maintenance at all
    for (const bad of [9e15, -9e15, NaN, Infinity]) {
      clock.t = bad;
      const r = d.command({ type: "reconcile" });
      assert.equal(r.compacted ?? 0, 0, String(bad));
    }
    clock.t = T0 + 2 * MIN;
    assert.equal(d.command(label(0, ID2)).receipt.ok, true, "still replayable after the bad-clock commands");
    // (3) a receipt dated in the future relative to now is never compacted
    clock.t = T0 - DAY;
    assert.equal(d.command({ type: "reconcile" }).compacted ?? 0, 0);
    clock.t = T0 + 2 * MIN;
    assert.equal(d.command(label(0, ID2)).receipt.ok, true);
    // control: genuinely old -> compacted
    clock.t = T0 + 8 * DAY;
    assert.equal(d.command({ type: "reconcile" }).compacted, 1);
  });

  test(`[${name}] fix 3 NEW: stale-index rows are repaired from their body, so they cannot starve compaction of real expired receipts`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    assert.equal(d.command(label(0, ID)).ok, true); // genuinely old (T0)
    clock.t = T0 + 7 * DAY - HOUR(); // still inside the window: nothing is compacted while these are written
    for (let i = 1; i <= COMPACT_BATCH + 3; i++) assert.equal(d.command(label(i, ID2)).ok, true); // fresh receipts ...
    for (let i = 1; i <= COMPACT_BATCH + 3; i++) { // ... whose age index wrongly says "30 days old"
      const id = "lbl-bb-" + i;
      storage.sql.exec(SQL.upsertReceipt, id, T0 - 30 * DAY, 0, 0, null, storage._tables().get("receipts").get(id));
    }
    clock.t = T0 + 7 * DAY + 2 * HOUR();
    const runs = [];
    for (let k = 0; k < 3; k++) runs.push(d.command({ type: "reconcile" }).compacted);
    assert.equal(runs.reduce((a, b) => a + b, 0), 1, "the one real expired receipt is compacted within a few passes: " + runs);
    assert.equal(JSON.parse(storage._tables().get("receipts").get("lbl-aa-0")).tombstone, true);
    for (let i = 1; i <= COMPACT_BATCH + 3; i++) assert.equal(JSON.parse(storage._tables().get("receipts").get("lbl-bb-" + i)).tombstone, undefined, "fresh " + i + " kept");
  });

  test(`[${name}] fix 4 b: one canonical grant-id parser - zero-padded / signed / non-decimal ids refused by read, command AND reconcile`, () => {
    for (const bad of [`tg_${ID}_01_1`, `tg_${ID}_1_01`, `tg_${ID}_+1_1`, `tg_${ID}_1_0x1`, `tg_${ID}_1_1e0`, `tg_${ID}_1_1.0`]) {
      const storage = make(), clock = { t: T0 };
      writeState(storage, world());
      const d = mk(storage, clock);
      const gid = d.command(start()).receipt.grant_id;
      assert.equal(gid, `tg_${ID}_1_1`);
      const gate = JSON.parse(storage._tables().get("epochs").get("gate"));
      gate.active_ids = gate.active_ids.map((x) => (x === gid ? bad : x)); // the reviewer's repro: padded id in place of _1_1
      storage.sql.exec(SQL.upsertKV("epochs"), "gate", JSON.stringify(gate));
      clock.t = T0 + MIN;
      for (const id of [ID, ID2]) assert.equal(d.read(id).detail, "bad_gate_ids", `${bad} read ${id}`);
      assert.equal(d.command({ type: "end", request_id: "e1", id: ID, generation: 1, grant_id: gid, grant_rev: 1 }).detail, "bad_gate_ids", bad + " command");
      assert.equal(d.command({ type: "reconcile" }).detail, "bad_gate_ids", bad + " reconcile");
    }
    for (const bad of ["tg_" + ID + "_01_1", "tg_" + ID + "_1_01", "tg_" + ID + "_0_1", "tg_" + ID + "_1_0", "tg_" + ID.toUpperCase() + "_1_1", `tg_${ID}_1_1 `]) assert.equal(parseGrantId(bad), null, bad);
    assert.deepEqual(parseGrantId(`tg_${ID}_12_340`), { connection_id: ID, generation: 12, seq: 340 });
  });

  test(`[${name}] fix 4 d: cleanup work does not grow with protected receipts (1 vs 501 protected, same rows read)`, () => {
    const cost = (extends_) => {
      const storage = make(), clock = { t: T0 };
      writeState(storage, world());
      const d = mk(storage, clock);
      const g = d.command(start({ duration_minutes: 60 * 24 * 30 })); // live for 30 days: all its receipts protected
      let rev = 1;
      for (let i = 0; i < extends_; i++) {
        clock.t = T0 + (i + 1) * 10;
        const e = d.command({ type: "extend", request_id: "x" + i, id: ID, generation: 1, grant_id: g.receipt.grant_id, grant_rev: rev, base_rev: 1, stop_epoch: 0, add_minutes: 1 });
        assert.equal(e.receipt.ok, true, JSON.stringify(e.receipt)); rev = e.receipt.grant_rev;
      }
      clock.t = T0 + 600000;
      assert.equal(d.command(label(0, ID2)).ok, true); // the one eligible receipt
      clock.t = T0 + 8 * DAY;
      const m = meter(storage);
      const c = d.command({ type: "reconcile" });
      m.off();
      return { compacted: c.compacted, rows: m.rowsRead, protectedCount: [...storage._tables().get("receipts").keys()].length - 1 };
    };
    const one = cost(0), many = cost(500);
    assert.ok(many.protectedCount >= 500, JSON.stringify(many));
    assert.equal(one.compacted, 1); assert.equal(many.compacted, 1);
    assert.equal(many.rows, one.rows, "rows read are identical: " + JSON.stringify({ one, many }));
  });

  test(`[${name}] fix 5: End / Stop change the SAME rows with 1 or 501 protected receipts; release in <= ceil(n/20) later passes; nothing compacted early`, () => {
    const build = (n) => {
      const storage = make(), clock = { t: T0 };
      writeState(storage, world());
      const d = mk(storage, clock);
      const g = d.command(start({ duration_minutes: 60 * 24 * 30 }));
      let rev = 1;
      for (let i = 1; i < n; i++) {
        clock.t = T0 + i * 10;
        const e = d.command({ type: "extend", request_id: "x" + i, id: ID, generation: 1, grant_id: g.receipt.grant_id, grant_rev: rev, base_rev: 1, stop_epoch: 0, add_minutes: 1 });
        assert.equal(e.receipt.ok, true); rev = e.receipt.grant_rev;
      }
      clock.t = T0 + 10 * MIN;
      return { storage, clock, d, gid: g.receipt.grant_id, rev };
    };
    const prot = (s) => [...s._raw()].filter(([k, v]) => k.startsWith("receipts/") && JSON.parse(v).protected === 1).length;
    const queued = (s) => [...s._raw().keys()].filter((k) => k.startsWith("releases/")).length;
    const counts = {};
    for (const how of ["end", "stop"]) for (const n of [1, 501]) {
      const w = build(n);
      assert.equal(prot(w.storage), n);
      const before = w.storage._raw();
      const r = how === "end" ? w.d.command({ type: "end", request_id: "e1", id: ID, generation: 1, grant_id: w.gid, grant_rev: w.rev })
        : w.d.command({ type: "stop", request_id: "s1" });
      assert.equal(r.ok, true, how);
      counts[how + n] = changed(before, w.storage._raw());
      assert.equal(prot(w.storage), n, "flags untouched by the transition itself");
      assert.equal(queued(w.storage), 1);
      if (n === 501) {
        // released by later passes while NOT yet expired: flags cleared, nothing tombstoned
        let passes = 0;
        while (prot(w.storage) > 0 && passes < 100) {
          passes += 1; w.clock.t += 1000; const p0 = prot(w.storage);
          assert.equal(w.d.command({ type: "reconcile" }).compacted, 0, "no early compaction");
          assert.ok(p0 - prot(w.storage) <= 20, "at most 20 released per pass");
        }
        assert.ok(passes <= Math.ceil(501 / 20), how + " passes " + passes);
        w.d.command({ type: "reconcile" }); // empty queue entry removed
        assert.equal(queued(w.storage), 0);
        w.clock.t = T0 + 7 * DAY - MIN; // still inside receipt_days: nothing compacted
        assert.equal(w.d.command({ type: "reconcile" }).compacted, 0);
        w.clock.t = T0 + 8 * DAY;
        let total = 0; for (let i = 0; i < 30; i++) total += w.d.command({ type: "reconcile" }).compacted;
        assert.equal(total, 502, "every released receipt (501) + the End/Stop receipt compacted once expired");
        assert.equal([...w.storage._raw()].filter(([k, v]) => k.startsWith("receipts/") && JSON.parse(v).tombstone === 0).length, 0);
      }
    }
    assert.equal(counts.end1, counts.end501, JSON.stringify(counts));
    assert.equal(counts.stop1, counts.stop501, JSON.stringify(counts));
    // still-flagged receipts of an ended grant are never retained once expired: release tombstones them directly
    const w = build(41);
    w.clock.t = T0 + 8 * DAY;
    assert.equal(w.d.command({ type: "end", request_id: "e1", id: ID, generation: 1, grant_id: w.gid, grant_rev: w.rev }).ok, true);
    const per = [0, 1, 2, 3].map(() => w.d.command({ type: "reconcile" }).compacted);
    assert.equal(per.reduce((a, b) => a + b, 0), 41, "all 41 expired grant receipts gone (the fresh End receipt is not expired): " + per);
    assert.ok(per.every((x) => x <= 20 + COMPACT_BATCH), "bounded per pass: " + per);
    assert.equal(prot(w.storage), 0);
  });

  test(`[${name}] fix 4 NEW: a stale grant link never hides an expired receipt - the decision re-reads the linked grant from the body`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    assert.equal(d.command(label(0, ID2)).ok, true); // an edit: its body links no grant
    const live = d.command(start({ duration_minutes: null })); // an unrelated until-ended grant
    // the reviewer's repro: the index column names the unrelated live grant
    const body = storage._tables().get("receipts").get("lbl-bb-0");
    storage.sql.exec(SQL.upsertReceipt, "lbl-bb-0", T0, 0, 0, live.receipt.grant_id, body);
    clock.t = T0 + 8 * DAY;
    const runs = [0, 1, 2].map(() => d.command({ type: "reconcile" }).compacted);
    assert.equal(runs.reduce((a, b) => a + b, 0), 1, "compacted within 3 passes: " + runs);
    assert.equal(JSON.parse(storage._tables().get("receipts").get("lbl-bb-0")).tombstone, true);
    assert.equal(JSON.parse(storage._tables().get("receipts").get("r-start")).tombstone, undefined, "the live grant's own receipt stays");
    // the opposite stale flag: a live grant's own receipt with protected wrongly 0 is re-checked and kept (re-flagged)
    const s4 = make(), c4 = { t: T0 };
    writeState(s4, world());
    const d4 = mk(s4, c4);
    const g4 = d4.command(start({ duration_minutes: null }));
    s4.sql.exec(SQL.upsertReceipt, "r-start", T0, 0, 0, g4.receipt.grant_id, s4._tables().get("receipts").get("r-start"));
    c4.t = T0 + 8 * DAY;
    assert.equal(d4.command({ type: "reconcile" }).compacted, 0, "live grant's receipt kept despite protected=0");
    assert.equal(JSON.parse(s4._tables().get("receipts").get("r-start")).tombstone, undefined);
    assert.equal(d4.read(ID).available, true);
    // a body that links a grant that does not exist protects nothing
    const s2 = make(), c2 = { t: T0 };
    writeState(s2, world());
    const d2 = mk(s2, c2);
    d2.command(label(0, ID2));
    const rec = JSON.parse(s2._tables().get("receipts").get("lbl-bb-0")); rec.receipt.grant_id = `tg_${ID}_1_9`;
    s2.sql.exec(SQL.upsertReceipt, "lbl-bb-0", T0, 0, 0, `tg_${ID}_1_9`, JSON.stringify(rec));
    c2.t = T0 + 8 * DAY;
    assert.equal(d2.command({ type: "reconcile" }).compacted, 1);
    // ending a grant releases its receipts in the same transaction (protected flag cleared)
    const s3 = make(), c3 = { t: T0 };
    writeState(s3, world());
    const d3 = mk(s3, c3);
    const g3 = d3.command(start({ duration_minutes: null }));
    c3.t = T0 + 8 * DAY;
    assert.equal(d3.command({ type: "reconcile" }).compacted, 0, "protected while live");
    const e3 = d3.command({ type: "end", request_id: "e3", id: ID, generation: 1, grant_id: g3.receipt.grant_id, grant_rev: 1 });
    assert.equal(e3.ok, true);
    assert.equal(e3.compacted, 0, "fix 5: the End itself only queues the release (O(1) rows)");
    assert.equal(d3.command({ type: "reconcile" }).compacted, 1, "released + compacted by the next pass");
    assert.equal(JSON.parse(s3._tables().get("receipts").get("r-start")).tombstone, true);
  });

  test(`[${name}] Stop ends the grant in the same transaction; restart keeps the epoch; Resume never reissues`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    d.command(start());
    clock.t = T0 + MIN;
    const s = d.command({ type: "stop", request_id: "s1" });
    assert.equal(s.ok, true, JSON.stringify(s));
    const d2 = mk(storage, clock);
    const r = d2.read(ID);
    assert.deepEqual(r.gate, { stop_epoch: 1, stop_active: true, feature_enabled: true });
    assert.equal(r.grant, null); assert.equal(r.decision.elevated, false);
    const res = d2.command({ type: "resume", request_id: "s2", expected_epoch: 1 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(d2.read(ID).grant, null, "no resurrection");
    assert.equal(d2.read(ID).decision.elevated, false);
  });
}

test("shim covers exactly the statements the object declares (unknown SQL throws); the object issues no other SQL", () => {
  const s = shimStorage();
  assert.throws(() => s.sql.exec("DROP TABLE rows"), /unsupported/);
  const seen = new Set();
  const exec = s.sql.exec.bind(s.sql);
  s.sql.exec = (q, ...a) => { seen.add(q); return exec(q, ...a); };
  writeState(s, world());
  const d = new TimedShadow({ storage: s }, {}, { now: () => T0 });
  d.read(ID); d.command(start()); d.command(start()); d.command({ type: "end", request_id: "e", id: ID, generation: 1, grant_id: `tg_${ID}_1_1`, grant_rev: 1 });
  for (const q of seen) assert.ok(ALL_STATEMENTS.includes(q), q);
  const src = fs.readFileSync(new URL("../src/timed-shadow-do.js", import.meta.url), "utf8");
  assert.equal(SQL.trimEvents, "DELETE FROM events WHERE rowid IN (SELECT rowid FROM events ORDER BY rowid LIMIT ?) AND rowid <= (SELECT max(rowid) FROM events) - ?");
  assert.doesNotMatch(src.replace(SQL.trimEvents,""), /SELECT[^`"]*FROM events/, "only the pinned rowid cleanup can inspect events");
});

test("fix 4 d: real SQLite - the cleanup query SEARCHes the (protected, tombstone, at_ms) index; no table scan, no temp sort", { skip: DatabaseSync ? false : "node:sqlite not available in this Node" }, () => {
  const s = realStorage();
  new TimedShadow({ storage: s }, {}, { now: () => T0 });
  const plan = s.db.prepare("EXPLAIN QUERY PLAN " + SQL.expiredReceipts).all(T0, 20).map((r) => r.detail).join(" | ");
  const tombPlan=s.db.prepare("EXPLAIN QUERY PLAN "+SQL.oldTombstones).all(T0,20).map(r=>r.detail).join(" | ");
  assert.match(tombPlan,/SEARCH receipts USING INDEX receipts_age/,tombPlan);
  assert.doesNotMatch(tombPlan,/SCAN receipts|TEMP B-TREE/,tombPlan);
  assert.match(plan, /SEARCH receipts USING INDEX receipts_age \(protected=\? AND tombstone=\? AND at_ms<\?\)/, plan);
  assert.doesNotMatch(plan, /SCAN receipts|TEMP B-TREE/, plan);
  const p2 = s.db.prepare("EXPLAIN QUERY PLAN " + SQL.protectedOf).all("x", 20).map((r) => r.detail).join(" | ");
  assert.match(p2, /SEARCH receipts USING INDEX receipts_grant \(grant_id=\? AND protected=\?\)/, p2);
  const p3 = s.db.prepare("EXPLAIN QUERY PLAN " + SQL.nextRelease).all().map((r) => r.detail).join(" | ");
  assert.doesNotMatch(p3, /TEMP B-TREE/, p3);
});

test("node:sqlite run (when available) - reported, not required", { skip: DatabaseSync ? false : "node:sqlite not available in this Node" }, () => {
  assert.ok(DatabaseSync);
});

// step 3b-2: the class is BOUND (TIMED_SHADOW, migration v5) and exported by the wrangler entry, but nothing calls it.
// 3b-2 fix: the bound class (timed-shadow-entry.js) extends DurableObject from "cloudflare:workers" (RPC) and delegates
// to TimedShadowCore; the wrangler entry is worker-entry.js (index.js + that class), so index.js stays Node-importable.
const srcOf = (f) => fs.readFileSync(new URL("../src/" + f, import.meta.url), "utf8");
const code = (t) => t.split("\n").map((l) => l.replace(/\s*\/\/.*$/, "")).filter((l) => l.trim() !== "");
test("3b-2 bound, not called: binding + migration v5 (v1-v4 untouched), wrangler entry = index.js + TimedShadow, no env.TIMED_SHADOW use", async () => {
  const toml = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const migs = [...toml.matchAll(/\[\[migrations\]\]\ntag = "([^"]+)"\n([^\n]+)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(migs, [
    ["v1", 'new_sqlite_classes = ["WakeLock"]'], ["v2", 'new_sqlite_classes = ["BranchLock"]'], ["v3", 'new_sqlite_classes = ["TaskStore"]'],
    ["v4", 'new_sqlite_classes = ["AuthGuard"]'], ["v5", 'new_sqlite_classes = ["TimedShadow"]'],
    ["v6", 'new_sqlite_classes = ["PcHub"]'],
    ["v7", 'new_sqlite_classes = ["PolicyBook"]'],
    ["v8", 'new_sqlite_classes = ["PcAuditInbox"]'],
  ]);
  assert.equal((toml.match(/^\[\[migrations\]\]$/gm) || []).length, 8);
  assert.match(toml, /\[\[durable_objects\.bindings\]\]\nname = "PC_INBOX"\nclass_name = "PcAuditInbox"\n/);
  assert.match(toml, /\[\[durable_objects\.bindings\]\]\nname = "POLICY_BOOK"\nclass_name = "PolicyBook"\n/);
  assert.match(toml, /\[\[durable_objects\.bindings\]\]\nname = "TIMED_SHADOW"\nclass_name = "TimedShadow"\n/);
  assert.equal((code(toml.replace(/^#.*$/gm, "")).join("\n").match(/TimedShadow/g) || []).length, 2, "binding + migration only");
  assert.match(toml, /^main = "src\/worker-entry\.js"$/m);
  assert.match(toml, /ROLLBACK: once v5 is deployed it cannot be undone/);
  // the wrangler entry: exactly index.js (all of it, default included) + the bound class
  assert.deepEqual(code(srcOf("worker-entry.js")), [
    'export * from "./index.js";', 'export { default } from "./index.js";', 'export { TimedShadow } from "./timed-shadow-entry.js";',
    'export { PolicyBook } from "./policy-book-entry.js";',
    'export { PcAuditInbox } from "./pc-audit-inbox-entry.js";',
  ]);
  // Deployment-only DurableObject subclasses stay out of the Node entry.
  const index = await import("../src/index.js");
  for (const [, cls] of toml.matchAll(/class_name = "([^"]+)"/g)) if (!['TimedShadow','PolicyBook','PcAuditInbox'].includes(cls)) assert.equal(typeof index[cls], "function", cls);
  assert.equal(index.PcAuditInbox, undefined);
  assert.match(srcOf('pc-audit-inbox-entry.js'), /export class PcAuditInbox extends DurableObject/);
  assert.doesNotMatch(toml, /^\s*PC_AUDIT_INBOX\s*=/m);
  assert.equal(index.PolicyBook, undefined);
  assert.match(srcOf('policy-book-entry.js'), /export class PolicyBook extends DurableObject/);
  assert.equal(index.TimedShadow, undefined, "index.js (Node-importable) does not carry the cloudflare:* class");
  // index.js names no timed module at all; only worker-entry / timed-shadow-entry / timed-shadow-do do
  for (const f of fs.readdirSync(new URL("../src/", import.meta.url)).filter((x) => /\.m?js$/.test(x))) {
    const t = code(srcOf(f)).join("\n");
    if (f === 'pc-inbox-client.js') assert.match(t, /\benv\.PC_INBOX\b/);
    else assert.doesNotMatch(t, /\bPC_INBOX\b/, 'only the gated inbox client may access the binding: '+f);
    // 3d: the ONE sanctioned call site is timed-mirror.js (post-commit lifecycle mirror, off by default, never awaited);
    // it imports nothing, so it cannot reach the model or the object's code
    if (f === "timed-mirror.js") assert.doesNotMatch(t, /^\s*import\b|\bimport\(/m, "timed-mirror.js imports nothing");
    else assert.doesNotMatch(t, /\bTIMED_SHADOW\b/, f + ": no call site, no stub lookup (settings named TIMED_SHADOW_* are not the binding)");
    // 3e: timed-admin.js (shadow-only admin diagnostics, reached only while the mirror is on) names its own route
    // paths (/admin/api/timed-shadow/...) and, since 3e-2, imports the classic translation (timed-classic.js; the 3a
    // purity test pins that single exception). It gets the object only through timed-mirror.js (checked above).
    if (!["worker-entry.js", "timed-shadow-entry.js", "timed-shadow-do.js", "timed-access.js", "timed-classic.js", "timed-mirror.js", "timed-admin.js"].includes(f)) assert.doesNotMatch(t, /timed-(access|classic|shadow)|TimedShadow/, f);
  }
});

test("3b-2 fix: TimedShadow extends DurableObject (cloudflare:workers) and only delegates read/command to TimedShadowCore; fetch is 404", async () => {
  const t = srcOf("timed-shadow-entry.js");
  assert.deepEqual(code(t).filter((l) => /^import /.test(l)), ['import { DurableObject } from "cloudflare:workers";', 'import { TimedShadowCore } from "./timed-shadow-do.js";']);
  assert.match(t, /export class TimedShadow extends DurableObject \{/);
  assert.doesNotMatch(code(srcOf("timed-shadow-do.js")).join("\n"), /cloudflare:/, "the logic module stays Node-importable");
  // run the real file in Node with a stand-in base class (the only line changed is the cloudflare:* import)
  // paths via fileURLToPath / pathToFileURL only (checkouts with spaces / non-ASCII characters work)
  const dir = fs.mkdtempSync(nodePath.join(fileURLToPath(new URL(".", import.meta.url)), ".ent-"));
  try {
    const coreUrl = new URL("../src/timed-shadow-do.js", import.meta.url).href;
    const body = t.replace('import { DurableObject } from "cloudflare:workers";', "class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }")
      .replace('"./timed-shadow-do.js"', JSON.stringify(coreUrl));
    assert.notEqual(body, t);
    const f = nodePath.join(dir, "entry.mjs");
    fs.writeFileSync(f, body);
    const { TimedShadow: Bound } = await import(pathToFileURL(f).href);
    const storage = shimStorage();
    const d = new Bound({ storage }, {});
    assert.equal(d.ctx.storage, storage, "super(ctx, env) called");
    const fresh = d.read(ID);
    assert.equal(fresh.shadow_only, true); assert.equal(fresh.available, false);
    const c = d.command({ type: "enable_feature", request_id: "e1", expected_epoch: 0 });
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.deepEqual(d.command({ type: "enable_feature", request_id: "e1", expected_epoch: 0 }).receipt, c.receipt, "replay through the delegate");
    assert.equal((await d.fetch(new Request("https://x/"))).status, 404);
    assert.deepEqual(Object.getOwnPropertyNames(Bound.prototype).sort(), ["command", "constructor", "fetch", "read"], "RPC surface = read + command");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- step 3c: seed / reconcile selected classic rows (shadow only) ----------
const SNAP = (min) => new Date(T0 + min * MIN).toISOString();
const seedCmd = (rid, min, rows, extra = {}) => ({ type: "seed", request_id: rid, snapshot_at: SNAP(min), default_tier: "read-only", rows, ...extra });
const classicA = { tier: "read-only", label: "Laptop", repos: ["team/docs"], expires_at: "", opaque_ext: { secret_ref: "x" }, full_app: { max_risk: 2, future_member: 1 } };
const rowOf = (storage, id) => { const b = storage._tables().get("rows").get(id); return b ? JSON.parse(b) : null; };
const grantsOf = (storage) => [...storage._tables().get("grants").values()].map((b) => JSON.parse(b));
const enable = (d) => assert.equal(d.command({ type: "enable_feature", request_id: "en", expected_epoch: 0 }).ok, true);
const startOn = (d, gen = 1, rid = "g1", extra = {}) => d.command({ type: "start", request_id: rid, id: ID, generation: gen, base_rev: 1, stop_epoch: 1, duration_minutes: 60, patch: { tier: "read-write" }, ...extra });

for (const [name, make] of BACKENDS) {
  test(`[${name}] 3c seed: fresh store -> selected rows seeded from a classic copy (stored vs inherited kept; no label, opaque data or expiry junk); never a grant; idempotent`, () => {
    const storage = make(), clock = { t: T0 + 5 * MIN };
    const d = mk(storage, clock);
    const input = [{ id: ID, classic: structuredClone(classicA) }, { id: ID2, classic: null }];
    const frozen = JSON.stringify(input);
    const r = d.command(seedCmd("s1", 1, input));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.shadow_only, true);
    assert.deepEqual(r.results, { [ID]: "seeded", [ID2]: "seeded" });
    assert.equal(JSON.stringify(input), frozen, "the classic copy is never mutated");
    const a = rowOf(storage, ID), b = rowOf(storage, ID2);
    assert.equal(a.stored, true); assert.equal(a.generation, 1);
    assert.equal(a.raw_base.label, undefined, "labels are not copied");
    assert.equal(a.raw_base.opaque_ext, undefined, "opaque extensions are not copied");
    assert.equal(a.raw_base.full_app.future_member, undefined, "opaque nested members are not copied");
    assert.equal(a.raw_base.expires_at, null, "expires_at \"\" -> null");
    assert.equal(b.stored, false, "an inherited row stays inherited");
    assert.equal(grantsOf(storage).length, 0, "a seed never creates a grant");
    const rd = d.read(ID);
    assert.equal(rd.available, true, JSON.stringify(rd)); assert.equal(rd.row.generation, 1); assert.equal(rd.grant, null);
    // replay: stored result, zero writes; same id with other content: refused
    const before = dump(storage);
    const again = d.command(seedCmd("s1", 1, input));
    assert.equal(again.replay, true); assert.deepEqual(again.results, r.results);
    assert.equal(dump(storage), before, "replay writes nothing");
    assert.equal(d.command(seedCmd("s1", 2, input)).code, "request_id_reused");
    assert.equal(dump(storage), before);
  });

  test(`[${name}] 3c seed: a missed permission edit FENCES (generation + 1, grant settled in the same transaction); a presentation-only change keeps the grant; no resurrection`, () => {
    const storage = make(), clock = { t: T0 + 5 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only", repos: ["team/docs"] } }]));
    enable(d);
    const g = startOn(d);
    assert.equal(g.receipt.ok, true, JSON.stringify(g.receipt));
    clock.t += MIN;
    // listing (presentation only) changed in classic: updated, grant kept
    const u = d.command(seedCmd("s2", 6, [{ id: ID, classic: { tier: "read-only", repos: ["team/docs"], listing: "compact" } }]));
    assert.equal(u.results[ID], "updated", JSON.stringify(u));
    assert.equal(rowOf(storage, ID).generation, 1);
    assert.equal(d.read(ID).grant.grant_id, g.receipt.grant_id, "a presentation change keeps the grant");
    // repos changed in classic (a permission edit the shadow missed): fenced
    const f = d.command(seedCmd("s3", 7, [{ id: ID, classic: { tier: "read-only", repos: ["team/docs", "team/web"] } }]));
    assert.equal(f.results[ID], "fenced");
    assert.deepEqual(f.settled, [g.receipt.grant_id], "the old grant is settled in the same transaction");
    assert.equal(rowOf(storage, ID).generation, 2);
    const ended = grantsOf(storage).find((x) => x.grant_id === g.receipt.grant_id);
    assert.equal(ended.state, "ended"); assert.equal(ended.reason, "revoked");
    const rd = d.read(ID);
    assert.equal(rd.available, true); assert.equal(rd.grant, null); assert.equal(rd.decision.elevated, false);
    clock.t = T0 + 30 * MIN; // seeding the ORIGINAL content again never brings the grant back
    const back = d.command(seedCmd("s4", 8, [{ id: ID, classic: { tier: "read-only", repos: ["team/docs"] } }]));
    assert.equal(back.results && back.results[ID], "fenced", JSON.stringify(back));
    assert.equal(grantsOf(storage).filter((x) => x.state === "active").length, 0, "no resurrection");
    assert.equal(d.read(ID).grant, null);
  });

  test(`[${name}] 3c seed: ordered by snapshot time, never arrival - older = stale (no change); same time same content = duplicate; same time other content = ambiguous -> fenced + unsynchronized until a newer valid seed`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    const c1 = { tier: "read-only", repos: ["team/docs"] };
    d.command(seedCmd("s1", 10, [{ id: ID, classic: c1 }]));
    enable(d);
    const g = startOn(d);
    assert.equal(g.receipt.ok, true);
    const before = dump(storage);
    const old = d.command(seedCmd("s0", 5, [{ id: ID, classic: { tier: "full" } }]));
    assert.equal(old.results[ID], "stale_snapshot");
    const rowsAfterOld = rowOf(storage, ID);
    assert.equal(rowsAfterOld.generation, 1); assert.equal(rowsAfterOld.raw_base.tier, "read-only");
    const dup = d.command(seedCmd("s1b", 10, [{ id: ID, classic: c1 }]));
    assert.equal(dup.results[ID], "in_sync");
    assert.equal(d.read(ID).grant.grant_id, g.receipt.grant_id);
    void before;
    const amb = d.command(seedCmd("s1c", 10, [{ id: ID, classic: { tier: "full" } }]));
    assert.equal(amb.results[ID], "ambiguous");
    assert.equal(rowOf(storage, ID).generation, 2, "fenced");
    assert.equal(rowOf(storage, ID).raw_base.tier, "read-only", "content kept (neither copy is trusted)");
    assert.equal(grantsOf(storage).find((x) => x.grant_id === g.receipt.grant_id).state, "ended");
    const rd = d.read(ID);
    assert.equal(rd.available, false); assert.equal(rd.detail, "unsynchronized");
    assert.deepEqual(Object.keys(rd).sort(), UNAVAILABLE_KEYS);
    // a newer valid snapshot re-syncs it
    const ok = d.command(seedCmd("s2", 11, [{ id: ID, classic: { tier: "full" } }]));
    assert.equal(ok.results[ID], "fenced");
    assert.equal(d.read(ID).available, true);
    assert.equal(d.read(ID).grant, null);
  });

  test(`[${name}] 3c seed: uncomparable classic data (expiry false / 0 / object / junk string) -> unsynchronized, live grant fenced, never "no expiry"`, () => {
    for (const bad of [false, 0, { at: 1 }, "not a date", 5]) {
      const storage = make(), clock = { t: T0 + 5 * MIN };
      const d = mk(storage, clock);
      d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }]));
      enable(d);
      const g = startOn(d);
      assert.equal(g.receipt.ok, true);
      const r = d.command(seedCmd("s2", 2, [{ id: ID, classic: { tier: "read-only", expires_at: bad } }]));
      assert.equal(r.results[ID], "unsynchronized", JSON.stringify(bad));
      assert.equal(rowOf(storage, ID).raw_base.expires_at, null, "the old content stays; the junk is never read as \"no expiry\"");
      assert.equal(rowOf(storage, ID).generation, 2);
      assert.equal(grantsOf(storage)[0].state, "ended");
      assert.equal(d.read(ID).detail, "unsynchronized");
      // an uncomparable NEW row is not created at all
      const r2 = d.command(seedCmd("s3", 3, [{ id: ID2, classic: { expires_at: bad } }]));
      assert.equal(r2.results[ID2], "unsynchronized");
      assert.equal(rowOf(storage, ID2), null);
      assert.equal(d.read(ID2).detail, "unsynchronized");
    }
  });

  test(`[${name}] 3c seed: a changed default tier fences live grants of INHERITED rows (also rows outside the batch); stored rows keep theirs`, () => {
    const storage = make(), clock = { t: T0 + 5 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: null }, { id: ID2, classic: { tier: "read-only" } }]));
    enable(d);
    const g1 = startOn(d);
    const g2 = d.command({ type: "start", request_id: "g2", id: ID2, generation: 1, base_rev: 1, stop_epoch: 1, duration_minutes: 60, patch: { tier: "read-write" } });
    assert.equal(g1.receipt.ok, true); assert.equal(g2.receipt.ok, true);
    const r = d.command(seedCmd("s2", 2, [{ id: ID2, classic: { tier: "read-only" } }], { default_tier: "read-write" }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.settled, [g1.receipt.grant_id], "only the inherited row's grant is fenced");
    assert.equal(rowOf(storage, ID).generation, 2); assert.equal(rowOf(storage, ID2).generation, 1);
    assert.equal(d.read(ID2).grant.grant_id, g2.receipt.grant_id);
  });

  test(`[${name}] 3c seed: refusals change nothing (bad request id, snapshot time, tier, rows, duplicates, extra keys, > bulk_rows)`, () => {
    const storage = make(), clock = { t: T0 + 5 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: null }]));
    const before = dump(storage);
    const many = Array.from({ length: 51 }, (_, i) => ({ id: i.toString(16).padStart(16, "c"), classic: null }));
    const cases = {
      request_id_required: seedCmd("", 1, [{ id: ID }]),
      bad_snapshot_at: [seedCmd("x1", 1, [{ id: ID }], { snapshot_at: "2026-12-16T09:01:00Z" }), seedCmd("x2", 10, [{ id: ID }]), seedCmd("x3", 1, [{ id: ID }], { snapshot_at: 5 })],
      bad_default_tier: seedCmd("x4", 1, [{ id: ID }], { default_tier: "admin" }),
      bad_rows: [seedCmd("x5", 1, []), seedCmd("x6", 1, many), seedCmd("x7", 1, [{ id: "ABC" }]), seedCmd("x8", 1, [{ id: ID, classic: null, generation: 9 }]), seedCmd("x9", 1, "rows")],
      duplicate_id: seedCmd("x10", 1, [{ id: ID }, { id: ID }]),
    };
    for (const [codeWanted, list] of Object.entries(cases)) for (const c of [].concat(list)) {
      const r = d.command(c);
      assert.equal(r.ok, false); assert.equal(r.code, codeWanted, JSON.stringify(c).slice(0, 80));
    }
    assert.equal(dump(storage), before, "nothing written by any refusal");
    // 50 rows (the default bulk limit) is accepted
    const fifty = many.slice(0, 50);
    assert.equal(d.command(seedCmd("ok50", 2, fifty)).ok, true);
  });

  test(`[${name}] 3c seed: isolate a damaged row mark, but reject shared damage`, () => {
    const storage = make(), clock = { t: T0 + 5 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: null }, { id: ID2, classic: null }]));
    storage.sql.exec(SQL.upsertKV("sync"), ID2, "{not json");
    const r = d.command(seedCmd("s2", 2, [{ id: ID, classic: { tier: "full" } }, { id: ID2, classic: null }]));
    assert.equal(r.ok,true);
    assert.equal(r.results[ID2],"unsynchronized");
    assert.equal(rowOf(storage, ID).profile.tier,"full");
    assert.equal(d.read(ID2).available, false);
    storage.sql.exec(SQL.upsertKV("sync"), DEFAULT_MARK, "{not json");
    const before = dump(storage);
    assert.equal(d.command(seedCmd("s3",3,[{id:ID,classic:null}])).detail,"bad_json");
    assert.equal(dump(storage),before);
    // sync marks alone (no gate) = damaged store
    const s2 = make();
    const d2 = mk(s2, clock);
    s2.sql.exec(SQL.upsertKV("sync"), ID, JSON.stringify({ snapshot_at: SNAP(1), digest: "x", state: "synced" }));
    assert.equal(d2.command(seedCmd("s1", 1, [{ id: ID, classic: null }])).detail, "no_gate");
  });
}

// ---------- step 3c fix 1 (gaOA01 review of 0157e917: reviewer repros) ----------
const gateOf = (storage) => JSON.parse(storage._tables().get("epochs").get("gate"));
const syncOf = (storage, id) => { const b = storage._tables().get("sync").get(id); return b ? JSON.parse(b) : null; };
const seedBodyOf = (storage, id) => { const b = storage._tables().get("seeds").get(id); return b ? JSON.parse(b) : null; };
const hexId = (i) => (0x100000 + i).toString(16).padStart(16, "d");
const activeOn = (storage, id) => grantsOf(storage).filter((g) => g.state === "active" && g.connection_id === id);

for (const [name, make] of BACKENDS) {
  test(`[${name}] 3c fix 1 item 1: a STALE seed never moves the shared default nor revokes another row's grant (zero writes)`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    assert.equal(d.command(seedCmd("s10", 10, [{ id: ID, classic: null }, { id: ID2, classic: { tier: "read-only" } }])).ok, true);
    enable(d);
    const g = startOn(d);
    assert.equal(g.receipt.ok, true, JSON.stringify(g));
    const before = dumpState(storage);
    const ID3 = "cccccccccccccccc";
    const old = d.command(seedCmd("s5", 5, [{ id: ID2, classic: { tier: "read-only" } }, { id: ID3, classic: null }], { default_tier: "full" }));
    assert.equal(old.ok, true); assert.equal(old.results[ID2], "stale_snapshot"); assert.equal(old.noop, true);
    assert.equal(old.results[ID3], "stale_snapshot", "older than the applied default: even a new row is judged stale");
    assert.equal(dumpState(storage), before, "stale = no state written (only the request id is bound)");
    assert.equal(gateOf(storage).default_tier, "read-only", "the default is NOT changed by an older snapshot");
    assert.equal(activeOn(storage, ID).length, 1, "the other row's grant is untouched");
    assert.equal(d.read(ID).grant.grant_id, g.receipt.grant_id);
    // same snapshot time, same default, same content = duplicate: zero writes (the default mark is not rewritten)
    const dup = d.command(seedCmd("s10c", 10, [{ id: ID2, classic: { tier: "read-only" } }]));
    assert.equal(dup.results[ID2], "in_sync"); assert.equal(dup.noop, true);
    assert.equal(dumpState(storage), before);
    // fix 2: same snapshot time, other default = AMBIGUOUS: inherited rows fenced + not comparable; pinned rows unaffected
    const amb = d.command(seedCmd("s10b", 10, [{ id: ID2, classic: { tier: "read-only" } }], { default_tier: "full" }));
    assert.equal(amb.ok, true, JSON.stringify(amb)); assert.deepEqual(amb.settled, [g.receipt.grant_id]);
    assert.equal(activeOn(storage, ID).length, 0);
    assert.equal(d.read(ID).detail, "unsynchronized", "equal-time default conflict: the inherited row is not comparable");
    assert.equal(d.read(ID2).available, true, "a pinned row is not affected");
    assert.equal(syncOf(storage, DEFAULT_MARK).state, "ambiguous");
    // a NEWER observation resolves it (the inherited row is re-seeded with it)
    d.command(seedCmd("s11", 11, [{ id: ID, classic: null }], { default_tier: "full" }));
    assert.equal(syncOf(storage, DEFAULT_MARK).state, "synced");
    assert.equal(d.read(ID).available, true);
  });

  test(`[${name}] 3c fix 2 item 1: per-row ordering - a newer seed for B never hides A nor discards an older-but-newer-for-C change`, () => {
    const ID3 = "cccccccccccccccc";
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: null }, { id: ID3, classic: { tier: "read-write" } }]));
    enable(d);
    const gc = d.command({ type: "start", request_id: "gc", id: ID3, generation: 1, base_rev: 1, stop_epoch: 1, duration_minutes: 60, patch: { tier: "full" } });
    assert.equal(gc.receipt.ok, true, JSON.stringify(gc));
    d.command(seedCmd("s10", 10, [{ id: ID2, classic: { tier: "read-only" } }])); // B only, no tier change
    assert.equal(d.read(ID).available, true, "healthy inherited A stays comparable (the default did not CHANGE)");
    const c = d.command(seedCmd("s5", 5, [{ id: ID3, classic: { tier: "read-only" } }])); // C changed at minute 5
    assert.equal(c.results[ID3], "fenced", JSON.stringify(c));
    assert.equal(activeOn(storage, ID3).length, 0, "the minute-5 change for C (last seen at minute 1) is applied");
    assert.equal(d.read(ID3).grant, null);
    assert.equal(rowOf(storage, ID).generation, 1, "a seed writes only the rows it carries");
  });

  test(`[${name}] 3c fix 1 item 1: a NEWER default fences grants whose tier inherits - incl. a STORED row with no pinned tier; the row needs a re-seed before compare/Start`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { repos: ["team/docs"] } }, { id: ID2, classic: { tier: "read-only" } }]));
    enable(d);
    const g = startOn(d);
    assert.equal(g.receipt.ok, true);
    const r = d.command(seedCmd("s2", 2, [{ id: ID2, classic: { tier: "read-only" } }], { default_tier: "full" }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.settled, [g.receipt.grant_id]);
    assert.equal(activeOn(storage, ID).length, 0, "no grant of the stored-but-inheriting row stays active");
    const row = rowOf(storage, ID);
    assert.equal(row.generation, 2); assert.equal(row.stored, true); assert.equal(row.profile.tier, "full", "profile follows the new default");
    assert.equal(rowOf(storage, ID2).generation, 1, "a pinned tier is not affected");
    assert.equal(gateOf(storage).default_tier, "full");
    assert.deepEqual(syncOf(storage, DEFAULT_MARK).snapshot_at, SNAP(2));
    assert.equal(d.read(ID).detail, "unsynchronized", "judged under an older default: not compared until re-seeded");
    const s = d.command({ type: "start", request_id: "g2", id: ID, generation: 2, base_rev: 2, stop_epoch: 1, duration_minutes: 60, patch: { tier: "full" } });
    assert.equal(s.ok, false); assert.equal(s.receipt.code, "unsynchronized");
    d.command(seedCmd("s3", 3, [{ id: ID, classic: { repos: ["team/docs"] } }], { default_tier: "full" }));
    assert.equal(d.read(ID).available, true);
  });

  test(`[${name}] 3c fix 1 item 2: no Start/Extend while unsynchronized; a duplicate bad observation stays "unsynchronized"; a re-seed FENCES anything from the gap`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }]));
    enable(d);
    const g = startOn(d);
    assert.equal(g.receipt.ok, true);
    const bad = { tier: "read-only", expires_at: false };
    assert.equal(d.command(seedCmd("s2", 2, [{ id: ID, classic: bad }])).results[ID], "unsynchronized");
    const again = d.command(seedCmd("s2b", 2, [{ id: ID, classic: bad }]));
    assert.equal(again.results[ID], "unsynchronized", "the stored outcome, never in_sync");
    const before = dump(storage);
    const st = startOn(d, 2, "g-gap", { base_rev: 2 });
    assert.equal(st.ok, false); assert.equal(st.receipt.code, "unsynchronized");
    const ex = d.command({ type: "extend", request_id: "x-gap", id: ID, grant_id: g.receipt.grant_id, grant_rev: 1, generation: 2, base_rev: 2, stop_epoch: 1, add_minutes: 30 });
    assert.equal(ex.ok, false); assert.equal(ex.receipt.code, "unsynchronized");
    assert.equal(dump(storage), before, "refusals write nothing");
    // a grant that slipped in during the gap (forced here by a temporarily 'synced' mark) is fenced by the re-seed
    const mark = syncOf(storage, ID);
    storage.sql.exec(SQL.upsertKV("sync"), ID, JSON.stringify({ snapshot_at: mark.snapshot_at, digest: "0123456789abcdef0123456789abcdef", state: "synced", generation: 2, at: mark.at }));
    const slipped = startOn(d, 2, "g-slip", { base_rev: 2 });
    assert.equal(slipped.receipt.ok, true, JSON.stringify(slipped));
    storage.sql.exec(SQL.upsertKV("sync"), ID, JSON.stringify(mark));
    const re = d.command(seedCmd("s3", 3, [{ id: ID, classic: { tier: "read-only" } }]));
    assert.equal(re.results[ID], "fenced", "re-sync after a gap fences, never revives");
    assert.equal(activeOn(storage, ID).length, 0);
    assert.equal(d.read(ID).grant, null);
  });

  test(`[${name}] 3c fix 1 item 2: a row translation that THROWS (non-normalizable repo entry) fences the live grant as unsynchronized - never storage_error`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only", repos: ["team/docs"] } }]));
    enable(d);
    assert.equal(startOn(d).receipt.ok, true);
    const r = d.command(seedCmd("s2", 2, [{ id: ID, classic: { tier: "read-only", repos: [{ toString: 1 }] } }]));
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.results[ID], "unsynchronized");
    assert.equal(activeOn(storage, ID).length, 0);
    assert.equal(d.read(ID).detail, "unsynchronized");
  });

  test(`[${name}] 3c fix 1 item 3: ALL fenced grants are settled in the fencing transaction (20 fenced + 1 unrelated overdue)`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = new TimedShadow({ storage }, {}, { now: () => clock.t, limits: { max_active: 50, hard_max_active: 50 } });
    const ids = Array.from({ length: 21 }, (_, i) => hexId(i));
    d.command(seedCmd("s1", 1, ids.map((id) => ({ id, classic: { tier: "read-only" } }))));
    enable(d);
    for (const [i, id] of ids.entries()) {
      const s = d.command({ type: "start", request_id: "g" + i, id, generation: 1, base_rev: 1, stop_epoch: 1, duration_minutes: i === 20 ? 5 : 120, patch: { tier: "read-write" } });
      assert.equal(s.receipt.ok, true, JSON.stringify(s));
    }
    clock.t += 10 * MIN; // the unrelated grant is overdue now
    const r = d.command(seedCmd("s2", 2, ids.slice(0, 20).map((id) => ({ id, classic: { tier: "full" } }))));
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
    assert.equal(r.counts.fenced, 20);
    assert.equal(r.settled.length, 21);
    for (const id of ids) assert.equal(activeOn(storage, id).length, 0, id);
    assert.equal(gateOf(storage).active_ids.length, 0);
    const ends = [...storage._tables().get("events").keys()].filter((k) => k.startsWith("grant-ended:"));
    assert.equal(ends.length, 21, "a terminal event for every fenced grant");
  });

  test(`[${name}] 3c fix 1 item 4: one request-id namespace; replay checks the gate and the stored shape; damaged marks refuse the seed and the read`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }]));
    enable(d);
    let before = dump(storage);
    const c = d.command({ type: "enable_feature", request_id: "s1", expected_epoch: 1 });
    assert.equal(c.ok, false); assert.equal(c.receipt.code, "request_id_reused");
    const sd = d.command(seedCmd("en", 2, [{ id: ID, classic: { tier: "read-only" } }]));
    assert.equal(sd.ok, false); assert.equal(sd.code, "request_id_reused");
    assert.equal(dump(storage), before, "neither committed");
    // a stored seed receipt with an unexpected field is damaged, never replayed
    const b = seedBodyOf(storage, "s1");
    storage.sql.exec(SQL.upsertSeed, "s1", Date.parse(b.at), 0, JSON.stringify({ ...b, result: { ...b.result, elevated: true } }));
    const rp = d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }]));
    assert.equal(rp.available, false); assert.equal(rp.detail, "bad_seed_receipt");
    // a seeds-only store is damaged: no cached success
    const s2 = make();
    new TimedShadow({ storage: s2 }, {}, { now: () => clock.t });
    s2.sql.exec(SQL.upsertSeed, "s1", T0, 0, JSON.stringify(b));
    assert.equal(mk(s2, clock).command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }])).detail, "no_gate");
    // Malformed sync marks block reads; seed fences only the affected row.
    const good = syncOf(storage, ID);
    assert.equal(startOn(d).receipt.ok, true);
    assert.equal(d.read(ID).decision.elevated, true);
    for (const [what, m, detail] of [
      ["bad timestamp", { ...good, snapshot_at: "yesterday" }, "bad_sync"], ["bad digest", { ...good, digest: "zz" }, "bad_sync"],
      ["extra field", { ...good, elevated: true }, "bad_sync"], ["wrong generation", { ...good, generation: 7 }, "sync_generation"]]) {
      storage.sql.exec(SQL.upsertKV("sync"), ID, JSON.stringify(m));
      const rd = d.read(ID);
      assert.equal(rd.available, false, what); assert.equal(rd.detail, detail, what);
      assert.deepEqual(Object.keys(rd).sort(), UNAVAILABLE_KEYS);
      const generation = rowOf(storage, ID).generation;
      const cmd = seedCmd("bad-" + generation, 3 + generation, [{ id: ID, classic: { tier: "full" } }, {id:ID2,classic:null}]);
      const sr = d.command(cmd);
      assert.equal(sr.ok,true,what + JSON.stringify(sr));
      assert.equal(sr.results[ID],"unsynchronized");
      assert.equal(sr.counts.unsynchronized,1);
      assert.equal(sr.results[ID2],generation===1?"seeded":"in_sync");
      assert.equal(syncOf(storage,ID).reason,"damaged_sync");
      assert.equal(rowOf(storage,ID).generation,generation+1);
      assert.equal(rowOf(storage,ID).profile.tier,"read-only");
      assert.equal(activeOn(storage,ID).length,0);
      assert.equal(d.read(ID).detail,"unsynchronized");
      before=dump(storage);
      assert.equal(d.command(cmd).replay,true);
      assert.equal(dump(storage),before);
    }
    assert.equal(d.command(seedCmd("recover",20,[{id:ID,classic:{tier:"read-only"}}])).results[ID],"fenced");
    assert.equal(d.read(ID).available,true);
  });

  test(`[${name}] S6e-01 no-op seed compacts old receipts within the normal batch bound`,()=>{
    const storage=make(),clock={t:T0+30*MIN},d=mk(storage,clock);
    const rows=[{id:ID,classic:null}];
    for(let i=0;i<COMPACT_BATCH+2;i++)assert.equal(d.command(seedCmd("old"+i,1,rows)).ok,true);
    clock.t+=9*DAY;
    const minute=9*24*60;
    assert.equal(d.command(seedCmd("advance",minute,rows)).ok,true);
    const tomb=()=>[...storage._tables().get("seeds").values()].filter(b=>JSON.parse(b).tombstone).length;
    assert.equal(tomb(),COMPACT_BATCH);
    const cmd=seedCmd("duplicate",minute,rows);
    assert.equal(d.command(cmd).noop,true);
    assert.equal(tomb(),COMPACT_BATCH+2);
    const before=dump(storage);
    assert.equal(d.command(cmd).replay,true);
    assert.equal(dump(storage),before);
  });

  test(`[${name}] 3c fix 1 item 5: seeds run the bounded release/compaction; seed receipts are bounded too (<= ${COMPACT_BATCH} per pass, age from the stored time; ids stay refused)`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s0", 1, [{ id: ID, classic: { tier: "read-only" } }]));
    enable(d);
    const g = startOn(d);
    for (let i = 0; i < 3; i++) assert.equal(d.command({ type: "extend", request_id: "x" + i, id: ID, grant_id: g.receipt.grant_id, grant_rev: i + 1, generation: 1, base_rev: 1, stop_epoch: 1, add_minutes: 5 }).receipt.ok, true);
    assert.equal(d.command({ type: "end", request_id: "e1", id: ID, generation: 1, grant_id: g.receipt.grant_id, grant_rev: 4 }).receipt.ok, true);
    for (let i = 0; i < 25; i++) d.command(seedCmd("old" + i, 2 + i, [{ id: ID2, classic: null }]));
    clock.t += 9 * DAY;
    const r = d.command(seedCmd("n1", 9 * 24 * 60, [{ id: ID, classic: { tier: "read-only" } }]));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.compacted >= COMPACT_BATCH, "maintenance ran on a seed: " + r.compacted);
    assert.equal(storage._tables().get("receipts").get("g1") && JSON.parse(storage._tables().get("receipts").get("g1")).tombstone, true, "the ended grant's receipt is released and compacted");
    const tomb = () => [...storage._tables().get("seeds").values()].filter((b) => JSON.parse(b).tombstone === true).length;
    const t1 = tomb();
    assert.ok(t1 >= 1 && t1 <= COMPACT_BATCH, "bounded per pass: " + t1);
    d.command(seedCmd("n2", 9 * 24 * 60 + 1, [{ id: ID, classic: { tier: "read-only" } }]));
    d.command(seedCmd("n3", 9 * 24 * 60 + 2, [{ id: ID, classic: { tier: "read-only" } }]));
    assert.equal(tomb(), 26, "every old seed receipt (25 + s0) compacted within ceil(26/20) further passes");
    assert.equal(seedBodyOf(storage, "n3").tombstone, undefined, "a fresh receipt is kept");
    const before = dump(storage);
    assert.equal(d.command(seedCmd("old0", 2, [{ id: ID2, classic: null }])).code, "request_id_expired");
    assert.equal(d.command(seedCmd("old0", 3, [{ id: ID2, classic: null }])).code, "request_id_reused");
    assert.equal(dump(storage), before);
  });
}

// ---------- step 3c fix 2 (gaOA01 "Re-review 260843e1") ----------
for (const [name, make] of BACKENDS) {
  test(`[${name}] 3c fix 2 NEW: a seed settles fenced grants in full but unrelated overdue grants only within reconcile_batch (limit 1)`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = new TimedShadow({ storage }, {}, { now: () => clock.t, limits: { reconcile_batch: 1 } });
    const ids = Array.from({ length: 6 }, (_, i) => hexId(i));
    d.command(seedCmd("s1", 1, ids.map((id) => ({ id, classic: { tier: "read-only" } }))));
    enable(d);
    for (const [i, id] of ids.entries()) assert.equal(d.command({ type: "start", request_id: "g" + i, id, generation: 1, base_rev: 1, stop_epoch: 1, duration_minutes: i < 4 ? 5 : 120, patch: { tier: "read-write" } }).receipt.ok, true);
    clock.t += 10 * MIN; // grants 0..3 overdue (unrelated)
    const none = d.command(seedCmd("s2", 2, [{ id: ids[5], classic: { tier: "read-only" } }]));
    assert.equal(none.ok, true, JSON.stringify(none));
    assert.equal(none.settled.length, 1, "0 fences + limit 1 -> exactly 1 unrelated settled: " + JSON.stringify(none.settled));
    const two = d.command(seedCmd("s3", 3, [{ id: ids[4], classic: { tier: "full" } }, { id: ids[5], classic: { tier: "full" } }]));
    assert.equal(two.counts.fenced, 2);
    assert.equal(two.settled.length, 3, "2 fenced (in full) + 1 unrelated (limit 1)");
    for (const id of ids.slice(4)) assert.equal(activeOn(storage, id).length, 0);
    assert.equal(gateOf(storage).active_ids.length, 2, "the other overdue grants wait for later passes");
  });

  test(`[${name}] 3c fix 2 item 4: damaged nested receipt data / sync evidence is refused; an id is bound to its full input, also after a no-op`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    const body = [{ id: ID, classic: { tier: "read-only" } }];
    d.command(seedCmd("s1", 1, body));
    const b = seedBodyOf(storage, "s1");
    for (const [what, r] of [["negative count", { ...b.result, counts: { seeded: -1 } }], ["count mismatch", { ...b.result, counts: { seeded: 2 } }],
      ["null settled", { ...b.result, settled: [null] }], ["bad outcome", { ...b.result, results: { [ID]: "granted" } }], ["bad id", { ...b.result, results: { XYZ: "seeded" } }]]) {
      storage.sql.exec(SQL.upsertSeed, "s1", Date.parse(b.at), 0, JSON.stringify({ ...b, result: r }));
      const before = dump(storage);
      const rp = d.command(seedCmd("s1", 1, body));
      assert.equal(rp.available, false, what); assert.equal(rp.detail, "bad_seed_receipt", what);
      assert.equal(dump(storage), before);
    }
    storage.sql.exec(SQL.upsertSeed, "s1", Date.parse(b.at), 0, JSON.stringify(b));
    // a successful NO-OP binds its id: the identical retry replays it, a different seed under it is refused
    d.command(seedCmd("s2", 2, body));
    const noop = d.command(seedCmd("n1", 1, body));
    assert.equal(noop.ok, true); assert.equal(noop.noop, true); assert.equal(noop.results[ID], "stale_snapshot");
    const again = d.command(seedCmd("n1", 1, body));
    assert.equal(again.replay, true); assert.deepEqual({ ...again, replay: undefined }, { ...noop, replay: undefined });
    const other = d.command(seedCmd("n1", 3, [{ id: ID, classic: { tier: "full" } }]));
    assert.equal(other.ok, false); assert.equal(other.code, "request_id_reused");
    assert.equal(rowOf(storage, ID).raw_base.tier, "read-only", "nothing executed");
    // missing or short sync evidence for a seeded row -> not comparable
    const good = syncOf(storage, ID);
    storage.sql.exec(SQL.upsertKV("sync"), ID, JSON.stringify({ ...good, digest: "0123abcd" }));
    assert.equal(d.read(ID).detail, "bad_sync");
    storage._drop("sync", ID);
    assert.equal(d.read(ID).detail, "unsynchronized");
    assert.equal(startOn(d, 1, "gx").ok, false);
  });

  test(`[${name}] 3c fix 2 item 5: replay checks the retry window from the stored creation time - 9 days > 7 -> request_id_expired, nothing executed, no write`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    const body = [{ id: ID, classic: { tier: "read-only" } }];
    assert.equal(d.command(seedCmd("s1", 1, body)).ok, true);
    clock.t += 6 * DAY;
    assert.equal(d.command(seedCmd("s1", 1, body)).replay, true, "inside the window");
    clock.t += 3 * DAY;
    enable(d); // ordinary traffic, no writing seed
    const before = dump(storage);
    const r = d.command(seedCmd("s1", 1, body));
    assert.equal(r.ok, false); assert.equal(r.code, "request_id_expired");
    assert.equal(dump(storage), before);
  });
}

// ---------- step 3c fix 3 (gaOA01 "Re-review 6567e12d") ----------
for (const [name, make] of BACKENDS) {
  test(`[${name}] 3c fix 3: a replayed result must match the input - snapshot_at and the exact connection-id set; else damaged, zero writes`, () => {
    const ID3 = "cccccccccccccccc";
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    const body = [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: null }];
    const first = d.command(seedCmd("s1", 1, body));
    assert.equal(first.ok, true);
    const b = seedBodyOf(storage, "s1");
    const R = b.result;
    const variants = [
      ["swapped snapshot_at", { ...R, snapshot_at: SNAP(2) }],
      ["swapped connection id", { ...R, results: { [ID]: R.results[ID], [ID3]: R.results[ID2] } }],
      ["extra connection id", { ...R, results: { ...R.results, [ID3]: "seeded" }, counts: { seeded: 3 } }],
      ["missing connection id", { ...R, results: { [ID]: R.results[ID] }, counts: { seeded: 1 } }],
    ];
    for (const [what, r] of variants) {
      storage.sql.exec(SQL.upsertSeed, "s1", Date.parse(b.at), 0, JSON.stringify({ ...b, result: r }));
      const before = dump(storage);
      const rp = d.command(seedCmd("s1", 1, body));
      assert.equal(rp.available, false, what + " " + JSON.stringify(rp)); assert.equal(rp.detail, "bad_seed_receipt", what);
      assert.equal(dump(storage), before, what + ": zero writes");
    }
    // the intact receipt still replays (row order in the input does not matter: same fingerprint input)
    storage.sql.exec(SQL.upsertSeed, "s1", Date.parse(b.at), 0, JSON.stringify(b));
    const ok = d.command(seedCmd("s1", 1, body));
    assert.equal(ok.replay, true); assert.deepEqual(ok.results, first.results);
  });
}

// ---------- step 3d piece 2: mirror committed classic lifecycle changes ----------
import { mirrorRequestId as hookRid, validObservation as hookShape } from "../src/timed-mirror.js";
import { mirrorRid, mirrorShape, STOP_MARK } from "../src/timed-shadow-do.js";
const obs = (o, at) => ({ ...o, observed_at: at });
const mirrorCmd = (o) => ({ type: "mirror", request_id: mirrorRid(o), observation: o });
const ISOAT = (ms) => new Date(ms).toISOString();

test("3d: the object's mirror shape / request id equal the hook's (timed-mirror.js) - no drift", () => {
  const now = T0 + HOUR();
  for (const o of [obs({ kind: "stop", stop_at: ISOAT(T0) }, ISOAT(T0 + 1)), obs({ kind: "resume", stop_at: ISOAT(T0) }, ISOAT(T0 + 5)),
    obs({ kind: "reset", id: ID, live: true }, ISOAT(T0)), obs({ kind: "delete", id: ID }, ISOAT(T0)), obs({ kind: "delete", id: "x" }, ISOAT(T0)), obs({ kind: "delete", id: ID, grant: "1.1" }, ISOAT(T0)), obs({ kind: "delete", id: ID, grant: "2.7_2.9" }, ISOAT(T0)), obs({ kind: "delete", id: ID, grant: "" }, ISOAT(T0)),
    obs({ kind: "delete", id: ID, grant: "1,1" }, ISOAT(T0)), obs({ kind: "reset", id: ID, live: true, grant: "1.1" }, ISOAT(T0)), obs({ kind: "stop", stop_at: ISOAT(T0), label: 1 }, ISOAT(T0))]) {
    assert.equal(mirrorShape(o, now), hookShape(o, now), JSON.stringify(o));
    if (hookShape(o, now)) assert.equal(mirrorRid(o), hookRid(o));
  }
});

for (const [name, make] of BACKENDS) {
  const setup = () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: null }]));
    enable(d);
    const g = startOn(d);
    assert.equal(g.receipt.ok, true, JSON.stringify(g));
    return { storage, clock, d, g };
  };

  test(`[${name}] 3d mirror Stop/Resume: Stop once (duplicate = no change), Resume only for the mirrored Stop (never recreates a grant); else a GAP -> unsynchronized`, () => {
    const { storage, clock, d, g } = setup();
    const stopAt = ISOAT(clock.t - 1000);
    const st = d.command(mirrorCmd(obs({ kind: "stop", stop_at: stopAt }, ISOAT(clock.t))));
    assert.equal(st.mirror, "applied", JSON.stringify(st));
    assert.equal(activeOn(storage, ID).length, 0, "Stop ends the shadow grant");
    assert.equal(syncOf(storage, STOP_MARK).state, "stopped");
    let before = dump(storage);
    const again = d.command(mirrorCmd(obs({ kind: "stop", stop_at: stopAt }, ISOAT(clock.t))));
    assert.equal(again.mirror, "replay"); assert.equal(dump(storage), before, "a retried delivery = replay, zero writes");
    assert.equal(d.command(mirrorCmd(obs({kind:"stop",stop_at:stopAt},ISOAT(clock.t+5)))).mirror,"duplicate");
    clock.t += MIN;
    const rs = d.command(mirrorCmd(obs({ kind: "resume", stop_at: stopAt }, ISOAT(clock.t))));
    assert.equal(rs.mirror, "applied", JSON.stringify(rs));
    assert.equal(gateOf(storage).stop_active, false);
    assert.equal(activeOn(storage, ID).length, 0, "Resume never recreates the grant");
    assert.equal(grantsOf(storage).find((x) => x.grant_id === g.receipt.grant_id).state, "ended");
    assert.equal(d.read(ID).grant, null);
    // a Resume for a Stop the shadow never saw = GAP: every connection unsynchronized, Start refused
    clock.t += MIN;
    const ghost = d.command(mirrorCmd(obs({ kind: "resume", stop_at: ISOAT(clock.t - 30000) }, ISOAT(clock.t))));
    assert.equal(ghost.mirror, "gap");
    assert.equal(d.read(ID).detail, "unsynchronized"); assert.equal(d.read(ID2).detail, "unsynchronized");
    assert.equal(startOn(d, 1, "g-gap").receipt.code, "unsynchronized");
    // a later matching Stop / Resume pair re-synchronizes the gate
    clock.t += MIN;
    const s2 = ISOAT(clock.t - 1000);
    assert.equal(d.command(mirrorCmd(obs({ kind: "stop", stop_at: s2 }, ISOAT(clock.t)))).mirror, "applied");
    assert.equal(d.command(mirrorCmd(obs({ kind: "resume", stop_at: s2 }, ISOAT(clock.t + 1)))).mirror, "applied");
    assert.equal(d.read(ID).available, true);
    // a second Stop while the shadow is still stopped (a Resume was missed) = gap, never a second epoch bump
    const s3 = ISOAT(clock.t + 2);
    d.command(mirrorCmd(obs({ kind: "stop", stop_at: s3 }, ISOAT(clock.t + 3))));
    const ep = gateOf(storage).stop_epoch;
    // a Resume of ANOTHER Stop while this one is mirrored = gap; the gate stays stopped, no epoch change
    const other = d.command(mirrorCmd(obs({ kind: "resume", stop_at: ISOAT(clock.t + 1) }, ISOAT(clock.t + 3))));
    // (review item 5: a Resume of an OLDER Stop than the mirrored one is stale, not a gap)
    assert.equal(other.mirror, "stale"); assert.equal(gateOf(storage).stop_active, true); assert.equal(gateOf(storage).stop_epoch, ep);
    // (review item 5: a newer Stop while the shadow is still stopped is adopted - no gap, no second epoch bump)
    const s4 = ISOAT(clock.t + 4);
    assert.equal(d.command(mirrorCmd(obs({ kind: "stop", stop_at: s4 }, ISOAT(clock.t + 5)))).mirror, "adopted");
    assert.equal(gateOf(storage).stop_epoch, ep);
    assert.deepEqual([syncOf(storage, STOP_MARK).state, syncOf(storage, STOP_MARK).stop_at], ["stopped", s4]);
    assert.equal(d.command(mirrorCmd(obs({ kind: "resume", stop_at: s4 }, ISOAT(clock.t + 6)))).mirror, "applied");
    assert.equal(d.read(ID).available, true, "not wedged");
  });

  test(`[${name}] 3d mirror reset/delete: generation from the OBJECT, sync mark at the commit time, so a delayed OLDER seed is stale (no resurrection)`, () => {
    const { storage, clock, d, g } = setup();
    clock.t = T0 + 40 * MIN;
    const del = d.command(mirrorCmd(obs({ kind: "delete", id: ID }, ISOAT(T0 + 10 * MIN))));
    assert.equal(del.mirror, "applied", JSON.stringify(del));
    assert.equal(rowOf(storage, ID).deleted, true); assert.equal(rowOf(storage, ID).generation, 2);
    assert.equal(grantsOf(storage).find((x) => x.grant_id === g.receipt.grant_id).state, "ended");
    // gaOA01's repro: a minute-5 snapshot delivered after the minute-10 delete must not recreate the row
    const late = d.command(seedCmd("s5", 5, [{ id: ID, classic: { tier: "read-only" } }]));
    assert.equal(late.results[ID], "stale_snapshot");
    assert.equal(rowOf(storage, ID).deleted, true);
    // a delete of a row the shadow never saw is remembered too
    const ID3 = "cccccccccccccccc";
    assert.equal(d.command(mirrorCmd(obs({ kind: "delete", id: ID3 }, ISOAT(T0 + 10 * MIN)))).mirror, "applied");
    assert.equal(d.command(seedCmd("s5b", 5, [{ id: ID3, classic: null }])).results[ID3], "stale_snapshot");
    // reset: new generation, grant ended, live sign-in keeps the row stored at the default tier
    const g2 = d.command({ type: "start", request_id: "g2", id: ID2, generation: 1, base_rev: 1, stop_epoch: 1, duration_minutes: 60, patch: { tier: "read-write" } });
    assert.equal(g2.receipt.ok, true, JSON.stringify(g2));
    const rs = d.command(mirrorCmd(obs({ kind: "reset", id: ID2, live: true }, ISOAT(T0 + 12 * MIN))));
    assert.equal(rs.mirror, "applied", JSON.stringify(rs));
    assert.equal(rowOf(storage, ID2).generation, 2); assert.equal(rowOf(storage, ID2).stored, true);
    assert.equal(activeOn(storage, ID2).length, 0);
    assert.equal(d.read(ID2).available, true, "a reset row is in sync with classic");
    assert.equal(d.command(seedCmd("s11", 11, [{ id: ID2, classic: { tier: "full" } }])).results[ID2], "stale_snapshot");
    // an observation OLDER than the row's sync mark is left alone
    d.command(seedCmd("s20", 20, [{ id: ID2, classic: null }], { source_at: SNAP(20) })); // (item 6: classic's document was written again at minute 20)
    const gen = rowOf(storage, ID2).generation;
    assert.equal(d.command(mirrorCmd(obs({ kind: "reset", id: ID2, live: false }, ISOAT(T0 + 15 * MIN)))).mirror, "stale");
    assert.equal(rowOf(storage, ID2).generation, gen);
  });

  test(`[${name}] 3d mirror: malformed observations, mismatched ids, a seed-id clash and an unseeded store change nothing`, () => {
    const { storage, clock, d } = setup();
    const before = dump(storage);
    const at = ISOAT(clock.t);
    for (const c of [{ type: "mirror", request_id: "x", observation: obs({ kind: "delete", id: ID }, at) }, { type: "mirror", request_id: mirrorRid(obs({ kind: "delete", id: ID }, at)), observation: obs({ kind: "delete", id: ID, profile: {} }, at) },
      { ...mirrorCmd(obs({ kind: "delete", id: ID }, at)), extra: 1 }, mirrorCmd(obs({ kind: "stop", stop_at: ISOAT(clock.t + 5000) }, at))]) {
      const r = d.command(c);
      assert.equal(r.ok, false); assert.equal(r.receipt.code, "bad_observation", JSON.stringify(c).slice(0, 90));
    }
    assert.equal(dump(storage), before);
    const fresh = make();
    assert.equal(mk(fresh, clock).command(mirrorCmd(obs({ kind: "delete", id: ID }, at))).receipt.code, "not_seeded");
  });

  test(`[${name}] 3d before-first-caller: an ordinary command replayed after the retry window is request_expired (not executed, no write); seed tombstones are dropped only after 2 windows and their input stays refused`, () => {
    const { storage, clock, d } = setup();
    const end = { type: "end", request_id: "e1", id: ID, generation: 1, grant_id: `tg_${ID}_1_1`, grant_rev: 1 };
    assert.equal(d.command(end).receipt.ok, true);
    clock.t += 9 * DAY;
    const before = dump(storage);
    const r = d.command(end);
    assert.equal(r.receipt.ok, false); assert.equal(r.receipt.code, "request_expired");
    assert.equal(dump(storage), before);
    // seeds: s1 tombstoned after 7 days, dropped after 14; re-sending s1's input is refused before AND after the drop
    const s1 = seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: null }]);
    d.command(seedCmd("n1", 9 * 24 * 60 + 30, [{ id: ID2, classic: null }]));
    assert.equal(seedBodyOf(storage, "s1").tombstone, true);
    assert.equal(d.command(s1).code, "request_id_expired");
    clock.t += 6 * DAY;
    d.command(seedCmd("n2", 15 * 24 * 60 + 30, [{ id: ID2, classic: null }]));
    assert.equal(seedBodyOf(storage, "s1"), null, "dropped after 2 windows (bounded per pass)");
    const again = d.command(s1);
    assert.equal(again.ok, false); assert.equal(again.code, "snapshot_expired", "the dropped id's input still cannot run");
  });
}

// ---------- 3d review (gaOA01 2026-12-17) items 2 + 4: the cron reconcile (timed-mirror.js) against the REAL object ----------
import { reconcileTick, RECON_DELETES_KEY } from "../src/timed-mirror.js";
import { DEFAULT_LIMITS } from "../src/timed-access.js";
// the TIMED_SHADOW namespace over a real TimedShadowCore (no always-ok stand-in) + a KV stand-in for env.STATE
function reconEnv(d, { hideLimit = false } = {}) {
  const log = [], m = new Map();
  const stub = { async command(c) {
    log.push(c);
    const r = d.command(c);
    if (hideLimit && c.type === "active_connections" && r && r.ok) { const { bulk_rows, ...rest } = r; return rest; } // an object that does not state its limit
    return r;
  } };
  const env = { TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW: { idFromName: (n) => "id:" + n, get: () => stub },
    STATE: { async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); } } };
  return { env, log, m };
}

test("6f reconcile retries unavailable and non-final deletes next tick; remembers only confirmed or terminal outcomes",async()=>{
  for(const [reply,terminal] of [
    [{available:false,detail:"storage_error"},false],
    [{ok:false,mirror:"refused",receipt:{code:"busy"}},false],
    [{ok:false,mirror:"stale_grant"},false],
    [{ok:1},false],[null,false],
    [{ok:false,mirror:"refused",receipt:{code:"unknown_connection"}},true],
    [{ok:true},true],
  ]){
    let attempts=0;
    const {env,m}=reconEnv({command(c){
      if(c.type==="active_connections")return {ok:true,ids:[ID],grants:{[ID]:"1.2"}};
      if(c.observation?.kind==="delete")return ++attempts===1?reply:{ok:true};
      return {ok:true};
    }});
    const tick=now=>reconcileTick(env,{data:{connections:{}},known:new Set(),defaultTier:"read-only",batch:20,now,liveOAuth:()=>new Set()});
    const first=await tick(T0);
    assert.equal(first.deleted,reply?.ok===true?1:0);
    assert.equal(m.has(RECON_DELETES_KEY),terminal);
    const next=await tick(T0+5*MIN);
    assert.equal(next.deleted,terminal?0:1);
    assert.equal(attempts,terminal?1:2);
    assert.equal(JSON.parse(m.get(RECON_DELETES_KEY))[ID].g,"1.2");
  }
});

for (const [name, make] of BACKENDS) {
  test(`[${name}] 3d review item 2: reconcile batches 51 and 120 (and 1000 rows of work) are seeded in chunks <= the object's own bulk_rows, unique request ids, nothing refused`, async () => {
    for (const [batch, limits] of [[51, undefined], [120, undefined], [120, { bulk_rows: 7 }], [1000, { bulk_rows: 1000 }], [50, undefined]]) {
      const storage = make(), clock = { t: T0 + 30 * MIN };
      const d = new TimedShadow({ storage }, {}, { now: () => clock.t, ...(limits ? { limits } : {}) });
      const lim = limits ? limits.bulk_rows : DEFAULT_LIMITS.bulk_rows; // what THIS object accepts per seed
      assert.equal(d.command({ type: "active_connections" }).bulk_rows, lim, "the listing states the object's real limit");
      const n = Math.min(batch, 130);
      const ids = Array.from({ length: n }, (_, i) => hexId(i));
      // classic: stored rows, and every 5th connection known without a row (a client key = inherits)
      const connections = Object.fromEntries(ids.filter((_, i) => i % 5 !== 4).map((id) => [id, { tier: "read-only", label: "x" }]));
      const { env, log } = reconEnv(d);
      const r = await reconcileTick(env, { data: { version: 1, connections }, known: new Set(ids), defaultTier: "read-only", batch, now: clock.t, liveOAuth: () => new Set() });
      assert.deepEqual(r, { deleted: 0, seeded: n, skipped: 0, seed_refused: 0 }, `batch ${batch}, limit ${lim}`);
      const seeds = log.filter((c) => c.type === "seed");
      assert.equal(seeds.length, Math.ceil(n / lim), `batch ${batch}: ceil(${n} / ${lim}) seed commands`);
      assert.ok(seeds.every((c) => c.rows.length >= 1 && c.rows.length <= lim), "no chunk above the object's limit");
      assert.equal(new Set(seeds.map((c) => c.request_id)).size, seeds.length, "one request id per chunk");
      assert.deepEqual(seeds.flatMap((c) => c.rows.map((x) => x.id)).sort(), ids.slice().sort(), "every selected connection exactly once");
      // the RESULT in the real store: every selected connection has its row (stored or inheriting), none is a grant
      for (const id of ids) {
        const row = rowOf(storage, id);
        assert.ok(row && !row.deleted, `batch ${batch}: ${id} seeded`);
        assert.equal(row.stored, own(connections, id), id);
      }
      assert.equal(grantsOf(storage).length, 0);
      // the same run again (a retried cron): the same request ids -> replays, still counted as seeded, no new rows
      const before = dumpState(storage);
      const again = await reconcileTick(env, { data: { version: 1, connections }, known: new Set(ids), defaultTier: "read-only", batch, now: clock.t, liveOAuth: () => new Set() });
      assert.equal(again.seeded, n); assert.equal(again.seed_refused, 0);
      assert.equal(dumpState(storage), before);
    }
  });

  test(`[${name}] S6e-02 reconcile reports an isolated damaged mark separately from seeded rows`,async()=>{
    const storage=make(),clock={t:T0+30*MIN},d=mk(storage,clock);
    d.command(seedCmd("first",1,[{id:ID,classic:null}]));
    storage.sql.exec(SQL.upsertKV("sync"),ID,JSON.stringify({...syncOf(storage,ID),generation:9}));
    const {env}=reconEnv(d);
    const summary=await reconcileTick(env,{data:{version:1,connections:{[ID]:null,[ID2]:null}},
      known:new Set([ID,ID2]),defaultTier:"read-only",batch:2,now:clock.t,liveOAuth:()=>new Set()});
    assert.equal(summary.partial,true);
    assert.equal(summary.unsynchronized,1);
    assert.equal(summary.seeded,1);
    assert.equal(summary.seed_refused,0);
    assert.ok(d.command({type:"reconcile_note",summary}).ok);
    assert.equal(d.command({type:"status"}).last_reconcile.summary.unsynchronized,1);
  });

  test(`[${name}] 3d review item 2: a refused seed is counted (seed_refused), never reported as seeded`, async () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    const ids = Array.from({ length: 51 }, (_, i) => hexId(i));
    const connections = Object.fromEntries(ids.map((id) => [id, { tier: "read-only" }]));
    // an object that does not state its limit gets the window in one command: 51 rows > its 50 -> refused, and SAID so
    const { env, log } = reconEnv(d, { hideLimit: true });
    const r = await reconcileTick(env, { data: { version: 1, connections }, known: new Set(ids), defaultTier: "read-only", batch: 51, now: clock.t, liveOAuth: () => new Set() });
    assert.deepEqual(r, { deleted: 0, seeded: 0, skipped: 0, seed_refused: 51 });
    assert.equal(log.filter((c) => c.type === "seed").length, 1);
    assert.equal(rowOf(storage, ids[0]), null, "nothing was seeded");
    // a chunk the object refuses for its content (a bad default tier) is counted per chunk
    const ok = reconEnv(d);
    const r2 = await reconcileTick(ok.env, { data: { version: 1, connections }, known: new Set(ids), defaultTier: "no-such-tier", batch: 51, now: clock.t, liveOAuth: () => new Set() });
    assert.deepEqual(r2, { deleted: 0, seeded: 0, skipped: 0, seed_refused: 51 });
    assert.equal(ok.log.filter((c) => c.type === "seed").length, 2);
  });

  test(`[${name}] 3d review item 4: delete -> empty listing (memory pruned) -> the connection returns -> revoked again -> a NEW delete is sent and ends the new grant`, async () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    const { env, log, m } = reconEnv(d);
    const classic = { version: 1, connections: { [ID]: { tier: "read-only" }, [ID2]: { tier: "read-only" } } };
    const without = { version: 1, connections: { [ID2]: { tier: "read-only" } } };
    // (item 6: every classic save stamps the document; a returned connection means the document was written again)
    const tick = (data) => reconcileTick(env, { data: { ...data, updated_at: ISOAT(clock.t) }, known: new Set(Object.keys(data.connections)), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => new Set() });
    const dels = () => log.filter((c) => c.type === "mirror" && c.observation.kind === "delete" && c.observation.id === ID).length;
    const memory = () => (m.has(RECON_DELETES_KEY) ? JSON.parse(m.get(RECON_DELETES_KEY)) : {});
    const grant = (rid) => { const row = rowOf(storage, ID); return d.command({ type: "start", request_id: rid, id: ID, generation: row.generation, base_rev: row.row_rev, stop_epoch: 1, duration_minutes: 60, patch: { tier: "read-write" } }); };
    // classic knows ID; the reconcile seeds it; the owner starts a timed grant on it
    assert.equal((await tick(classic)).seeded, 2);
    enable(d);
    const g1 = grant("g1");
    assert.equal(g1.receipt.ok, true, JSON.stringify(g1));
    const key1 = d.command({ type: "active_connections" }).grants[ID];
    assert.match(key1, /^\d+\.\d+$/);
    // 1. the sign-in is revoked in classic (row gone): the delete is sent and ends the grant
    clock.t += 5 * MIN;
    const r1 = await tick(without);
    assert.equal(r1.deleted, 1, JSON.stringify(r1));
    assert.equal(dels(), 1);
    assert.equal(activeOn(storage, ID).length, 0);
    assert.deepEqual(memory()[ID], { t: clock.t, g: key1 }, "remembered for THAT grant");
    // 2. the next successful listing is EMPTY: the memory is pruned (the review saw 1 id left here)
    clock.t += 5 * MIN;
    const r2 = await tick(without);
    assert.deepEqual([r2.deleted, r2.skipped], [0, 0]);
    assert.deepEqual(d.command({ type: "active_connections" }).ids, []);
    assert.deepEqual(memory(), {}, "an empty listing empties the memory");
    // 3. the connection returns (classic row again -> seeded) and gets a new grant
    clock.t += 5 * MIN;
    assert.equal((await tick(classic)).seed_refused, 0);
    assert.equal(rowOf(storage, ID).deleted, undefined, "the row is back");
    const g2 = grant("g2");
    assert.equal(g2.receipt.ok, true, JSON.stringify(g2));
    assert.equal(activeOn(storage, ID).length, 1);
    const key2 = d.command({ type: "active_connections" }).grants[ID];
    assert.notEqual(key2, key1, "another grant");
    // 4. revoked AGAIN, minutes (not 24 h) after the first delete: the new delete IS sent, the new grant ends
    clock.t += 5 * MIN;
    const r4 = await tick(without);
    assert.deepEqual([r4.deleted, r4.skipped], [1, 0], JSON.stringify(r4));
    assert.equal(dels(), 2);
    assert.equal(activeOn(storage, ID).length, 0);
    assert.deepEqual(memory()[ID], { t: clock.t, g: key2 });
  });

  test(`[${name}] 3d review item 4: a remembered delete of an OLDER grant (stale memory, also the pre-fix number format) never suppresses the delete of the current grant`, async () => {
    for (const stale of [(t) => t, (t) => ({ t, g: "1.999" })]) {
      const storage = make(), clock = { t: T0 + 30 * MIN };
      const d = mk(storage, clock);
      const { env, log, m } = reconEnv(d);
      d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: null }]));
      enable(d);
      assert.equal(startOn(d).receipt.ok, true);
      m.set(RECON_DELETES_KEY, JSON.stringify({ [ID]: stale(clock.t - 10 * MIN), ["f".repeat(16)]: stale(clock.t - 10 * MIN) })); // left by an earlier deletion
      const r = await reconcileTick(env, { data: { version: 1, connections: {} }, known: new Set([ID2]), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => new Set() });
      assert.deepEqual([r.deleted, r.skipped], [1, 0], JSON.stringify(r));
      assert.equal(log.filter((c) => c.type === "mirror").length, 1);
      assert.equal(activeOn(storage, ID).length, 0);
      assert.deepEqual(Object.keys(JSON.parse(m.get(RECON_DELETES_KEY))), [ID], "ids no longer listed are dropped");
      // liveness unknown (classic's OAuth store unreadable): nothing is deleted and the memory is not thrown away
      const before = m.get(RECON_DELETES_KEY);
      const s2 = make(), d2 = mk(s2, clock), e2 = reconEnv(d2);
      d2.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }]));
      enable(d2); assert.equal(startOn(d2).receipt.ok, true);
      const k = d2.command({ type: "active_connections" }).grants[ID];
      e2.m.set(RECON_DELETES_KEY, JSON.stringify({ [ID]: { t: clock.t - 5 * MIN, g: k } }));
      const r2 = await reconcileTick(e2.env, { data: { version: 1, connections: {} }, known: new Set(), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => null });
      assert.deepEqual([r2.deleted, r2.skipped], [0, 0]);
      assert.equal(e2.log.filter((c) => c.type === "mirror").length, 0);
      assert.deepEqual(JSON.parse(e2.m.get(RECON_DELETES_KEY)), { [ID]: { t: clock.t - 5 * MIN, g: k } }, "same grant, same outstanding deletion: kept");
      assert.ok(before);
    }
  });
}

// ---------- 3d review items 3 + 7 ----------
for (const [name, make] of BACKENDS) {
  const setup7 = () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: null }]));
    enable(d);
    const g = startOn(d);
    assert.equal(g.receipt.ok, true, JSON.stringify(g));
    return { storage, clock, d, g };
  };
  // an identical retry: the recorded result, zero writes - asked 3 times
  const retried = (d, storage, cmd, first, what) => {
    const before = dump(storage);
    for (let i = 0; i < 3; i++) {
      const again = d.command(cmd);
      assert.equal(again.mirror, "replay", what + ": " + JSON.stringify(again));
      assert.equal(again.ok, first.ok, what);
      assert.deepEqual(again.receipt, first.receipt, what + ": the recorded receipt");
      assert.notEqual(again.receipt.code, "request_id_reused", what);
      assert.deepEqual([again.events, again.compacted], [0, 0]);
      assert.equal(dump(storage), before, what + ": zero writes");
    }
  };

  test(`[${name}] S6e-04 synthetic and reducer receipts use the same observation binding`,()=>{
    for (const keyed of [false,true]) {
      const storage=make(),now=T0+30*MIN;
      const d=new TimedShadow({storage},keyed?{TIMED_FINGERPRINT_KEY:"x".repeat(32)}:{},{now:()=>now});
      assert.ok(d.command(seedCmd("seed",1,[{id:ID,classic:null}])).ok);
      for (const id of [ID,ID2]) {
        const cmd=mirrorCmd({kind:"delete",id,observed_at:ISOAT(now)});
        const result=d.command(cmd);
        assert.ok(result.ok);
        retried(d,storage,cmd,result,"delete");
        const rec=JSON.parse(storage._tables().get("receipts").get(cmd.request_id));
        if (keyed) assert.match(rec.fp,/^h1:/);
        else assert.equal(rec.fp,fingerprint(cmd.observation));
        storage.sql.exec(SQL.upsertReceipt,cmd.request_id,now,0,0,null,JSON.stringify({...rec,fp:"0".repeat(32)}));
        const before=dump(storage);
        assert.equal(d.command(cmd).receipt.code,"receipt_mismatch");
        assert.equal(dump(storage),before);
      }
    }
  });

  test(`[${name}] S6e-04 unkeyed mirror binds the entire observation, including the gate source version`,()=>{
    const {storage,d,clock}=setup7();
    const gate={kind:"gate",paused:true,stop_at:ISOAT(clock.t-3000),source_at:ISOAT(clock.t-2000),observed_at:ISOAT(clock.t)};
    const cmd=mirrorCmd(gate),first=d.command(cmd);
    assert.equal(first.mirror,"applied");
    retried(d,storage,cmd,first,"gate");
    const changed=mirrorCmd({...gate,source_at:ISOAT(clock.t-1000)});
    assert.equal(changed.request_id,cmd.request_id);
    const before=dump(storage);
    assert.equal(d.command(changed).receipt.code,"receipt_mismatch");
    assert.equal(dump(storage),before);
    const resume={kind:"resume",stop_at:gate.stop_at,observed_at:ISOAT(clock.t+1)};
    const a=mirrorCmd(resume),b=mirrorCmd({...resume,observed_at:ISOAT(clock.t+2)});
    assert.notEqual(a.request_id,b.request_id);
    const result=d.command(a);
    assert.equal(result.mirror,"applied");
    retried(d,storage,a,result,"resume");
    assert.equal(d.command(b).mirror,"duplicate");
  });

  test(`[${name}] 3d review item 7: identical retries of reset, Resume (and delete) replay the recorded result - never request_id_reused, nothing recomputed`, () => {
    const { storage, clock, d } = setup7();
    // reset: the first delivery moves the generation; the retry must not be judged against the new one
    const reset = mirrorCmd(obs({ kind: "reset", id: ID, live: true }, ISOAT(clock.t - 1000)));
    const r1 = d.command(reset);
    assert.equal(r1.mirror, "applied", JSON.stringify(r1));
    assert.deepEqual([r1.ok, r1.receipt.ok, r1.receipt.action], [true, true, "reset"]);
    assert.equal(rowOf(storage, ID).generation, 2);
    retried(d, storage, reset, r1, "reset");
    assert.equal(rowOf(storage, ID).generation, 2, "not reset twice");
    // Stop, then Resume: the first Resume moves the epoch; the retry must not be judged against the new one
    clock.t += MIN;
    const stopAt = ISOAT(clock.t - 1000);
    const stop = mirrorCmd(obs({ kind: "stop", stop_at: stopAt }, ISOAT(clock.t)));
    const s1 = d.command(stop);
    assert.equal(s1.mirror, "applied", JSON.stringify(s1));
    clock.t += MIN;
    const resume = mirrorCmd(obs({ kind: "resume", stop_at: stopAt }, ISOAT(clock.t)));
    const u1 = d.command(resume);
    assert.equal(u1.mirror, "applied", JSON.stringify(u1));
    assert.deepEqual([u1.ok, u1.receipt.ok, u1.receipt.action], [true, true, "resume"]);
    const epoch = gateOf(storage).stop_epoch;
    retried(d, storage, resume, u1, "resume");
    assert.deepEqual([gateOf(storage).stop_active, gateOf(storage).stop_epoch], [false, epoch]);
    assert.equal(syncOf(storage, STOP_MARK).state, "resumed", "no gap from a retry");
    retried(d, storage, stop, s1, "stop (after its Resume): still its own recorded result");
    assert.equal(gateOf(storage).stop_active, false, "a retried old Stop does not close the gate again");
    // delete
    clock.t += MIN;
    const del = mirrorCmd(obs({ kind: "delete", id: ID }, ISOAT(clock.t)));
    const d1 = d.command(del);
    assert.equal(d1.mirror, "applied", JSON.stringify(d1));
    assert.equal(rowOf(storage, ID).deleted, true);
    retried(d, storage, del, d1, "delete");
    // the row is deleted now: the retried RESET still answers with its ORIGINAL receipt (not a made-up success)
    retried(d, storage, reset, r1, "reset of a row deleted since");
    assert.equal(rowOf(storage, ID).deleted, true);
    // an observation that never had a receipt is not a replay: a new reset of the deleted row changes nothing
    clock.t += MIN;
    const fresh = d.command(mirrorCmd(obs({ kind: "reset", id: ID, live: false }, ISOAT(clock.t))));
    assert.equal(fresh.mirror, "no_row", JSON.stringify(fresh));
    // a recorded REFUSAL is replayed as a refusal
    const badResume = mirrorCmd(obs({ kind: "resume", stop_at: ISOAT(clock.t - 5000) }, ISOAT(clock.t)));
    const b1 = d.command(badResume);
    assert.equal(b1.mirror, "gap", JSON.stringify(b1));
    // past the retry window (7 days): not executed, not replayed, no write
    clock.t += 8 * DAY;
    const before = dump(storage);
    for (const cmd of [reset, resume, del]) {
      const late = d.command(cmd);
      assert.deepEqual([late.ok, late.receipt.code, late.mirror], [false, "request_expired", undefined], JSON.stringify(late));
    }
    assert.equal(dump(storage), before);
  });

  test(`[${name}] 3d review item 3 (real object): a listed grant whose classic row is an ended OAuth sign-in's is deleted in 1 run and not re-read in that run; live / unknown stays`, async () => {
    const run = async (liveOAuth) => {
      const { storage, clock, d } = setup7();
      const { env, log } = reconEnv(d);
      clock.t += 5 * MIN;
      const data = { version: 1, connections: { [ID]: { tier: "read-only", label: "OAuth: app" } } };
      const r = await reconcileTick(env, { data, known: new Set([ID, ID2]), oauth: new Set([ID]), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth });
      return { storage, log, r };
    };
    const ended = await run(() => new Set());
    assert.deepEqual([ended.r.deleted, ended.r.seeded, ended.r.seed_refused], [1, 1, 0], JSON.stringify(ended.r));
    assert.equal(activeOn(ended.storage, ID).length, 0);
    assert.equal(rowOf(ended.storage, ID).deleted, true);
    assert.deepEqual(ended.log.filter((c) => c.type === "seed").flatMap((c) => c.rows.map((x) => x.id)), [ID2]);
    const alive = await run(() => new Set([ID]));
    assert.equal(alive.r.deleted, 0); assert.equal(activeOn(alive.storage, ID).length, 1);
    for (const unknown of [() => null, () => { throw new Error("kv"); }, undefined]) {
      const u = await run(unknown);
      assert.equal(u.r.deleted, 0); assert.equal(activeOn(u.storage, ID).length, 1, "live-ness unknown: nothing ended");
      assert.equal(u.log.filter((c) => c.type === "mirror").length, 0);
    }
  });
}

// ---------- 3d review item 5 (ordered gate observations, recovery from classic's gate) + reset live flag in the id ----------
for (const [name, make] of BACKENDS) {
  const setup5 = () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: null }]));
    enable(d);
    const g = startOn(d);
    assert.equal(g.receipt.ok, true, JSON.stringify(g));
    return { storage, clock, d, g };
  };
  const startNow = (d, storage, rid) => { const row = rowOf(storage, ID); return d.command({ type: "start", request_id: rid, id: ID, generation: row.generation, base_rev: row.row_rev, stop_epoch: gateOf(storage).stop_epoch, duration_minutes: 60, patch: { tier: "read-write" } }); };
  const send = (d, o, at) => d.command(mirrorCmd(obs(o, ISOAT(at))));
  const endedAll = (storage, ids) => ids.every((gid) => grantsOf(storage).find((x) => x.grant_id === gid).state === "ended");
  const classicData = (pausedAt) => ({ version: 1, connections: { [ID]: { tier: "read-only" } }, ...(pausedAt ? { paused: { at: pausedAt, ids: [ID] } } : {}) });
  // (re-review item 5: the document carries its own stamp; here it was last written when it is read, unless given)
  const tick = (env, d, clock, data) => reconcileTick(env, { data: { updated_at: ISOAT(clock.t), ...data }, known: new Set([ID, ID2]), oauth: new Set(), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => new Set() });

  test(`[${name}] 3d review item 5: Stop / Resume do not depend on delivery order - an OLDER Stop (or Resume) after a newer Stop/Resume pair is ignored`, () => {
    const { storage, clock, d, g } = setup5();
    const tA = clock.t - 1000;            // Stop A ... never delivered in time
    clock.t += MIN; const tRA = clock.t;  // its Resume ... neither
    clock.t += MIN; const tB = clock.t;   // Stop B and its Resume arrive first
    assert.equal(send(d, { kind: "stop", stop_at: ISOAT(tB) }, tB + 5).mirror, "applied");
    clock.t += MIN; const tRB = clock.t;
    assert.equal(send(d, { kind: "resume", stop_at: ISOAT(tB) }, tRB).mirror, "applied");
    const g2 = startNow(d, storage, "g2");
    assert.equal(g2.receipt.ok, true, JSON.stringify(g2));
    const before = dump(storage), epoch = gateOf(storage).stop_epoch;
    // the delayed OLDER Stop: returned "applied" and closed the gate again before the fix
    const late = send(d, { kind: "stop", stop_at: ISOAT(tA) }, tA + 5);
    assert.deepEqual([late.ok, late.mirror], [true, "stale"], JSON.stringify(late));
    const lateResume = send(d, { kind: "resume", stop_at: ISOAT(tA) }, tRA);
    assert.equal(lateResume.mirror, "stale", JSON.stringify(lateResume));
    assert.equal(dump(storage), before, "zero writes");
    assert.deepEqual([gateOf(storage).stop_active, gateOf(storage).stop_epoch], [false, epoch]);
    assert.equal(activeOn(storage, ID).length, 1, "the grant issued after the newer Resume is untouched");
    assert.equal(d.read(ID).available, true);
    assert.equal(endedAll(storage, [g.receipt.grant_id]), true);
    // the mark keeps the order: seen = the newest observation applied
    assert.deepEqual([syncOf(storage, STOP_MARK).state, syncOf(storage, STOP_MARK).stop_at, syncOf(storage, STOP_MARK).seen], ["resumed", ISOAT(tB), ISOAT(tRB)]);
    // a gate snapshot taken BEFORE the newest observation is stale too
    const oldSnap = send(d, { kind: "gate", paused: true, stop_at: ISOAT(tB), source_at: ISOAT(tB + 10) }, tB + 10);
    assert.equal(oldSnap.mirror, "stale"); assert.equal(dump(storage), before);
  });

  test(`[${name}] 3d review item 5: a missed Resume does not wedge the shadow - the next Stop is adopted, and the next reconcile recovers from classic's gate; ended grants stay ended`, async () => {
    { // (a) Stop mirrored, Resume missed, a NEW Stop arrives: adopted (was: gap that nothing cleared), its Resume opens the gate
      const { storage, clock, d, g } = setup5();
      const t1 = clock.t - 1000;
      assert.equal(send(d, { kind: "stop", stop_at: ISOAT(t1) }, clock.t).mirror, "applied");
      const epoch = gateOf(storage).stop_epoch;
      clock.t += 10 * MIN; const t2 = clock.t - 1000;
      const st2 = send(d, { kind: "stop", stop_at: ISOAT(t2) }, clock.t);
      assert.equal(st2.mirror, "adopted", JSON.stringify(st2));
      assert.deepEqual([gateOf(storage).stop_active, gateOf(storage).stop_epoch, syncOf(storage, STOP_MARK).state], [true, epoch, "stopped"]);
      clock.t += MIN;
      assert.equal(send(d, { kind: "resume", stop_at: ISOAT(t2) }, clock.t).mirror, "applied");
      assert.equal(d.read(ID).available, true);
      assert.equal(activeOn(storage, ID).length, 0); assert.equal(endedAll(storage, [g.receipt.grant_id]), true);
    }
    { // (b) Stop mirrored, Resume missed, nothing else arrives: the reconcile sees classic open and the shadow stopped
      const { storage, clock, d, g } = setup5();
      const { env, log } = reconEnv(d);
      assert.equal(send(d, { kind: "stop", stop_at: ISOAT(clock.t - 1000) }, clock.t).mirror, "applied");
      clock.t += 5 * MIN;
      const r = await tick(env, d, clock, classicData(null));
      assert.equal(r.gate, "applied", JSON.stringify(r));
      assert.deepEqual([gateOf(storage).stop_active, syncOf(storage, STOP_MARK).state], [false, "resumed"]);
      assert.equal(activeOn(storage, ID).length, 0, "the Resume did not bring the ended grant back");
      assert.equal(endedAll(storage, [g.receipt.grant_id]), true);
      assert.equal(d.read(ID).available, true);
      assert.equal(startNow(d, storage, "g-after").receipt.ok, true, "a new grant can be issued again");
      // in step now: the next run reads the SAME document version and sends no gate observation
      const sameDoc = ISOAT(clock.t);
      clock.t += 5 * MIN; log.length = 0;
      const r2 = await tick(env, d, clock, { ...classicData(null), updated_at: sameDoc });
      assert.equal(own(r2, "gate"), false);
      assert.equal(log.filter((c) => c.type === "mirror").length, 0);
      // round 3 item 5a: a NEWER document that agrees is only noted - no epoch change, the grant stays
      const epochB = gateOf(storage).stop_epoch;
      clock.t += 5 * MIN;
      const r3 = await tick(env, d, clock, classicData(null));
      assert.equal(r3.gate, "noted", JSON.stringify(r3));
      assert.deepEqual([gateOf(storage).stop_active, gateOf(storage).stop_epoch, syncOf(storage, "gate_snap").snap, activeOn(storage, ID).length], [false, epochB, ISOAT(clock.t), 1]);
    }
    { // (c) the STOP was missed and only its Resume arrives: gap (unsynchronized); classic is open -> the reconcile
      //     applies the missed Stop and the Resume together: the grant from before the Stop ends, none comes back
      const { storage, clock, d, g } = setup5();
      const { env } = reconEnv(d);
      clock.t += MIN;
      const gap = send(d, { kind: "resume", stop_at: ISOAT(clock.t - 30000) }, clock.t);
      assert.equal(gap.mirror, "gap");
      assert.equal(d.read(ID).detail, "unsynchronized");
      assert.equal(activeOn(storage, ID).length, 1, "still alive: the shadow never saw the Stop");
      const epoch = gateOf(storage).stop_epoch;
      clock.t += 5 * MIN;
      const r = await tick(env, d, clock, classicData(null));
      assert.equal(r.gate, "applied", JSON.stringify(r));
      assert.equal(activeOn(storage, ID).length, 0); assert.equal(endedAll(storage, [g.receipt.grant_id]), true);
      assert.deepEqual([gateOf(storage).stop_active, gateOf(storage).stop_epoch, syncOf(storage, STOP_MARK).state], [false, epoch, "resumed"]);
      assert.notEqual(d.read(ID).detail, "unsynchronized", "the gap is cleared");
    }
    { // (d) the Stop was missed and classic is STILL paused: the reconcile closes the shadow gate; the later Resume opens it
      const { storage, clock, d, g } = setup5();
      const { env } = reconEnv(d);
      const pausedAt = ISOAT(clock.t - 1000);
      clock.t += 5 * MIN;
      const r = await tick(env, d, clock, classicData(pausedAt));
      assert.equal(r.gate, "applied", JSON.stringify(r));
      assert.deepEqual([gateOf(storage).stop_active, syncOf(storage, STOP_MARK).state, syncOf(storage, STOP_MARK).stop_at], [true, "stopped", pausedAt]);
      assert.equal(activeOn(storage, ID).length, 0); assert.equal(endedAll(storage, [g.receipt.grant_id]), true);
      // the delayed hook Stop of that same Stop: a duplicate; an unreadable classic `paused` sends nothing
      assert.equal(send(d, { kind: "stop", stop_at: pausedAt }, Date.parse(pausedAt) + 5).mirror, "duplicate");
      clock.t += 5 * MIN;
      const bad = await tick(env, d, clock, { version: 1, connections: {}, paused: { at: "yesterday" } });
      assert.equal(own(bad, "gate"), false);
      assert.equal(send(d, { kind: "resume", stop_at: pausedAt }, clock.t).mirror, "applied");
      assert.equal(gateOf(storage).stop_active, false);
      assert.equal(activeOn(storage, ID).length, 0);
    }
  });

  test(`[${name}] 3d: the reset live flag is part of the request id - the same reset with the other flag is refused (request_id_reused), the identical one replays`, () => {
    const { storage, clock, d } = setup5();
    const at = ISOAT(clock.t - 1000);
    const live = obs({ kind: "reset", id: ID, live: true }, at), gone = obs({ kind: "reset", id: ID, live: false }, at);
    assert.notEqual(mirrorRid(live), mirrorRid(gone));
    for (const o of [live, gone, obs({ kind: "gate", paused: false, stop_at: null, source_at: at }, at), obs({ kind: "gate", paused: true, stop_at: at, source_at: at }, at), obs({ kind: "gate", paused: true, stop_at: null, source_at: at }, at), obs({ kind: "gate", paused: false, stop_at: at, source_at: at }, at),
      obs({ kind: "gate", paused: false, stop_at: null }, at), obs({ kind: "gate", paused: false, stop_at: null, source_at: ISOAT(clock.t + 1) }, ISOAT(clock.t)), obs({ kind: "gate", paused: true, stop_at: at, source_at: ISOAT(Date.parse(at) - 1) }, at)]) {
      assert.equal(mirrorShape(o, clock.t), hookShape(o, clock.t), JSON.stringify(o));
      if (hookShape(o, clock.t)) assert.equal(mirrorRid(o), hookRid(o));
    }
    const first = d.command(mirrorCmd(live));
    assert.equal(first.mirror, "applied", JSON.stringify(first));
    const before = dump(storage), gen = rowOf(storage, ID).generation;
    const other = d.command(mirrorCmd(gone));
    assert.deepEqual([other.ok, other.receipt.code, other.mirror], [false, "request_id_reused", undefined], JSON.stringify(other));
    assert.equal(dump(storage), before, "refused: zero writes, not applied a second time");
    assert.equal(rowOf(storage, ID).generation, gen);
    const again = d.command(mirrorCmd(live));
    assert.equal(again.mirror, "replay"); assert.deepEqual(again.receipt, first.receipt);
  });
}

// ---------- 3d review item 6: a newer lifecycle observation never loses to an older snapshot ----------
for (const [name, make] of BACKENDS) {
  const setup6 = () => {
    const storage = make(), clock = { t: T0 + 45 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }]));
    return { storage, clock, d };
  };
  const at = (min) => ISOAT(T0 + min * MIN);
  const UNSEEN = "cccccccccccccccc";

  test(`[${name}] 3d review item 6: the row's last-observed version moves even when nothing changes - reset@10 of an unseen row then seed@5; deletes @12 and @30 then seed@20`, () => {
    const { storage, d } = setup6();
    // reset at minute 10 of a row the shadow never saw, then a seed from minute 5: returned "seeded" before
    const rs = d.command(mirrorCmd(obs({ kind: "reset", id: UNSEEN, live: true }, at(10))));
    assert.equal(rs.mirror, "no_row", JSON.stringify(rs));
    assert.equal(syncOf(storage, UNSEEN).snapshot_at, at(10), "the observation is remembered");
    const s5 = d.command(seedCmd("s5", 5, [{ id: UNSEEN, classic: { tier: "full" } }], { source_at: SNAP(5) }));
    assert.equal(s5.results[UNSEEN], "stale_snapshot", JSON.stringify(s5));
    assert.equal(rowOf(storage, UNSEEN).deleted, true, "not seeded from the older snapshot");
    // deletes at minutes 12 and 30, then a seed from minute 20: made the row available again before
    assert.equal(d.command(mirrorCmd(obs({ kind: "delete", id: ID }, at(12)))).mirror, "applied");
    const gen = rowOf(storage, ID).generation;
    const again = d.command(mirrorCmd(obs({ kind: "delete", id: ID }, at(30))));
    assert.equal(again.mirror, "no_row", JSON.stringify(again));
    assert.deepEqual([syncOf(storage, ID).snapshot_at, syncOf(storage, ID).generation, rowOf(storage, ID).generation], [at(30), gen, gen], "the newer delete moved the version, not the row");
    const s20 = d.command(seedCmd("s20", 20, [{ id: ID, classic: { tier: "read-only" } }], { source_at: SNAP(20) }));
    assert.equal(s20.results[ID], "stale_snapshot", JSON.stringify(s20));
    assert.equal(rowOf(storage, ID).deleted, true, "stays deleted");
    assert.equal(d.read(ID).available, false);
    // an OLDER observation than the remembered one changes nothing (delete@30 then reset@25)
    const before = dump(storage);
    assert.equal(d.command(mirrorCmd(obs({ kind: "reset", id: ID, live: false }, at(25)))).mirror, "stale");
    assert.equal(dump(storage), before);
  });

  test(`[${name}] 3d review item 6: old content read late - a document written @5 and read @40 does not override a delete @10; content written after the delete does`, async () => {
    const { storage, clock, d } = setup6();
    assert.equal(d.command(mirrorCmd(obs({ kind: "delete", id: ID }, at(10)))).mirror, "applied");
    // the cron reads classic at minute 40; the document it reads was last written at minute 5 (before the delete)
    const late = d.command(seedCmd("r40", 40, [{ id: ID, classic: { tier: "read-only" } }], { source_at: SNAP(5) }));
    assert.equal(late.results[ID], "stale_snapshot", JSON.stringify(late));
    assert.equal(rowOf(storage, ID).deleted, true);
    // no stamp at all = not trustworthy: the newer lifecycle observation is not overridden either
    const blind = d.command(seedCmd("r41", 41, [{ id: ID, classic: { tier: "read-only" } }]));
    assert.equal(blind.results[ID], "stale_snapshot", JSON.stringify(blind));
    assert.equal(rowOf(storage, ID).deleted, true);
    // a stamp that claims to be newer than the read itself is refused as a whole
    const bad = d.command(seedCmd("r42", 42, [{ id: ID, classic: { tier: "read-only" } }], { source_at: SNAP(43) }));
    assert.deepEqual([bad.ok, bad.code], [false, "bad_source_at"]);
    // the same through the reconcile (timed-mirror.js): it sends the document's own updated_at, not its clock
    const { env, log } = reconEnv(d);
    const tick = (updated_at) => reconcileTick(env, { data: { version: 1, connections: { [ID]: { tier: "read-only" } }, ...(updated_at ? { updated_at } : {}) }, known: new Set([ID]), oauth: new Set(), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => new Set() });
    await tick(at(5));
    assert.equal(log.filter((c) => c.type === "seed").at(-1).source_at, at(5));
    assert.equal(rowOf(storage, ID).deleted, true, "written @5, read @45: the delete @10 stands");
    clock.t += 5 * MIN;
    await tick(undefined);
    assert.equal(own(log.filter((c) => c.type === "seed").at(-1), "source_at"), false, "no stamp -> none sent");
    assert.equal(rowOf(storage, ID).deleted, true);
    // classic writes the connection again at minute 48 (after the delete): now the row comes back
    clock.t += 5 * MIN;
    const r = await tick(at(48));
    assert.equal(r.seeded, 1);
    assert.equal(rowOf(storage, ID).deleted, undefined, "content written after the delete is accepted");
    assert.equal(own(syncOf(storage, ID), "lifecycle"), false, "the row's last observation is a seed again");
    // rows last observed by a seed are not affected by the stamp: an old document read again is simply in sync
    clock.t += 5 * MIN;
    const r2 = await tick(at(48));
    assert.deepEqual([r2.seeded, r2.seed_refused], [1, 0]);
    assert.equal(d.read(ID).available, true);
  });
}

// ---------- owner decisions 2026-12-17 (after items 5 + 6) ----------
for (const [name, make] of BACKENDS) {
  test(`[${name}] 3d gap recovery ends only the grants that started at or before classic's gate change - a later grant stays (both sides)`, async () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: { tier: "read-only" } }]));
    enable(d);
    const start = (id, rid) => { const row = rowOf(storage, id); return d.command({ type: "start", request_id: rid, id, generation: row.generation, base_rev: row.row_rev, stop_epoch: gateOf(storage).stop_epoch, duration_minutes: 60, patch: { tier: "read-write" } }); };
    const before = start(ID, "g-before");                    // minute 30: issued before classic's Stop
    assert.equal(before.receipt.ok, true, JSON.stringify(before));
    const tStop = T0 + 31 * MIN, tResume = T0 + 32 * MIN;      // classic: Stop @31 (never delivered), Resume @32 (delayed)
    clock.t = T0 + 33 * MIN;
    const after = start(ID2, "g-after");                     // minute 33: issued on classic's open gate
    assert.equal(after.receipt.ok, true, JSON.stringify(after));
    clock.t = T0 + 34 * MIN;                                 // the Resume arrives late: its Stop was never seen -> gap
    assert.equal(d.command(mirrorCmd(obs({ kind: "resume", stop_at: ISOAT(tStop) }, ISOAT(tResume)))).mirror, "gap");
    assert.equal(d.read(ID2).detail, "unsynchronized");
    const epoch = gateOf(storage).stop_epoch;
    // the reconcile: classic is open -> one gate snapshot
    clock.t = T0 + 39 * MIN;
    const { env } = reconEnv(d);
    const r = await reconcileTick(env, { data: { version: 1, connections: { [ID]: { tier: "read-only" }, [ID2]: { tier: "read-only" } }, updated_at: ISOAT(tResume) }, known: new Set([ID, ID2]), oauth: new Set(), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => new Set() });
    assert.equal(r.gate, "applied", JSON.stringify(r));
    // side 1: started @30 <= the gate change @32 -> ended
    assert.equal(grantsOf(storage).find((x) => x.grant_id === before.receipt.grant_id).state, "ended");
    assert.equal(activeOn(storage, ID).length, 0);
    // side 2: started @33 > @32 -> still active and still valid (same epoch), readable again
    assert.equal(grantsOf(storage).find((x) => x.grant_id === after.receipt.grant_id).state, "active");
    assert.deepEqual([gateOf(storage).stop_active, gateOf(storage).stop_epoch, syncOf(storage, STOP_MARK).state], [false, epoch, "resumed"]);
    const rd = d.read(ID2);
    assert.equal(rd.available, true, JSON.stringify(rd));
    assert.equal(rd.grant.grant_id, after.receipt.grant_id);
    // the same snapshot delivered again changes nothing; the ended grant never comes back
    const dumpBefore = dump(storage);
    const again = d.command(mirrorCmd(obs({ kind: "gate", paused: false, stop_at: null, source_at: ISOAT(tResume) }, ISOAT(clock.t))));
    assert.equal(again.mirror, "in_sync"); assert.equal(dump(storage), dumpBefore);
    assert.equal(activeOn(storage, ID).length, 0);
  });

  test(`[${name}] 3d same-commit stamps: a reset observed AT the document's own stamp is not newer than the seed read from that document`, () => {
    const storage = make(), clock = { t: T0 + 45 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-write", label: "x" } }]));
    const U = SNAP(10); // the document version that committed the reset (classic keeps the row: a live sign-in)
    assert.equal(d.command(mirrorCmd(obs({ kind: "reset", id: ID, live: true }, U))).mirror, "applied");
    assert.equal(syncOf(storage, ID).snapshot_at, U);
    // the cron reads that very document at minute 40: accepted (before: observed a few ms after U -> stale until the next save)
    const same = d.command(seedCmd("r40", 40, [{ id: ID, classic: { tier: "read-only", label: "y" } }], { source_at: U }));
    assert.notEqual(same.results[ID], "stale_snapshot", JSON.stringify(same));
    assert.equal(own(syncOf(storage, ID), "lifecycle"), false);
    assert.equal(d.read(ID).available, true);
    // an OLDER document version is still refused for a row reset later
    assert.equal(d.command(mirrorCmd(obs({ kind: "reset", id: ID, live: true }, SNAP(41)))).mirror, "applied");
    assert.equal(d.command(seedCmd("r42", 42, [{ id: ID, classic: { tier: "full" } }], { source_at: U })).results[ID], "stale_snapshot");
  });
}

// ---------- re-review (gaOA01 2026-12-17, round 2) item 4: the reconcile delete is bound to the LISTED grant ----------
for (const [name, make] of BACKENDS) {
  test(`[${name}] re-review item 4: list grant A -> classic restored and A replaced by grant B -> the pending delete is delivered -> B stays active (stale_grant), judged afresh next run`, async () => {
    const storage = make(), clock = { t: T0 + 5 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }]));
    enable(d);
    const start = (rid) => { const row = rowOf(storage, ID); return d.command({ type: "start", request_id: rid, id: ID, generation: row.generation, base_rev: row.row_rev, stop_epoch: gateOf(storage).stop_epoch, duration_minutes: 60, patch: { tier: "read-write" } }); };
    const A = start("gA");
    assert.equal(A.receipt.ok, true, JSON.stringify(A));
    const keyA = d.command({ type: "active_connections" }).grants[ID];
    // the binding: the real object; `afterListing` runs between the reconcile's listing and its next command
    let afterListing = null;
    const log = [], m = new Map();
    const stub = { async command(c) {
      log.push(c);
      const r = d.command(c);
      if (c.type === "active_connections" && afterListing) { const f = afterListing; afterListing = null; f(); }
      return r;
    } };
    const env = { TIMED_SHADOW_MIRROR: "on", TIMED_SHADOW: { idFromName: (n) => "id:" + n, get: () => stub },
      STATE: { async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); } } };
    const run = (known) => reconcileTick(env, { data: { version: 1, connections: Object.fromEntries([...known].map((id) => [id, { tier: "read-only" }])), updated_at: ISOAT(clock.t) }, known, oauth: new Set(), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => new Set() });
    // minute 10: the run reads classic WITHOUT the row and lists grant A. Before its delete goes out (minute 11),
    // classic's profile is restored and A is replaced by grant B.
    clock.t = T0 + 10 * MIN;
    let B = null;
    afterListing = () => {
      clock.t = T0 + 11 * MIN;
      const end = d.command({ type: "end", request_id: "endA", id: ID, generation: rowOf(storage, ID).generation, grant_id: A.receipt.grant_id, grant_rev: grantsOf(storage).find((g) => g.grant_id === A.receipt.grant_id).grant_rev });
      assert.equal(end.receipt.ok, true, JSON.stringify(end));
      B = start("gB");
      assert.equal(B.receipt.ok, true, JSON.stringify(B));
    };
    const before = () => dump(storage);
    const r = await run(new Set());
    assert.notEqual(B, null, "the interleaving happened");
    const sent = log.filter((c) => c.type === "mirror" && c.observation.kind === "delete");
    assert.equal(sent.length, 1, "the pending delete was delivered");
    const keyB = d.command({ type: "active_connections" }).grants[ID];
    assert.equal(sent[0].observation.grant, keyA, "it names grant A");
    assert.notEqual(keyB, keyA, "B is another grant");
    assert.deepEqual([r.deleted, r.stale_grant, r.skipped], [0, 1, 0], JSON.stringify(r));
    // B (was: ended) is untouched, and so is the row
    assert.equal(grantsOf(storage).find((g) => g.grant_id === B.receipt.grant_id).state, "active");
    assert.equal(activeOn(storage, ID).length, 1);
    assert.equal(rowOf(storage, ID).deleted, undefined);
    assert.equal(d.read(ID).grant.grant_id, B.receipt.grant_id);
    assert.equal(m.has(RECON_DELETES_KEY) ? own(JSON.parse(m.get(RECON_DELETES_KEY)), ID) : false, false, "nothing remembered: the next run decides afresh");
    // the same stale delivery again (a retry): still nothing
    const snap = before();
    const again = d.command(sent[0]);
    assert.deepEqual([again.ok, again.mirror, again.receipt.code, again.events], [false, "stale_grant", "stale_grant", 0]);
    assert.equal(before(), snap, "zero writes");
    // next run: classic knows the restored row -> no delete at all
    clock.t = T0 + 15 * MIN; log.length = 0;
    const r2 = await run(new Set([ID]));
    assert.equal(r2.deleted, 0); assert.equal(own(r2, "stale_grant"), false);
    assert.equal(log.filter((c) => c.type === "mirror" && c.observation.kind === "delete").length, 0);
    assert.equal(activeOn(storage, ID).length, 1);
    // and when B's connection really is gone later, the delete names B and ends B
    clock.t = T0 + 20 * MIN;
    const r3 = await run(new Set());
    assert.equal(r3.deleted, 1, JSON.stringify(r3));
    assert.equal(log.filter((c) => c.type === "mirror" && c.observation.kind === "delete")[0].observation.grant, keyB);
    assert.equal(grantsOf(storage).find((g) => g.grant_id === B.receipt.grant_id).state, "ended");
    assert.equal(rowOf(storage, ID).deleted, true);
  });

  test(`[${name}] re-review item 4: the object checks the named grant in the deleting transaction - same grant deletes; another grant, no grant, or a deleted row is a no-op`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: { tier: "read-only" } }]));
    enable(d);
    assert.equal(startOn(d).receipt.ok, true);
    const key = d.command({ type: "active_connections" }).grants[ID];
    const del = (id, grant, min) => d.command(mirrorCmd(obs({ kind: "delete", id, grant }, ISOAT(T0 + min * MIN))));
    let snap = dump(storage);
    for (const [id, grant] of [[ID, "9.9"], [ID, key + "_9.9"], [ID2, key], [ID2, "1.1"]]) { // other grant / more grants / a connection without a grant
      const r = del(id, grant, 31);
      assert.deepEqual([r.ok, r.mirror], [false, "stale_grant"], JSON.stringify(r));
    }
    assert.equal(dump(storage), snap, "zero writes");
    assert.equal(activeOn(storage, ID).length, 1);
    const ok = del(ID, key, 31);
    assert.deepEqual([ok.ok, ok.mirror], [true, "applied"], JSON.stringify(ok));
    assert.equal(activeOn(storage, ID).length, 0); assert.equal(rowOf(storage, ID).deleted, true);
    assert.equal(d.command(mirrorCmd(obs({ kind: "delete", id: ID, grant: key }, ISOAT(T0 + 31 * MIN)))).mirror, "replay", "the identical delivery replays its recorded result");
    clock.t = T0 + 35 * MIN;
    snap = dump(storage);
    assert.equal(del(ID, key, 32).mirror, "stale_grant", "a later delete for the grant that is already gone");
    assert.equal(dump(storage), snap);
    // a delete WITHOUT a grant (the admin hook path, older callers) behaves as before
    assert.equal(d.command(mirrorCmd(obs({ kind: "delete", id: ID2 }, ISOAT(T0 + 33 * MIN)))).mirror, "applied");
  });
}

// ---------- re-review (round 2) items 5 + 6: versions, not clocks ----------
for (const [name, make] of BACKENDS) {
  const ID3 = "cccccccccccccccc";
  const at = (min) => ISOAT(T0 + min * MIN);
  const world = (startMin = 30) => {
    const storage = make(), clock = { t: T0 + startMin * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: { tier: "read-only" } }, { id: ID3, classic: { tier: "read-only" } }]));
    enable(d);
    const start = (id, rid) => { const row = rowOf(storage, id); return d.command({ type: "start", request_id: rid, id, generation: row.generation, base_rev: row.row_rev, stop_epoch: gateOf(storage).stop_epoch, duration_minutes: 600, patch: { tier: "read-write" } }); };
    const { env, log } = reconEnv(d);
    const conns = { [ID]: { tier: "read-only" }, [ID2]: { tier: "read-only" }, [ID3]: { tier: "read-only" } };
    const tick = (doc) => reconcileTick(env, { data: { version: 1, connections: conns, ...doc }, known: new Set([ID, ID2, ID3]), oauth: new Set(), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => new Set() });
    const send = (o, observed) => d.command(mirrorCmd(obs(o, observed)));
    const state = (gid) => grantsOf(storage).find((x) => x.grant_id === gid).state;
    return { storage, clock, d, start, tick, send, log, state };
  };

  test(`[${name}] re-review item 5a: a gate snapshot is ordered by the DOCUMENT version - an old open document read late does not reopen a newer Stop, and the reverse`, async () => {
    { // mirrored Stop @10; the cron reads at @40 an OPEN document that was written @5 (KV served an older copy)
      const w = world(10);
      assert.equal(w.send({ kind: "stop", stop_at: at(10) }, at(10)).mirror, "applied");
      const mark = JSON.stringify(syncOf(w.storage, STOP_MARK));
      w.clock.t = T0 + 40 * MIN;
      const r = await w.tick({ updated_at: at(5) });
      assert.equal(r.gate, "stale", JSON.stringify(r));
      assert.equal(w.log.filter((c) => c.type === "mirror").at(-1).observation.source_at, at(5), "the snapshot carries the document's own stamp, not the read time");
      assert.equal(gateOf(w.storage).stop_active, true, "the gate stays closed (was: reopened)");
      assert.equal(JSON.stringify(syncOf(w.storage, STOP_MARK)), mark);
      // a document really written AFTER the Stop (@20, open) is evidence: the gate opens
      const r2 = await w.tick({ updated_at: at(20) });
      assert.equal(r2.gate, "applied", JSON.stringify(r2));
      assert.equal(gateOf(w.storage).stop_active, false);
      assert.equal(syncOf(w.storage, STOP_MARK).seen, at(20), "ordered by the document version from now on");
    }
    { // the reverse: Stop @8, Resume @10 (open again), a grant @12; the cron reads at @40 a PAUSED document written @5
      const w = world(8);
      assert.equal(w.send({ kind: "stop", stop_at: at(8) }, at(8)).mirror, "applied");
      w.clock.t = T0 + 10 * MIN;
      assert.equal(w.send({ kind: "resume", stop_at: at(8) }, at(10)).mirror, "applied");
      w.clock.t = T0 + 12 * MIN;
      const g = w.start(ID, "g12");
      assert.equal(g.receipt.ok, true, JSON.stringify(g));
      w.clock.t = T0 + 40 * MIN;
      const r = await w.tick({ updated_at: at(5), paused: { at: at(4), ids: [ID] } });
      assert.equal(r.gate, "stale", JSON.stringify(r));
      assert.equal(gateOf(w.storage).stop_active, false, "the gate stays open (was: closed again)");
      assert.equal(w.state(g.receipt.grant_id), "active");
    }
    { // no version = no evidence: nothing is sent by the reconcile, and the object refuses an unversioned snapshot
      const w = world(10);
      assert.equal(w.send({ kind: "stop", stop_at: at(10) }, at(10)).mirror, "applied");
      w.clock.t = T0 + 40 * MIN;
      for (const doc of [{}, { updated_at: "yesterday" }, { updated_at: at(41) }]) {
        w.log.length = 0;
        const r = await w.tick(doc);
        assert.equal(own(r, "gate"), false, JSON.stringify(doc));
        assert.equal(w.log.filter((c) => c.type === "mirror").length, 0);
      }
      const o = { kind: "gate", paused: false, stop_at: null, observed_at: at(40) };
      const raw = w.d.command({ type: "mirror", request_id: `mirror:gate:all:${Date.parse(at(40))}:open`, observation: o });
      assert.deepEqual([raw.ok, raw.receipt.code], [false, "bad_observation"]);
      assert.equal(gateOf(w.storage).stop_active, true);
    }
  });

  test(`[${name}] re-review item 5b: gap recovery cuts at the document version of classic's Resume - committed @32, hook acknowledged @34: a grant @30 ends, a grant exactly @32 ends, a grant @33 stays`, async () => {
    const w = world(30);
    const before = w.start(ID, "g30");                          // @30
    // classic: Stop @31 (never delivered); the Resume document is committed @32, its write is acknowledged @34
    w.clock.t = T0 + 32 * MIN;
    const exact = w.start(ID2, "g32");                          // exactly at the cutoff
    w.clock.t = T0 + 33 * MIN;
    const after = w.start(ID3, "g33");                          // on classic's open gate
    for (const g of [before, exact, after]) assert.equal(g.receipt.ok, true, JSON.stringify(g));
    assert.deepEqual([grantsOf(w.storage).find((x) => x.grant_id === exact.receipt.grant_id).start_at, grantsOf(w.storage).find((x) => x.grant_id === after.receipt.grant_id).start_at], [at(32), at(33)]);
    // the hook delivers the Resume @34 carrying the DOCUMENT stamp @32 (admin.js passes data.updated_at; see the wiring test)
    w.clock.t = T0 + 34 * MIN;
    assert.equal(w.send({ kind: "resume", stop_at: at(31) }, at(32)).mirror, "gap");
    assert.equal(syncOf(w.storage, STOP_MARK).seen, at(32));
    const epoch = gateOf(w.storage).stop_epoch;
    w.clock.t = T0 + 39 * MIN;
    const r = await w.tick({ updated_at: at(32) }); // the open document, as committed @32
    assert.equal(r.gate, "applied", JSON.stringify(r));
    assert.deepEqual([w.state(before.receipt.grant_id), w.state(exact.receipt.grant_id), w.state(after.receipt.grant_id)], ["ended", "ended", "active"],
      "at the cutoff = not after the change = ended; after it = stays");
    assert.deepEqual([gateOf(w.storage).stop_active, gateOf(w.storage).stop_epoch, syncOf(w.storage, STOP_MARK).state], [false, epoch, "resumed"]);
    assert.equal(w.d.read(ID3).grant.grant_id, after.receipt.grant_id);
    // had the hook stamped its own clock (@34, the old behaviour), the grant @33 would have been ended: shown on a twin
    const v = world(30);
    v.clock.t = T0 + 33 * MIN;
    const late = v.start(ID3, "g33");
    v.clock.t = T0 + 34 * MIN;
    assert.equal(v.send({ kind: "resume", stop_at: at(31) }, at(34)).mirror, "gap");
    v.clock.t = T0 + 39 * MIN;
    await v.tick({ updated_at: at(34) });
    assert.equal(v.state(late.receipt.grant_id), "ended", "which is why the Resume must carry the document stamp");
  });

  test(`[${name}] re-review item 6: the row's source version outlives the lifecycle flag - reset@10 -> seed(written@10, read@40) -> seed(written@5, read@45) stays reset`, () => {
    const w = world(50);
    const g = w.start(ID, "g50");
    assert.equal(g.receipt.ok, true);
    const rs = w.send({ kind: "reset", id: ID, live: true }, at(10));
    assert.equal(rs.mirror, "applied", JSON.stringify(rs));
    assert.deepEqual([syncOf(w.storage, ID).src, syncOf(w.storage, ID).lifecycle], [at(10), true]);
    // the same-commit document (written @10), read @40: valid
    const same = w.d.command(seedCmd("r40", 40, [{ id: ID, classic: { tier: "read-only" } }], { source_at: SNAP(10) }));
    assert.notEqual(same.results[ID], "stale_snapshot", JSON.stringify(same));
    assert.deepEqual([own(syncOf(w.storage, ID), "lifecycle"), syncOf(w.storage, ID).src, syncOf(w.storage, ID).snapshot_at], [false, at(10), at(40)], "flag cleared, version kept");
    const kept = JSON.stringify(rowOf(w.storage, ID));
    // an OLD document (written @5, tier full) read even later (@45): was accepted and put the row back at `full`
    const old = w.d.command(seedCmd("r45", 45, [{ id: ID, classic: { tier: "full" } }], { source_at: SNAP(5) }));
    assert.equal(old.results[ID], "stale_snapshot", JSON.stringify(old));
    assert.equal(JSON.stringify(rowOf(w.storage, ID)), kept, "the row stays as reset");
    // a seed with no version proves nothing against a versioned row; a newer document is accepted and moves the version
    assert.equal(w.d.command(seedCmd("r46", 46, [{ id: ID, classic: { tier: "full" } }])).results[ID], "stale_snapshot");
    assert.notEqual(w.d.command(seedCmd("r47", 47, [{ id: ID, classic: { tier: "full" } }], { source_at: SNAP(44) })).results[ID], "stale_snapshot");
    assert.equal(syncOf(w.storage, ID).src, at(44));
    assert.equal(w.d.command(seedCmd("r48", 48, [{ id: ID, classic: { tier: "read-only" } }], { source_at: SNAP(10) })).results[ID], "stale_snapshot", "the version never goes back");
  });

  test(`[${name}] re-review item 6: the other direction - seed(written@5, read@40) -> the reset committed @10 is delivered late -> applied, the pre-reset grant ends`, () => {
    const w = world(39);
    const g = w.start(ID, "g39");
    assert.equal(g.receipt.ok, true);
    w.clock.t = T0 + 50 * MIN;
    const s5 = w.d.command(seedCmd("r40", 40, [{ id: ID, classic: { tier: "read-only" } }], { source_at: SNAP(5) }));
    assert.notEqual(s5.results[ID], "stale_snapshot", JSON.stringify(s5));
    assert.deepEqual([syncOf(w.storage, ID).snapshot_at, syncOf(w.storage, ID).src], [at(40), at(5)]);
    assert.equal(w.state(g.receipt.grant_id), "active");
    const gen = rowOf(w.storage, ID).generation;
    // the reset was committed @10 (newer than the seeded content @5) but arrives after the @40 read: was "stale"
    const rs = w.send({ kind: "reset", id: ID, live: true }, at(10));
    assert.deepEqual([rs.ok, rs.mirror], [true, "applied"], JSON.stringify(rs));
    assert.equal(w.state(g.receipt.grant_id), "ended", "the grant from before the reset ends");
    assert.equal(rowOf(w.storage, ID).generation, gen + 1);
    assert.deepEqual([syncOf(w.storage, ID).snapshot_at, syncOf(w.storage, ID).src, syncOf(w.storage, ID).lifecycle], [at(40), at(10), true], "the read time does not go back; the version moves to the reset");
    // the old content cannot come back afterwards; the reset's own document can
    assert.equal(w.d.command(seedCmd("r45", 45, [{ id: ID, classic: { tier: "full" } }], { source_at: SNAP(5) })).results[ID], "stale_snapshot");
    assert.notEqual(w.d.command(seedCmd("r46", 46, [{ id: ID, classic: { tier: "read-only" } }], { source_at: SNAP(10) })).results[ID], "stale_snapshot");
    // a reset OLDER than the content the row holds is stale (row content written @20, reset committed @10)
    const s20 = w.d.command(seedCmd("r47", 47, [{ id: ID2, classic: { tier: "read-only" } }], { source_at: SNAP(20) }));
    assert.notEqual(s20.results[ID2], "stale_snapshot");
    const snap = dump(w.storage);
    assert.equal(w.send({ kind: "reset", id: ID2, live: true }, at(10)).mirror, "stale");
    assert.equal(dump(w.storage), snap);
    // same commit, late: seed(written@10) first, then the reset committed @10 -> applied (a grant from before it ends)
    const g3 = w.start(ID3, "g3");
    assert.equal(g3.receipt.ok, true, JSON.stringify(g3));
    assert.notEqual(w.d.command(seedCmd("r48", 48, [{ id: ID3, classic: { tier: "read-only" } }], { source_at: SNAP(10) })).results[ID3], "stale_snapshot");
    assert.equal(w.send({ kind: "reset", id: ID3, live: true }, at(10)).mirror, "applied");
    assert.equal(w.state(g3.receipt.grant_id), "ended");
    assert.notEqual(w.d.command(seedCmd("r49", 49, [{ id: ID3, classic: { tier: "read-only" } }], { source_at: SNAP(10) })).results[ID3], "stale_snapshot", "same-commit seeds stay valid");
  });
}

// ---------- re-review (round 2) item 7: accepted NO-ROW lifecycle outcomes are bound to their observation ----------
for (const [name, make] of BACKENDS) {
  const UNSEEN = "eeeeeeeeeeeeeeee", UNSEEN2 = "ffffffffffffffff";
  const nonempty = () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: null }]));
    enable(d);
    assert.equal(startOn(d).receipt.ok, true);
    assert.equal(rowOf(storage, UNSEEN), null, "the id is unseen");
    return { storage, clock, d };
  };
  const at = (min) => ISOAT(T0 + min * MIN);

  test(`[${name}] re-review item 7: reset of an UNSEEN id, live:true then live:false at the same instant -> request_id_reused (zero writes); the identical one replays`, () => {
    const { storage, d } = nonempty();
    const live = mirrorCmd(obs({ kind: "reset", id: UNSEEN, live: true }, at(20))), gone = mirrorCmd(obs({ kind: "reset", id: UNSEEN, live: false }, at(20)));
    const first = d.command(live);
    assert.deepEqual([first.ok, first.mirror, first.receipt.ok, first.receipt.action, first.receipt.request_id], [true, "no_row", true, "reset", live.request_id], JSON.stringify(first));
    const snap = dump(storage);
    const other = d.command(gone); // was: ok:true, no_row
    assert.deepEqual([other.ok, other.receipt.code, other.mirror], [false, "request_id_reused", undefined], JSON.stringify(other));
    assert.equal(dump(storage), snap, "refused: zero writes");
    for (let i = 0; i < 2; i++) {
      const again = d.command(live);
      assert.deepEqual([again.ok, again.mirror, again.events], [true, "replay", 0], JSON.stringify(again));
      assert.deepEqual(again.receipt, first.receipt);
      assert.equal(dump(storage), snap);
    }
    // the other order on another unseen id
    assert.equal(d.command(mirrorCmd(obs({ kind: "reset", id: UNSEEN2, live: false }, at(20)))).mirror, "no_row");
    assert.equal(d.command(mirrorCmd(obs({ kind: "reset", id: UNSEEN2, live: true }, at(20)))).receipt.code, "request_id_reused");
    // another INSTANT is another observation, not a reuse
    assert.equal(d.command(mirrorCmd(obs({ kind: "reset", id: UNSEEN, live: false }, at(21)))).mirror, "no_row");
  });

  test(`[${name}] re-review item 7: the identical retry after a RESEED returns the original result (not stale); also for no-row deletes; past the retry window = request_expired`, () => {
    const { storage, clock, d } = nonempty();
    const reset = mirrorCmd(obs({ kind: "reset", id: UNSEEN, live: true }, at(20)));
    const first = d.command(reset);
    assert.equal(first.mirror, "no_row", JSON.stringify(first));
    // classic writes the connection again later and the reconcile seeds it: the row exists now, with a newer version
    clock.t = T0 + 50 * MIN;
    const seeded = d.command(seedCmd("r45", 45, [{ id: UNSEEN, classic: { tier: "read-only" } }], { source_at: SNAP(44) }));
    assert.equal(seeded.results[UNSEEN], "seeded", JSON.stringify(seeded));
    const snap = dump(storage);
    const again = d.command(reset); // was: "stale"
    assert.deepEqual([again.ok, again.mirror], [true, "replay"], JSON.stringify(again));
    assert.deepEqual(again.receipt, first.receipt, "the original result");
    assert.equal(dump(storage), snap, "zero writes: the reseeded row is untouched");
    assert.equal(rowOf(storage, UNSEEN).deleted, undefined);
    assert.equal(d.command(mirrorCmd(obs({ kind: "reset", id: UNSEEN, live: false }, at(20)))).receipt.code, "request_id_reused", "still bound after the reseed");
    // deletes: of an unseen id (applied: placeholder) and of an already deleted row (no_row) are bound too
    const del1 = mirrorCmd(obs({ kind: "delete", id: UNSEEN2 }, at(20)));
    const a1 = d.command(del1);
    assert.deepEqual([a1.ok, a1.mirror, a1.receipt.action], [true, "applied", "delete"], JSON.stringify(a1));
    const del2 = mirrorCmd(obs({ kind: "delete", id: UNSEEN2 }, at(25)));
    const a2 = d.command(del2);
    assert.equal(a2.mirror, "no_row", JSON.stringify(a2));
    d.command(seedCmd("r46", 46, [{ id: UNSEEN2, classic: { tier: "read-only" } }], { source_at: SNAP(45) }));
    assert.equal(rowOf(storage, UNSEEN2).deleted, undefined, "reseeded");
    const snap2 = dump(storage);
    for (const [cmd, orig] of [[del1, a1], [del2, a2]]) {
      const r = d.command(cmd);
      assert.equal(r.mirror, "replay", JSON.stringify(r));
      assert.deepEqual(r.receipt, orig.receipt);
    }
    assert.equal(dump(storage), snap2);
    assert.equal(rowOf(storage, UNSEEN2).deleted, undefined, "a retried old delete does not delete the reseeded row");
    // 8 days later: not replayed, not executed
    clock.t += 8 * DAY;
    const late = d.command(reset);
    assert.deepEqual([late.ok, late.receipt.code], [false, "request_expired"], JSON.stringify(late));
  });
}

// ---------- round 3 (gaOA01 2026-12-17, second re-review) item 5a ----------
// A newer document that AGREES with the shadow gate must still move the gate version, so that an older contrary
// document arriving later is refused. End to end: hooks + reconcile against the real object.
for (const [name, make] of BACKENDS) {
  test(`[${name}] round 3 item 5a: open@10 (hook), missed pause@15 / reopen@20, reconcile reads open@21 (agreeing) -> grant@22 -> the paused document of @15 arrives @26 -> refused, the grant stays`, async () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }]));
    enable(d);
    const b = clock.t, at = (min) => ISOAT(b + min * MIN);
    const { env, log } = reconEnv(d);
    const doc = (updated_at, pausedAt) => ({ version: 1, connections: { [ID]: { tier: "read-only" } }, updated_at, ...(pausedAt ? { paused: { at: pausedAt, ids: [ID] } } : {}) });
    const tick = (data) => reconcileTick(env, { data, known: new Set([ID]), oauth: new Set(), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => new Set() });
    // the last hooks the shadow saw: Stop @5, Resume @10 -> open at 10
    clock.t = b + 5 * MIN;
    assert.equal(d.command(mirrorCmd(obs({ kind: "stop", stop_at: at(5) }, at(5)))).mirror, "applied");
    clock.t = b + 10 * MIN;
    assert.equal(d.command(mirrorCmd(obs({ kind: "resume", stop_at: at(5) }, at(10)))).mirror, "applied");
    assert.equal(syncOf(storage, STOP_MARK).seen, at(10));
    const epoch = gateOf(storage).stop_epoch;
    // classic paused @15 and reopened @20: both hooks are lost. @21 the reconcile reads the open document of @20.
    clock.t = b + 21 * MIN;
    const r1 = await tick(doc(at(20), null));
    assert.equal(r1.gate, "noted", JSON.stringify(r1));
    assert.deepEqual([gateOf(storage).stop_active, gateOf(storage).stop_epoch, syncOf(storage, STOP_MARK).state, syncOf(storage, STOP_MARK).seen, syncOf(storage, "gate_snap").snap], [false, epoch, "resumed", at(10), at(20)], "only the snapshot version moved; the hook clock is untouched");
    // @22 a grant starts on the open gate
    clock.t = b + 22 * MIN;
    const row = rowOf(storage, ID);
    const g = d.command({ type: "start", request_id: "g22", id: ID, generation: row.generation, base_rev: row.row_rev, stop_epoch: epoch, duration_minutes: 60, patch: { tier: "read-write" } });
    assert.equal(g.receipt.ok, true, JSON.stringify(g));
    // @26 KV serves the paused document of @15
    clock.t = b + 26 * MIN;
    const before = JSON.stringify([gateOf(storage), syncOf(storage, STOP_MARK), grantsOf(storage)]);
    const r2 = await tick(doc(at(15), at(15)));
    assert.equal(r2.gate, "stale", JSON.stringify(r2));
    assert.deepEqual([gateOf(storage).stop_active, gateOf(storage).stop_epoch], [false, epoch], "the gate stays open (was: closed)");
    assert.equal(activeOn(storage, ID).length, 1, "the grant of @22 stays (was: ended)");
    assert.equal(grantsOf(storage).find((x) => x.grant_id === g.receipt.grant_id).state, "active");
    assert.equal(JSON.stringify([gateOf(storage), syncOf(storage, STOP_MARK), grantsOf(storage)]), before, "gate, gate version and grants untouched by the refused document");
    // the same agreeing version again: nothing is sent
    log.length = 0;
    clock.t = b + 31 * MIN;
    const r3 = await tick(doc(at(20), null));
    assert.equal(own(r3, "gate"), false);
    assert.equal(log.filter((c) => c.type === "mirror").length, 0);
    // a real, NEWER pause is still applied
    clock.t = b + 36 * MIN;
    const r4 = await tick(doc(at(35), at(35)));
    assert.equal(r4.gate, "applied", JSON.stringify(r4));
    assert.equal(gateOf(storage).stop_active, true);
  });
}

// ---------- third review (gaOA01 2026-12-17) item 5a ----------
// Two clocks: a noted agreeing document only orders gate SNAPSHOTS. A genuine Stop / Resume hook delayed past it is
// still processed, so the grants from before the missed Stop are settled; later grants and the open gate stay.
for (const [name, make] of BACKENDS) {
  for (const prior of [false, true]) {
    for (const late of ["resume", "stop"]) {
      test(`[${name}] third review 5a (${prior ? "after an earlier Stop/Resume" : "no gate hook seen before"}; the delayed ${late}): A@12, Stop@15 lost, Resume@20 delayed, open document@21 noted@22, B@23, the ${late} arrives@24 -> A ended, B active, gate open`, async () => {
        const storage = make(), clock = { t: T0 + 30 * MIN };
        const d = mk(storage, clock);
        d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: { tier: "read-only" } }]));
        enable(d);
        const b = clock.t, at = (min) => ISOAT(b + min * MIN);
        const { env } = reconEnv(d);
        const doc = (updated_at) => ({ version: 1, connections: { [ID]: { tier: "read-only" }, [ID2]: { tier: "read-only" } }, updated_at });
        const tick = (data) => reconcileTick(env, { data, known: new Set([ID, ID2]), oauth: new Set(), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => new Set() });
        const grant = (id, rid) => { const row = rowOf(storage, id); return d.command({ type: "start", request_id: rid, id, generation: row.generation, base_rev: row.row_rev, stop_epoch: gateOf(storage).stop_epoch, duration_minutes: 60, patch: { tier: "read-write" } }); };
        const stateOf = (g) => grantsOf(storage).find((x) => x.grant_id === g.receipt.grant_id).state;
        if (prior) {
          clock.t = b + 5 * MIN; assert.equal(d.command(mirrorCmd(obs({ kind: "stop", stop_at: at(5) }, at(5)))).mirror, "applied");
          clock.t = b + 10 * MIN; assert.equal(d.command(mirrorCmd(obs({ kind: "resume", stop_at: at(5) }, at(10)))).mirror, "applied");
        }
        clock.t = b + 12 * MIN;
        const A = grant(ID, "gA"); assert.equal(A.receipt.ok, true, JSON.stringify(A));
        const epoch = gateOf(storage).stop_epoch;
        // classic: Stop@15 (hook lost), Resume@20 (hook delayed), an unrelated save writes the open document @21
        clock.t = b + 22 * MIN;
        const r1 = await tick(doc(at(21)));
        assert.equal(r1.gate, "noted", JSON.stringify(r1));
        clock.t = b + 23 * MIN;
        const B = grant(ID2, "gB"); assert.equal(B.receipt.ok, true, JSON.stringify(B));
        clock.t = b + 24 * MIN;
        if (late === "resume") {
          // the genuine Resume, carrying its commit @20 (was: "stale", and no recovery ever)
          const rs = d.command(mirrorCmd(obs({ kind: "resume", stop_at: at(15) }, at(20))));
          assert.equal(rs.mirror, "gap", JSON.stringify(rs));
          assert.deepEqual([stateOf(A), stateOf(B)], ["active", "active"], "nothing ended by the hook itself");
          clock.t = b + 25 * MIN;
          const r2 = await tick(doc(at(21)));
          assert.equal(r2.gate, "applied", JSON.stringify(r2));
        } else {
          // the genuine Stop of @15 arrives after the open document of @21 was noted: the gate must not close
          const st = d.command(mirrorCmd(obs({ kind: "stop", stop_at: at(15) }, at(15))));
          assert.equal(st.mirror, "applied", JSON.stringify(st));
          assert.equal(syncOf(storage, STOP_MARK).pend, true, "known open after this Stop, not yet settled through its Resume");
          // its Resume after it completes the settlement (fourth review; was: duplicate)
          const rs = d.command(mirrorCmd(obs({ kind: "resume", stop_at: at(15) }, at(20))));
          assert.equal(rs.mirror, "applied", JSON.stringify(rs));
          assert.equal(own(syncOf(storage, STOP_MARK), "pend"), false);
          assert.equal(d.command(mirrorCmd(obs({ kind: "resume", stop_at: at(15) }, at(20)))).mirror, "duplicate", "the same Resume again");
        }
        assert.equal(stateOf(A), "ended", "A started before the missed Stop: ended");
        assert.equal(stateOf(B), "active", "B started on classic's open gate: stays");
        assert.deepEqual([gateOf(storage).stop_active, gateOf(storage).stop_epoch, syncOf(storage, STOP_MARK).state], [false, epoch, "resumed"], "the gate is open, its epoch unchanged");
        assert.notEqual(d.read(ID2).detail, "unsynchronized");
        // settled: the next run with the same document sends nothing and changes nothing
        clock.t = b + 30 * MIN;
        const r3 = await tick(doc(at(21)));
        assert.equal(own(r3, "gate"), false, JSON.stringify(r3));
        assert.deepEqual([stateOf(A), stateOf(B)], ["ended", "active"]);
        // the snapshot clock still does its own job: an older paused document is refused
        clock.t = b + 31 * MIN;
        const r4 = await tick({ ...doc(at(15)), paused: { at: at(15), ids: [ID, ID2] } });
        assert.equal(r4.gate, "stale", JSON.stringify(r4));
        assert.deepEqual([gateOf(storage).stop_active, stateOf(B)], [false, "active"]);
      });
    }
  }
}

// ---------- fourth review (gaOA01 2026-12-17): a delayed Stop must not suppress the Resume's cutoff ----------
// Stop committed @15, Resume @20, the open document written @21 is noted @22; both hooks are delivered late (@24, @25)
// in either order. Grants started @12 (before the Stop), @18 (inside the stopped interval), @20 (exactly the Resume's
// commit instant) are ended; the grant of @23 stays; the gate stays open and its epoch does not move.
for (const [name, make] of BACKENDS) {
  const world4 = () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    const IDS = [ID, ID2, "cccccccccccccccc", "eeeeeeeeeeeeeeee"];
    d.command(seedCmd("s1", 1, IDS.map((id) => ({ id, classic: { tier: "read-only" } }))));
    enable(d);
    const b = clock.t, at = (min) => ISOAT(b + min * MIN);
    const { env } = reconEnv(d);
    const doc = (updated_at) => ({ version: 1, connections: Object.fromEntries(IDS.map((id) => [id, { tier: "read-only" }])), updated_at });
    const tick = (min, data) => { clock.t = b + min * MIN; return reconcileTick(env, { data, known: new Set(IDS), oauth: new Set(), defaultTier: "read-only", batch: 50, now: clock.t, liveOAuth: () => new Set() }); };
    const grant = (min, id) => { clock.t = b + min * MIN; const row = rowOf(storage, id); const g = d.command({ type: "start", request_id: "g" + min, id, generation: row.generation, base_rev: row.row_rev, stop_epoch: gateOf(storage).stop_epoch, duration_minutes: 60, patch: { tier: "read-write" } }); assert.equal(g.receipt.ok, true, JSON.stringify(g)); return g.receipt.grant_id; };
    const states = (gs) => gs.map((gid) => grantsOf(storage).find((x) => x.grant_id === gid).state);
    const hook = (min, o, observed) => { clock.t = b + min * MIN; return d.command(mirrorCmd(obs(o, observed))); };
    return { storage, clock, d, IDS, at, doc, tick, grant, states, hook };
  };
  const WANT = ["ended", "ended", "ended", "active"];
  for (const order of ["stop, resume", "resume, stop", "stop, reconcile, resume", "stop only (the Resume is lost)"]) {
    test(`[${name}] fourth review (${order}): grants @12, @18, @20, @23 -> ended, ended, ended, active; gate open, epoch unchanged`, async () => {
      const { storage, d, IDS, at, doc, tick, grant, states, hook } = world4();
      // the shadow never saw the Stop @15 / Resume @20, so its grants @12, @18, @20 exist; @23 comes after the note
      const gs = [grant(12, IDS[0]), grant(18, IDS[1]), grant(20, IDS[2])];
      const epoch = gateOf(storage).stop_epoch;
      assert.equal((await tick(22, doc(at(21)))).gate, "noted");
      gs.push(grant(23, IDS[3]));
      const stop = { kind: "stop", stop_at: at(15) }, resume = { kind: "resume", stop_at: at(15) };
      if (order === "stop, resume") {
        assert.equal(hook(24, stop, at(15)).mirror, "applied");
        assert.deepEqual(states(gs), ["ended", "active", "active", "active"], "the Stop alone settles through @15 only");
        const rs = hook(25, resume, at(20));
        assert.equal(rs.mirror, "applied", JSON.stringify(rs)); // was: duplicate
        assert.deepEqual(states(gs), WANT, "the Resume completes the settlement, before any reconcile");
      } else if (order === "resume, stop") {
        assert.equal(hook(24, resume, at(20)).mirror, "gap");
        assert.equal(hook(25, stop, at(15)).mirror, "stale");
      } else if (order === "stop, reconcile, resume") {
        assert.equal(hook(24, stop, at(15)).mirror, "applied");
        const r = await tick(24.5, doc(at(21)));
        assert.equal(r.gate, "applied", JSON.stringify(r));
        assert.deepEqual(states(gs), WANT, "settled through the document noted as open (@21 >= the Resume)");
        assert.equal(hook(25, resume, at(20)).mirror, "duplicate");
      } else {
        assert.equal(hook(24, stop, at(15)).mirror, "applied");
      }
      for (const min of [26, 31]) {
        const r = await tick(min, doc(at(21)));
        if (min === 31 || order === "stop, resume" || order === "stop, reconcile, resume") assert.equal(own(r, "gate"), false, order + " @" + min + ": " + JSON.stringify(r));
        assert.deepEqual(states(gs), WANT, "after the reconcile @" + min);
        assert.deepEqual([gateOf(storage).stop_active, gateOf(storage).stop_epoch, syncOf(storage, STOP_MARK).state, own(syncOf(storage, STOP_MARK), "pend")], [false, epoch, "resumed", false]);
      }
      for (const id of IDS) assert.notEqual(d.read(id).detail, "unsynchronized");
      // nothing comes back, and a new grant can be issued on the open gate
      assert.equal(grantsOf(storage).filter((x) => x.state === "active").length, 1);
    });
  }
}

// ---------- step 3e-1: read-only "status" and the reconcile's "reconcile_note" ----------
for (const [name, make] of BACKENDS) {
  test(`[${name}] 3e-1: status = numbers, gate and the last reconcile note only; read-only; an empty object stays empty`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    // empty object
    const e0 = d.command({ type: "status" });
    assert.deepEqual({ ...e0, bulk_rows: 0 }, { ok: true, shadow_only: true, seeded: false, rows: 0, live_grants: 0, connections_with_grant: 0, bulk_rows: 0, gate: null, last_reconcile: null, maintenance_skipped: 0,
      observe: { sampled: 0, compared: 0, matched: 0, mismatched: 0, uncomparable: 0, dropped: 0, baseline_drift: 0, grant_difference: 0, damaged: 0, samples: [] } });
    const before0 = dump(storage);
    assert.equal(d.command({ type: "reconcile_note", summary: { deleted: 0, seeded: 0, skipped: 0, seed_refused: 0 } }).receipt.code, "not_seeded");
    assert.equal(dump(storage), before0, "nothing written into an empty object");
    // seeded, one live grant
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only", label: "SECRET-LABEL" } }, { id: ID2, classic: null }]));
    enable(d);
    const row = rowOf(storage, ID);
    assert.equal(d.command({ type: "start", request_id: "g1", id: ID, generation: row.generation, base_rev: row.row_rev, stop_epoch: 1, duration_minutes: 60, patch: { tier: "read-write" } }).receipt.ok, true);
    const before = dump(storage);
    const s1 = d.command({ type: "status" });
    assert.equal(dump(storage), before, "status writes nothing");
    assert.deepEqual(Object.keys(s1).sort(), ["bulk_rows", "connections_with_grant", "gate", "last_reconcile", "live_grants", "maintenance_skipped", "observe", "ok", "rows", "seeded", "shadow_only"]);
    assert.deepEqual([s1.ok, s1.shadow_only, s1.seeded, s1.rows, s1.live_grants, s1.connections_with_grant, s1.last_reconcile], [true, true, true, 2, 1, 1, null]);
    assert.deepEqual(s1.gate, { stop_active: false, stop_epoch: 1, feature_enabled: true, state: null, stop_at: null, seen: null });
    assert.doesNotMatch(JSON.stringify(s1), /SECRET-LABEL|aaaaaaaaaaaaaaaa|tg_/, "no label, no connection id, no grant id");
    // the note: counts and codes only, strictly checked
    for (const bad of [{}, { deleted: -1 }, { deleted: 1.5 }, { note: "x" }, { gate: "Not A Code" }, { gate: "zzcanaryvalue" }, { deleted: 0, gate: "unknown" }, { failed: false }, { deleted: "1" }, null, "x"]) {
      assert.equal(d.command({ type: "reconcile_note", summary: bad }).receipt.code, "bad_request", JSON.stringify(bad));
    }
    assert.equal(d.command({ type: "reconcile_note", summary: { deleted: 0 }, extra: 1 }).receipt.code, "bad_request");
    assert.equal(d.command({ type: "status", extra: 1 }).receipt.code, "bad_request");
    assert.equal(dump(storage), before, "refused notes write nothing");
    clock.t += 5 * MIN;
    const n = d.command({ type: "reconcile_note", summary: { seeded: 2, deleted: 1, skipped: 0, seed_refused: 0, gate: "noted", stale_grant: 1 } });
    assert.deepEqual(n, { ok: true, shadow_only: true, noted: true });
    const s2 = d.command({ type: "status" });
    assert.deepEqual(s2.last_reconcile, { at: ISOAT(clock.t), last_success_at: null, summary: { deleted: 1, gate: "noted", seed_refused: 0, seeded: 2, skipped: 0, stale_grant: 1 } });
    assert.deepEqual({ ...s2, last_reconcile: null }, s1, "the note changes nothing else");
    assert.equal(d.command({ type: "reconcile_note", summary: { failed: true } }).ok, true);
    assert.deepEqual(d.command({ type: "status" }).last_reconcile.summary, { failed: true });
    const good = { deleted: 0, seeded: 1, skipped: 0, seed_refused: 0 };
    const success = ISOAT(clock.t);
    for (const summary of [good, { failed: true }, { failed: true }, { ...good, seed_refused: 1 }, { ...good, gate: "refused" }, { ...good, partial: true }, good]) {
      assert.equal(d.command({ type: "reconcile_note", summary }).ok, true);
      const note = d.command({ type: "status" }).last_reconcile;
      assert.equal(note.at, ISOAT(clock.t));
      assert.equal(note.last_success_at, summary === good ? note.at : success);
      clock.t += MIN;
    }
    // the gate after a mirrored Stop
    clock.t += MIN;
    assert.equal(d.command(mirrorCmd(obs({ kind: "stop", stop_at: ISOAT(clock.t - 1000) }, ISOAT(clock.t)))).mirror, "applied");
    const s3 = d.command({ type: "status" });
    assert.deepEqual([s3.gate.stop_active, s3.gate.state, s3.gate.stop_at, s3.live_grants, s3.connections_with_grant], [true, "stopped", ISOAT(clock.t - 1000), 0, 0]);
    // the object still reads and decides as before (the note is not part of any decision)
    assert.equal(d.read(ID).ok, true);
  });
}

// ---------- step 3e-3: the "feature" command (the shadow's own switch, by the admin route) ----------
for (const [name, make] of BACKENDS) {
  test(`[${name}] 6f feature replay verifies the unkeyed request fingerprint`,()=>{
    const storage=make(),clock={t:T0+30*MIN},d=mk(storage,clock);
    assert.ok(d.command(seedCmd("seed",1,[{id:ID,classic:null}])).ok);
    const cmd={type:"feature",request_id:"admin:req-00000001",enabled:true};
    assert.ok(d.command(cmd).ok);
    const rec=JSON.parse(storage._tables().get("receipts").get(cmd.request_id));
    assert.equal(rec.fp,fingerprint(cmd));
    assert.equal(d.command(cmd).replay,true);
    storage.sql.exec(SQL.upsertReceipt,cmd.request_id,clock.t,0,0,null,JSON.stringify({...rec,fp:"0".repeat(32)}));
    const before=dump(storage);
    assert.equal(d.command(cmd).receipt.code,"request_id_reused");
    assert.equal(dump(storage),before);
  });
  test(`[${name}] 3e-3: feature on / off - bound to the current epoch inside the transaction, replayed by request id, off ends live grants (ended, kept), never recreates`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    const F = (enabled, rid, extra = {}) => d.command({ type: "feature", request_id: "admin:" + rid, enabled, ...extra });
    // empty object: stays empty
    assert.equal(F(true, "req-00000001").receipt.code, "not_seeded");
    assert.equal(storage._tables().get("epochs") ? storage._tables().get("epochs").size : 0, 0);
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }]));
    const before = dump(storage);
    for (const bad of [{ type: "feature", request_id: "admin:req-00000001" }, { type: "feature", request_id: "req-00000001", enabled: true }, { type: "feature", request_id: "admin:short", enabled: true },
      { type: "feature", request_id: "admin:req-00000001", enabled: 1 }, { type: "feature", request_id: "admin:req-00000001", enabled: true, expected_epoch: 0 }, { type: "feature", request_id: "mirror:stop:all:1", enabled: false }]) {
      assert.equal(d.command(bad).receipt.code, "bad_request", JSON.stringify(bad));
    }
    assert.equal(dump(storage), before);
    const on = F(true, "req-00000001");
    assert.deepEqual([on.ok, on.receipt.action, on.receipt.feature_enabled, on.receipt.stop_epoch, on.events], [true, "enable_feature", true, 1, 1]);
    const snap = dump(storage);
    clock.t += MIN;
    const rep = F(true, "req-00000001");
    assert.deepEqual([rep.ok, rep.replay, rep.events, JSON.stringify(rep.receipt)], [true, true, 0, JSON.stringify(on.receipt)]);
    assert.equal(F(false, "req-00000001").receipt.code, "request_id_reused");
    assert.equal(F(true, "s1").receipt.code, "bad_request");
    assert.equal(dump(storage), snap, "replay / refusals write nothing");
    assert.equal(F(true, "req-00000002").receipt.code, "already_enabled");
    const row = rowOf(storage, ID);
    const g = d.command({ type: "start", request_id: "g1", id: ID, generation: row.generation, base_rev: row.row_rev, stop_epoch: 1, duration_minutes: 60, patch: { tier: "read-write" } });
    assert.equal(g.receipt.ok, true, JSON.stringify(g));
    const off = F(false, "req-00000003");
    assert.deepEqual([off.ok, off.receipt.action, off.receipt.feature_enabled, off.receipt.stop_epoch, off.receipt.ended], [true, "disable_feature", false, 2, [g.receipt.grant_id]]);
    const gr = grantsOf(storage).find((x) => x.grant_id === g.receipt.grant_id);
    assert.deepEqual([gr.state, gr.reason], ["ended", "feature_disabled"], "ended, not deleted");
    assert.equal(d.command({ type: "start", request_id: "g2", id: ID, generation: row.generation, base_rev: row.row_rev, stop_epoch: 2, duration_minutes: 60, patch: { tier: "read-write" } }).receipt.code, "feature_disabled");
    assert.equal(JSON.stringify(F(false, "req-00000003").receipt), JSON.stringify(off.receipt));
    const on2 = F(true, "req-00000004");
    assert.deepEqual([on2.ok, on2.receipt.stop_epoch], [true, 3]);
    assert.equal(activeOn(storage, ID).length, 0, "switching on again recreates nothing");
    assert.equal(d.command({ type: "status" }).gate.feature_enabled, true);
  });
}

// ---------- step 3f-1: "observe" - a sampled, already-made classic decision is compared; counters + bounded samples only ----------
const OBS_ID3 = "cccccccccccccccc", OBS_CANARY = "zzcanaryvalue";
// the observation record(s), on both backends (the real backend keeps it out of _tables: it is not shadow state)
const obsRows = (storage) => (storage.db ? storage.db.prepare("SELECT id, body FROM observe").all().map((r) => [r.id, r.body]) : [...(storage._tables().get("observe") || new Map())]);
const obsPut = (storage, body) => storage.sql.exec(SQL.upsertKV("observe"), "stats", typeof body === "string" ? body : JSON.stringify(body));
// everything EXCEPT the observation record (every table, every column)
const restOf = (storage) => JSON.stringify([...storage._raw()].filter(([k]) => !k.startsWith("observe/")).sort());
const ZERO = { sampled: 0, compared: 0, matched: 0, mismatched: 0, uncomparable: 0, dropped: 0, baseline_drift: 0, grant_difference: 0, damaged: 0 };
for (const [name, make] of BACKENDS) {
  const world3f = () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    const obs = (extra = {}) => ({ type: "observe", observation: { id: ID, generation: null, kind: "call", tool: "list_files", decision: "allow", reason: "ok", at: new Date(clock.t).toISOString(), ...extra } });
    const deny = (reason, extra = {}) => obs({ decision: "deny", reason, ...extra });
    const counts = () => { const { samples, ...c } = d.command({ type: "status" }).observe; return c; };
    const samples = () => d.command({ type: "status" }).observe.samples;
    // 3f-4: seeded and switched on ten minutes BEFORE the test clock, so that decisions inside the 5-minute window are
    // not older than the gate change (a decision older than the newest gate / grant change is "state_changed")
    const seed = () => { const t = clock.t; clock.t = t - 10 * MIN; d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only", label: "SECRET-LABEL" } }, { id: ID2, classic: null }])); enable(d); clock.t = t; };
    const grant = () => { const row = rowOf(storage, ID); assert.equal(d.command({ type: "start", request_id: "g1", id: ID, generation: row.generation, base_rev: row.row_rev, stop_epoch: 1, duration_minutes: 60, patch: { tier: "read-write" } }).receipt.ok, true); };
    return { storage, clock, d, obs, deny, counts, samples, seed, grant };
  };

  test(`[${name}] 3f-1 observe: an UNSEEDED object counts "uncomparable" and writes nothing but the one counter record; it is still empty for everything else and can be seeded later`, () => {
    const w = world3f();
    const before = restOf(w.storage);
    assert.deepEqual(w.d.command(w.obs()), { ok: true, shadow_only: true, observed: "uncomparable" });
    assert.deepEqual(w.d.command(w.deny("tier_too_low")), { ok: true, shadow_only: true, observed: "uncomparable" });
    assert.equal(restOf(w.storage), before, "no gate, row, grant, receipt, event or sync mark was written");
    assert.equal(obsRows(w.storage).length, 1, "one record");
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 2, uncomparable: 2 });
    assert.deepEqual(w.samples(), [], "uncomparable leaves no sample");
    const st = w.d.command({ type: "status" });
    assert.deepEqual([st.ok, st.seeded, st.rows, st.gate], [true, false, 0, null], "the object is still an empty one");
    assert.equal(w.d.read(ID).available, false);
    w.seed();
    assert.equal(w.d.read(ID).available, true, "the counter record did not make the object look damaged: the seed was accepted");
    assert.deepEqual(w.d.command(w.obs()).observed, "matched");
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 3, uncomparable: 2, compared: 1, matched: 1 });
  });

  test(`[${name}] 3f-1 observe: match, baseline drift, grant difference - compared at the decision's own clock; only the counter record is written; shadow state is never touched`, () => {
    const w = world3f();
    w.seed();
    const before = restOf(w.storage);
    const ok = (c, want) => assert.deepEqual(w.d.command(c), { ok: true, shadow_only: true, observed: want }, JSON.stringify(c.observation));
    // baseline, no grant: classic allowed / refused for a tool reason on a connection that is on in both -> matched
    ok(w.obs(), "matched");
    ok(w.obs({ kind: "list", tool: null }), "matched");
    ok(w.deny("tier_too_low", { tool: "create_or_update_file" }), "matched");
    ok(w.deny("rate_limited"), "matched");
    ok(w.obs({ generation: 1 }), "matched");
    // baseline drift: classic says the connection is off, the seeded copy says on
    ok(w.deny("connection_disabled"), "mismatched");
    ok(w.deny("connection_off", { kind: "wake", tool: null }), "mismatched");
    ok(w.deny("connection_expired", { kind: "files", tool: null }), "mismatched");
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 8, compared: 8, matched: 5, mismatched: 3, baseline_drift: 3 });
    assert.deepEqual(w.samples().map((x) => [x.kind, x.class, x.field, x.classic, x.reason, x.model]), [
      ["call", "baseline_drift", "off_state", "deny", "connection_disabled", "no_grant"],
      ["wake", "baseline_drift", "off_state", "deny", "connection_off", "no_grant"],
      ["files", "baseline_drift", "off_state", "deny", "connection_expired", "no_grant"]]);
    assert.equal(restOf(w.storage), before, "comparing wrote nothing but the counter record");
    // a live SHADOW grant (read-only -> read-write): classic still refuses; that is an EXPECTED difference, counted apart
    w.grant();
    const withGrant = restOf(w.storage);
    ok(w.deny("tier_too_low", { tool: "create_or_update_file" }), "mismatched");
    ok(w.obs(), "matched"); // classic allowed: a raise cannot refuse it
    ok(w.deny("rate_limited"), "matched"); // not a permission refusal: no grant changes it
    ok(w.deny("bad_arguments"), "matched");
    assert.deepEqual(w.samples().at(-1), { at: new Date(w.clock.t).toISOString(), kind: "call", class: "grant_difference", field: "elevated", classic: "deny", reason: "tier_too_low", model: "active" });
    // 3f-4 (review finding 2): a decision made BEFORE the grant started is not classified against the later grant
    // state (it used to be compared as "no grant then" from state that had changed since): uncomparable, state_changed
    assert.deepEqual(w.d.command(w.deny("tier_too_low", { at: new Date(w.clock.t - 2 * MIN).toISOString() })), { ok: true, shadow_only: true, observed: "uncomparable", why: "state_changed" });
    // after the grant ended (61 minutes on) the same refusal matches again
    w.clock.t += 61 * MIN;
    ok(w.deny("tier_too_low"), "matched");
    assert.equal(restOf(w.storage), withGrant, "the grant, its row and the gate are exactly as they were: an observation settles / ends nothing");
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 14, compared: 13, matched: 9, mismatched: 4, uncomparable: 1, baseline_drift: 3, grant_difference: 1 });
    assert.equal(obsRows(w.storage).length, 1);
    // a restart keeps the numbers
    const d2 = mk(w.storage, w.clock);
    assert.deepEqual(d2.command({ type: "status" }).observe.mismatched, 4);
  });

  test(`[${name}] 3f-1 observe: unsynchronized, unknown row, another generation, a stale or future clock, a Stop = "uncomparable" (counter only, no sample)`, () => {
    const w = world3f();
    w.seed();
    // a row whose classic data cannot be compared (expiry false) is unsynchronized
    w.d.command(seedCmd("s2", 2, [{ id: OBS_ID3, classic: { tier: "read-only", expires_at: false } }]));
    assert.equal(w.d.read(OBS_ID3).available, false);
    const before = restOf(w.storage);
    const unc = (c, why) => assert.deepEqual(w.d.command(c), { ok: true, shadow_only: true, observed: "uncomparable" }, why);
    unc(w.obs({ id: OBS_ID3 }), "unsynchronized row");
    unc(w.deny("connection_disabled", { id: OBS_ID3 }), "unsynchronized row, refusal");
    unc(w.obs({ id: "dddddddddddddddd" }), "a connection the shadow has no row for");
    unc(w.obs({ generation: 2 }), "classic decided for another generation");
    unc(w.obs({ at: new Date(w.clock.t - 6 * MIN).toISOString() }), "a decision older than the window");
    unc(w.obs({ at: new Date(w.clock.t + 2 * MIN).toISOString() }), "a decision from the future");
    assert.deepEqual(w.d.command(w.obs({ at: new Date(w.clock.t - 4 * MIN).toISOString() })).observed, "matched", "inside the window");
    // a mirrored Stop: classic switched rows off outside the seeded copy -> nothing is compared while it lasts
    const stopAt = new Date(w.clock.t - MIN).toISOString();
    const o = { kind: "stop", stop_at: stopAt, observed_at: stopAt };
    assert.equal(w.d.command(mirrorCmd(o)).ok, true);
    const stopped = restOf(w.storage);
    unc(w.deny("connection_disabled"), "during a Stop");
    unc(w.obs(), "during a Stop");
    assert.equal(restOf(w.storage), stopped);
    assert.notEqual(stopped, before);
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 9, uncomparable: 8, compared: 1, matched: 1 });
    assert.deepEqual(w.samples(), []);
  });

  test(`[${name}] 3f-1 observe: redaction canary - a refused shape is dropped unwritten; nothing stored or reported carries an id, tool name, label or free text`, () => {
    const w = world3f();
    w.seed(); w.grant();
    const before = restOf(w.storage), rows0 = JSON.stringify(obsRows(w.storage));
    const base = w.obs().observation;
    const bad = [
      { ...base, label: OBS_CANARY }, { ...base, body: OBS_CANARY }, { ...base, headers: { authorization: OBS_CANARY } }, { ...base, arguments: { path: OBS_CANARY } },
      { ...base, reason: OBS_CANARY, decision: "deny" }, { ...base, kind: OBS_CANARY }, { ...base, decision: OBS_CANARY }, { ...base, tool: "has space " + OBS_CANARY }, { ...base, tool: "x".repeat(65) },
      { ...base, tool: 7 }, { ...base, id: OBS_CANARY }, { ...base, id: ID.toUpperCase() }, { ...base, generation: 0 }, { ...base, generation: "1" }, { ...base, generation: 1.5 },
      { ...base, at: OBS_CANARY }, { ...base, at: w.clock.t }, { ...base, at: "2026-12-16" }, { ...base, decision: "allow", reason: "tier_too_low" }, { ...base, decision: "deny", reason: "ok" },
      (({ tool, ...r }) => r)(base), (({ generation, ...r }) => r)(base), null, OBS_CANARY, [base], {},
    ];
    for (const b of bad) assert.deepEqual(w.d.command({ type: "observe", observation: b }), { ok: false, shadow_only: true, receipt: { ok: false, code: "bad_request" } }, JSON.stringify(b));
    assert.equal(w.d.command({ type: "observe", observation: base, extra: OBS_CANARY }).receipt.code, "bad_request");
    assert.equal(w.d.command({ type: "observe" }).receipt.code, "bad_request");
    assert.equal(JSON.stringify(obsRows(w.storage)), rows0, "refused observations write NOTHING");
    assert.equal(restOf(w.storage), before);
    assert.deepEqual(w.counts(), { ...ZERO, dropped: bad.length + 2 }, "they are counted as dropped (in memory until the next write)");
    // valid observations carrying a canary where a bounded field allows text: accepted, but none of it is kept
    assert.equal(w.d.command(w.deny("tier_too_low", { tool: OBS_CANARY })).observed, "mismatched");
    assert.equal(w.d.command(w.deny("connection_disabled", { tool: "SECRET-TOOL" })).observed, "mismatched");
    assert.equal(w.d.command(w.obs({ tool: OBS_CANARY })).observed, "matched");
    const stored = JSON.stringify(obsRows(w.storage)), reported = JSON.stringify(w.d.command({ type: "status" }));
    for (const t of [stored, reported]) assert.doesNotMatch(t, new RegExp(`${OBS_CANARY}|SECRET|${ID}|${ID2}|tg_|list_files|read-only|read-write`), "no id, tool, label, tier or free text");
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 3, compared: 3, matched: 1, mismatched: 2, baseline_drift: 1, grant_difference: 1, dropped: bad.length + 2 }, "the dropped count was carried into the record by the next write");
    const rec = JSON.parse(obsRows(w.storage)[0][1]);
    assert.deepEqual(Object.keys(rec).sort(), ["counts", "day", "day_n", "samples"]);
    assert.equal(rec.counts.dropped, bad.length + 2);
    for (const x of rec.samples) assert.deepEqual(Object.keys(x).sort(), ["at", "class", "classic", "field", "kind", "model", "reason"]);
    assert.equal(restOf(w.storage), before);
  });

  test(`[${name}] 3f-1 observe: bounded - one record, the newest 20 samples, a daily budget (over it = dropped, no write), a damaged record is unavailable and harms nothing else`, async () => {
    const { OBSERVE_SAMPLES_MAX, OBSERVE_DAY_MAX, OBSERVE_COUNTERS } = await import("../src/timed-shadow-do.js");
    assert.deepEqual([OBSERVE_SAMPLES_MAX, OBSERVE_DAY_MAX], [20, 5000]);
    const w = world3f();
    w.seed();
    const before = restOf(w.storage);
    for (let i = 0; i < 55; i++) assert.equal(w.d.command(w.deny("connection_disabled", { at: new Date(w.clock.t - i * 1000).toISOString() })).observed, "mismatched");
    assert.equal(obsRows(w.storage).length, 1, "one record however many observations");
    const s = w.samples();
    assert.equal(s.length, OBSERVE_SAMPLES_MAX);
    assert.deepEqual([s[0].at, s.at(-1).at], [new Date(w.clock.t - 35 * 1000).toISOString(), new Date(w.clock.t - 54 * 1000).toISOString()], "the newest arrivals are kept");
    assert.ok(obsRows(w.storage)[0][1].length < 6000, "the record stays small: " + obsRows(w.storage)[0][1].length);
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 55, compared: 55, mismatched: 55, baseline_drift: 55 });
    // the daily budget: the record says today's budget is used up -> dropped, not written
    const rec = JSON.parse(obsRows(w.storage)[0][1]);
    obsPut(w.storage, { ...rec, day_n: OBSERVE_DAY_MAX });
    const full = JSON.stringify(obsRows(w.storage));
    for (let i = 0; i < 7; i++) assert.deepEqual(w.d.command(w.obs()), { ok: true, shadow_only: true, observed: "dropped" });
    assert.equal(JSON.stringify(obsRows(w.storage)), full, "over the budget nothing is written");
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 55, compared: 55, mismatched: 55, baseline_drift: 55, dropped: 7 });
    // the next UTC day: taken again, and the dropped count is carried into the record
    w.clock.t += DAY;
    assert.equal(w.d.command(w.obs()).observed, "matched");
    const rec2 = JSON.parse(obsRows(w.storage)[0][1]);
    assert.deepEqual([rec2.day_n, rec2.counts.dropped, rec2.counts.sampled], [1, 7, 56]);
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 56, compared: 56, matched: 1, mismatched: 55, baseline_drift: 55, dropped: 7 });
    // counters saturate, they never overflow or go fractional
    obsPut(w.storage, { ...rec2, counts: Object.fromEntries(OBSERVE_COUNTERS.map((k) => [k, 1e15])) });
    assert.equal(w.d.command(w.obs()).observed, "matched");
    assert.ok(Object.values(w.counts()).every((n) => n === 1e15));
    // a damaged record: observe and its numbers are unavailable; the shadow itself is untouched and works
    for (const junk of ["not json", "{}", JSON.stringify({ ...rec2, extra: 1 }), JSON.stringify({ ...rec2, counts: { ...rec2.counts, sampled: -1 } }), JSON.stringify({ ...rec2, day_n: OBSERVE_DAY_MAX + 1 }),
      JSON.stringify({ ...rec2, samples: [{ ...rec2.samples[0], reason: OBS_CANARY }] }), JSON.stringify({ ...rec2, samples: [{ ...rec2.samples[0], id: ID }] }), JSON.stringify({ ...rec2, samples: Array.from({ length: 21 }, () => rec2.samples[0]) })]) {
      obsPut(w.storage, junk);
      const kept = JSON.stringify(obsRows(w.storage));
      assert.deepEqual(w.d.command(w.obs()), { ok: false, available: false, shadow_only: true, reason: "unavailable", detail: junk === "not json" ? "bad_json" : "bad_record" }, junk.slice(0, 60));
      assert.equal(JSON.stringify(obsRows(w.storage)), kept, "never written over");
      const st = w.d.command({ type: "status" });
      assert.deepEqual([st.ok, st.seeded, st.observe], [true, true, null]);
      assert.equal(w.d.read(ID).available, true);
    }
    assert.equal(restOf(w.storage), before, "after all of it the shadow state is byte-identical");
  });

  test(`[${name}] 3f-1 observe: a storage failure is "unavailable" (never a throw); the statements used are declared`, () => {
    const w = world3f();
    w.seed();
    const exec = w.storage.sql.exec.bind(w.storage.sql);
    const seen = new Set();
    w.storage.sql.exec = (q, ...a) => { seen.add(q); return exec(q, ...a); };
    assert.equal(w.d.command(w.obs()).observed, "matched");
    w.d.command({ type: "status" });
    for (const q of seen) assert.ok(ALL_STATEMENTS.includes(q), q);
    assert.ok(seen.has(SQL.upsertKV("observe")) && seen.has(SQL.byId("observe")));
    assert.equal([...seen].filter((q) => /^(INSERT|UPDATE|DELETE)/.test(q)).length, 1, "exactly one writing statement: the counter record");
    w.storage.sql.exec = (q, ...a) => { if (q === SQL.upsertKV("observe")) throw new Error("quota exceeded " + OBS_CANARY); return exec(q, ...a); };
    assert.deepEqual(w.d.command(w.obs()), { ok: false, available: false, shadow_only: true, reason: "unavailable", detail: "storage_error" });
    w.storage.sql.exec = exec;
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 1, compared: 1, matched: 1 }, "the failed write counted nothing");
  });
}

// ---------- step 3f-2 (bridge answer 4): a row synchronized AFTER the decision's clock = "uncomparable" (row_changed), never a false baseline_drift ----------
import { OBSERVE_UNCOMPARABLE, OBSERVE_CLASSES } from "../src/timed-shadow-do.js";
for (const [name, make] of BACKENDS) {
  test(`[${name}] 3f-2 observe (Q4): a classic edit that reached the shadow between the decision and the comparison is "uncomparable" (why: row_changed) - counter only, no sample, nothing else written; a decision at or after the sync is compared as before`, () => {
    const storage = make(), clock = { t: T0 + 30 * MIN };
    const d = mk(storage, clock);
    const at = (min) => new Date(T0 + min * MIN).toISOString();
    const obs = (extra = {}) => ({ type: "observe", observation: { id: ID, generation: null, kind: "call", tool: "list_files", decision: "allow", reason: "ok", at: at(30), ...extra } });
    const status = () => d.command({ type: "status" }).observe;
    assert.deepEqual([...OBSERVE_UNCOMPARABLE], ["row_changed", "bad_grant", "state_changed", "not_grantable"], "the closed list (3f-4 added two, 3f-5 one)");
    assert.ok(!OBSERVE_CLASSES.includes("row_changed"), "not a difference class: it is never a mismatch");
    // minute 1: the connection is seeded ON (3f-4: the feature switch is set at minute 20, before every decision below)
    clock.t = T0 + 20 * MIN;
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }]));
    enable(d);
    clock.t = T0 + 30 * MIN;
    assert.equal(rowOf(storage, ID).profile.enabled, true);
    assert.deepEqual(d.command(obs()), { ok: true, shadow_only: true, observed: "matched" });
    // minute 27: classic ALLOWED a call (the connection was on). Minute 28: an admin switched it off. Minute 29: the
    // reconcile seeded that edit. Minute 30: the sampled observation of minute 27 arrives.
    d.command(seedCmd("s2", 29, [{ id: ID, classic: { tier: "read-only", enabled: false } }]));
    assert.equal(rowOf(storage, ID).profile.enabled, false, "the edit reached the shadow copy");
    assert.equal(d.read(ID).available, true, "the row itself is synchronized");
    const before = restOf(storage);
    assert.deepEqual(d.command(obs({ at: at(27) })), { ok: true, shadow_only: true, observed: "uncomparable", why: "row_changed" }, "was a false baseline_drift before 3f-2");
    assert.deepEqual(d.command(obs({ at: at(28), decision: "deny", reason: "tier_too_low" })), { ok: true, shadow_only: true, observed: "uncomparable", why: "row_changed" });
    assert.deepEqual(d.command(obs({ at: at(28), kind: "wake", tool: null })), { ok: true, shadow_only: true, observed: "uncomparable", why: "row_changed" });
    assert.deepEqual(status().samples, [], "no sample");
    // a decision made at the sync instant or later is compared as before: a real disagreement is still drift ...
    assert.deepEqual(d.command(obs({ at: at(29) })), { ok: true, shadow_only: true, observed: "mismatched" });
    // ... and agreement still matches
    assert.deepEqual(d.command(obs({ at: at(30), decision: "deny", reason: "connection_disabled" })), { ok: true, shadow_only: true, observed: "matched" });
    const { samples, ...counts } = status();
    assert.deepEqual(counts, { ...ZERO, sampled: 6, compared: 3, matched: 2, mismatched: 1, uncomparable: 3, baseline_drift: 1 });
    assert.deepEqual(samples.map((x) => [x.at, x.class, x.field, x.classic, x.reason]), [[at(29), "baseline_drift", "off_state", "allow", "ok"]]);
    assert.equal(restOf(storage), before, "nothing but the counter record was written");
    assert.equal(obsRows(storage).length, 1);
    assert.ok(!JSON.stringify(obsRows(storage)).includes("row_changed"), "the reason is in the reply only; the record keeps the count");
    // other uncomparable cases carry no reason (unchanged)
    assert.deepEqual(d.command(obs({ id: "dddddddddddddddd" })), { ok: true, shadow_only: true, observed: "uncomparable" });
  });
}

// ---------- step 3f-4 (review #453 findings 2 + 3): never classified against LATER state, never against a damaged grant ----------
import { CHANGE_GATE, changeKey, grantIntegrity } from "../src/timed-shadow-do.js";
for (const [name, make] of BACKENDS) {
  const world3f4 = () => {
    const storage = make(), clock = { t: T0 + 20 * MIN };
    const d = mk(storage, clock);
    const at = (min) => new Date(T0 + min * MIN).toISOString();
    const go = (min) => { clock.t = T0 + min * MIN; };
    const obs = (extra = {}) => ({ type: "observe", observation: { id: ID, generation: null, kind: "call", tool: "list_files", decision: "allow", reason: "ok", at: new Date(clock.t).toISOString(), ...extra } });
    const deny = (reason, extra = {}) => obs({ decision: "deny", reason, ...extra });
    const see = (c) => d.command(c);
    const status = () => d.command({ type: "status" }).observe;
    d.command(seedCmd("s1", 1, [{ id: ID, classic: { tier: "read-only" } }, { id: ID2, classic: { tier: "read-only" } }]));
    enable(d); // minute 20: the gate's last change before the tests
    const grant = (rid = "g1") => { const row = rowOf(storage, ID); const r = d.command({ type: "start", request_id: rid, id: ID, generation: row.generation, base_rev: row.row_rev, stop_epoch: gateOf(storage).stop_epoch, duration_minutes: 60, patch: { tier: "read-write" } }); assert.equal(r.receipt.ok, true); return r.receipt.grant_id; };
    return { storage, clock, d, at, go, obs, deny, see, status, grant };
  };
  const UNC = (why) => ({ ok: true, shadow_only: true, observed: "uncomparable", ...(why ? { why } : {}) });
  const SEEN = (observed) => ({ ok: true, shadow_only: true, observed });

  test(`[${name}] 3f-4 finding 2: a grant ended one minute AFTER the decision - the same observation is "grant_difference" when delivered before the end and "uncomparable" (state_changed) after it, never "matched"`, () => {
    for (const order of ["before the end", "after the end"]) {
      const w = world3f4();
      w.go(30); const gid = w.grant();
      // minute 40: classic refused a write (tier_too_low) while the shadow grant was live
      const decision = w.deny("tier_too_low", { tool: "create_or_update_file", at: w.at(40) });
      if (order === "before the end") { w.go(40.5); assert.deepEqual(w.see(decision), SEEN("mismatched"), order); assert.equal(w.status().samples.at(-1).class, "grant_difference"); }
      // minute 41: the owner ends the grant
      w.go(41);
      assert.equal(w.d.command({ type: "end", request_id: "e1", id: ID, generation: 1, grant_id: gid, grant_rev: 1 }).ok, true);
      assert.equal(activeOn(w.storage, ID).length, 0);
      assert.deepEqual(syncOf(w.storage, changeKey(ID)), { at: w.at(41) }, "the change mark was written with the end");
      const before = restOf(w.storage), samples = w.status().samples.length;
      w.go(42);
      assert.deepEqual(w.see(decision), UNC("state_changed"), order + ": was 'matched' before 3f-4");
      assert.deepEqual(w.see(w.obs({ at: w.at(40) })), UNC("state_changed"), "any decision older than the end");
      assert.deepEqual(w.see(w.deny("connection_disabled", { at: w.at(40.9) })), UNC("state_changed"), "also a would-be baseline drift");
      // a decision made AT the end instant or later is compared against the state it saw
      assert.deepEqual(w.see(w.deny("tier_too_low", { at: w.at(41) })), SEEN("matched"));
      assert.deepEqual(w.see(w.deny("tier_too_low")), SEEN("matched"));
      // another connection is not affected by this connection's grant
      assert.deepEqual(w.see(w.obs({ id: ID2, at: w.at(40) })), SEEN("matched"));
      assert.equal(w.status().samples.length, samples, "uncomparable leaves no sample");
      assert.equal(restOf(w.storage), before, "comparing wrote nothing but the counter record");
      assert.equal(obsRows(w.storage).length, 1, "the observe table holds the one stats record (the change marks are not in it)");
      assert.doesNotMatch(JSON.stringify(obsRows(w.storage)), new RegExp(`${ID}|chg:|state_changed`));
    }
  });

  test(`[${name}] 3f-4 finding 2: a decision made before the grant started, and one made before a cutoff that was recorded later, are "uncomparable" (state_changed)`, () => {
    const w = world3f4();
    w.go(30); w.grant();
    assert.deepEqual(syncOf(w.storage, changeKey(ID)), { at: w.at(30) }, "start = a grant change of this connection");
    w.go(31);
    assert.deepEqual(w.see(w.deny("tier_too_low", { at: w.at(29) })), UNC("state_changed"), "before the start");
    assert.deepEqual(w.see(w.deny("tier_too_low", { at: w.at(30) })), SEEN("mismatched"), "at the start instant: the grant was live");
    // the cutoff passes at minute 90 without anything recorded: decisions after it still compare (ended, not elevated)
    w.go(91);
    assert.deepEqual(w.see(w.deny("tier_too_low", { at: w.at(90.5) })), SEEN("matched"));
    assert.deepEqual(w.see(w.deny("tier_too_low", { at: w.at(89) })), SEEN("mismatched"), "before the cutoff the grant was live, and nothing has changed since");
  });

  test(`[${name}] 3f-4 finding 2: a /wake refusal made during a Stop is "uncomparable" in both delivery orders - during the Stop, and (state_changed) after the Resume; never baseline_drift`, () => {
    const w = world3f4();
    const mirror = (o) => { const r = w.d.command({ type: "mirror", request_id: mirrorRid(o), observation: o }); assert.equal(r.ok, true, JSON.stringify(r)); return r; };
    w.go(30);
    mirror({ kind: "stop", stop_at: w.at(30), observed_at: w.at(30) });
    // minute 31: classic refused /wake because of the Stop
    const refusal = w.deny("connection_off", { kind: "wake", tool: null, at: w.at(31) });
    w.go(32);
    assert.deepEqual(w.see(refusal), UNC(), "delivered during the Stop");
    w.go(33);
    mirror({ kind: "resume", stop_at: w.at(30), observed_at: w.at(33) });
    assert.equal(gateOf(w.storage).stop_active, false);
    const before = restOf(w.storage);
    w.go(34);
    assert.deepEqual(w.see(refusal), UNC("state_changed"), "delivered after the Resume: was baseline_drift before 3f-4");
    assert.deepEqual(w.see(w.obs({ at: w.at(32.9) })), UNC("state_changed"));
    // a decision made before the Stop (minute 29.5) is older than the Stop: not compared either
    assert.deepEqual(w.see(w.obs({ at: w.at(29.5) })), UNC("state_changed"));
    // from the Resume on, decisions are compared again
    assert.deepEqual(w.see(w.obs({ at: w.at(33) })), SEEN("matched"));
    assert.deepEqual(w.see(w.deny("connection_off", { kind: "wake", tool: null })), SEEN("mismatched"), "a real disagreement after the Resume is still drift");
    assert.deepEqual(w.status().samples.map((x) => x.at), [w.at(34)], "only the real one left a sample");
    assert.equal(restOf(w.storage), before);
  });

  test(`[${name}] 3f-4 finding 2: the feature switch / a gate epoch move after the decision = "uncomparable" (state_changed); the mark is written with the change and only moves forward; a damaged mark is never "no change"`, () => {
    const w = world3f4();
    assert.deepEqual(syncOf(w.storage, CHANGE_GATE), { at: w.at(20) }, "written by the switch-on of minute 20");
    assert.equal(syncOf(w.storage, changeKey(ID)), null, "no grant change yet: no connection mark");
    w.go(30);
    assert.deepEqual(w.see(w.obs({ at: w.at(26) })), SEEN("matched"), "control: nothing changed since minute 20");
    w.go(32);
    const epoch = gateOf(w.storage).stop_epoch;
    const off = w.d.command({ type: "feature", request_id: "admin:feature-off-1", enabled: false });
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(gateOf(w.storage).feature_enabled, false);
    assert.equal(gateOf(w.storage).stop_epoch, epoch + 1);
    assert.deepEqual(syncOf(w.storage, CHANGE_GATE), { at: w.at(32) });
    w.go(33);
    assert.deepEqual(w.see(w.obs({ at: w.at(31) })), UNC("state_changed"));
    assert.deepEqual(w.see(w.obs({ at: w.at(32) })), SEEN("matched"), "at the change instant or later: compared");
    const prior=w.status();
    // a damaged change mark: nothing is compared (and nothing is written over)
    for (const junk of ["not json", "{}", JSON.stringify({ at: "soon" }), JSON.stringify({ at: w.at(1), extra: 1 }), "[]"]) {
      for (const key of [CHANGE_GATE, changeKey(ID)]) {
        const kept = w.storage._tables().get("sync").get(key);
        w.storage.sql.exec(SQL.upsertKV("sync"), key, junk);
        assert.deepEqual(w.see(w.obs()), SEEN("damaged"), key + " " + junk);
        if (kept === undefined) w.storage._drop("sync", key); else w.storage.sql.exec(SQL.upsertKV("sync"), key, kept);
      }
    }
    assert.equal(w.status().damaged,prior.damaged+10);
    assert.equal(w.status().uncomparable,prior.uncomparable);
    assert.equal(w.status().compared,prior.compared);
    assert.deepEqual(w.see(w.obs()), SEEN("matched"));
    assert.deepEqual(w.status().samples, []);
  });

  test(`[${name}] 3f-4 finding 3: a stored grant with damaged terms is "uncomparable" (bad_grant) before its start, while live and after its cutoff - exactly where read() says terms_mismatch; never "matched"`, () => {
    assert.equal(typeof grantIntegrity, "function", "the one shared at-issuance check");
    for (const [what, tamper] of [["other hash", (g) => { g.terms_hash = "0".repeat(32); }], ["other patch", (g) => { g.patch = { tier: "full" }; }]]) {
      const w = world3f4();
      w.go(30); const gid = w.grant();
      // control (undamaged): after the cutoff the refusal matches
      w.go(31);
      assert.deepEqual(w.see(w.deny("tier_too_low")), SEEN("mismatched"), what + ": control, live grant");
      const g = JSON.parse(w.storage._tables().get("grants").get(gid)); tamper(g);
      w.storage.sql.exec(SQL.upsertGrant, gid, g.connection_id, g.state, null, JSON.stringify(g));
      const before = restOf(w.storage), n = w.status().samples.length;
      // minute 31: a decision made BEFORE the grant's start (admit alone says "not started" and hides the damage)
      assert.equal(w.d.read(ID).detail, "terms_mismatch", what);
      assert.deepEqual(w.see(w.deny("tier_too_low", { at: w.at(29) })), UNC("bad_grant"), what + ": before start");
      assert.deepEqual(w.see(w.obs({ at: w.at(29) })), UNC("bad_grant"), what + ": before start, allowed");
      // while live
      assert.deepEqual(w.see(w.deny("tier_too_low")), UNC("bad_grant"), what + ": live");
      // after the cutoff (minute 90): admit alone says "ended" and hides the damage - it used to be "matched"
      for (const min of [90, 91, 600]) {
        w.go(min);
        assert.equal(w.d.read(ID).detail, "terms_mismatch", what + " @" + min);
        assert.deepEqual(w.see(w.deny("tier_too_low")), UNC("bad_grant"), what + ": after cutoff @" + min);
        assert.deepEqual(w.see(w.obs()), UNC("bad_grant"), what + ": after cutoff @" + min + ", allowed");
        assert.deepEqual(w.see(w.deny("connection_disabled")), UNC("bad_grant"), what + ": no drift sample either");
      }
      assert.equal(w.status().samples.length, n, "no sample");
      assert.equal(w.status().matched, 0, "never matched");
      assert.equal(restOf(w.storage), before, "nothing but the counter record was written");
      // the other connection (no grant) still compares
      assert.deepEqual(w.see(w.obs({ id: ID2 })), SEEN("matched"));
    }
  });
}

// ---------- step 3f-5 (review #453 finding 4): baseline first; refusals no grant can change; class totals ----------
import { OBSERVE_NOT_GRANTABLE, OBSERVE_COUNTERS as COUNTERS_NOW, OBSERVE_COUNTERS_V1 } from "../src/timed-shadow-do.js";
for (const [name, make] of BACKENDS) {
  const world3f5 = (classic = { tier: "read-only" }) => {
    const storage = make(), clock = { t: T0 + 20 * MIN };
    const d = mk(storage, clock);
    const at = (min) => new Date(T0 + min * MIN).toISOString();
    const go = (min) => { clock.t = T0 + min * MIN; };
    const obs = (extra = {}) => ({ type: "observe", observation: { id: ID, generation: null, kind: "call", tool: "list_files", decision: "allow", reason: "ok", at: new Date(clock.t).toISOString(), ...extra } });
    const deny = (reason, extra = {}) => obs({ decision: "deny", reason, ...extra });
    const see = (c) => d.command(c);
    const status = () => d.command({ type: "status" }).observe;
    const counts = () => { const { samples, ...c } = status(); return c; };
    d.command(seedCmd("s1", 1, [{ id: ID, classic }]));
    enable(d);
    const grant = (patch) => { const row = rowOf(storage, ID); const r = d.command({ type: "start", request_id: "g1", id: ID, generation: row.generation, base_rev: row.row_rev, stop_epoch: gateOf(storage).stop_epoch, duration_minutes: 60, patch }); assert.equal(r.receipt.ok, true, JSON.stringify(r.receipt)); };
    return { storage, clock, d, at, go, obs, deny, see, status, counts, grant };
  };
  const SEEN5 = (observed, why) => ({ ok: true, shadow_only: true, observed, ...(why ? { why } : {}) });

  test(`[${name}] 3f-5 finding 4: the baseline is compared FIRST - classic ON against a seeded base that has expired is baseline_drift even while a grant extends the expiry (it used to be "matched")`, () => {
    const w = world3f5({ tier: "read-only", expires_at: new Date(T0 + 40 * MIN).toISOString() });
    w.go(30); w.grant({ expires_at: w.at(80) });
    w.go(35);
    assert.deepEqual(w.see(w.obs()), SEEN5("matched"), "control: base and classic on");
    // minute 45: the seeded base expired at minute 40; the grant keeps the MODEL on until minute 80
    w.go(45);
    assert.equal(w.d.read(ID).decision.elevated, true, "the grant is live");
    assert.deepEqual(w.see(w.obs()), SEEN5("mismatched"), "classic allowed, the base is expired");
    assert.deepEqual(w.status().samples.at(-1), { at: w.at(45), kind: "call", class: "baseline_drift", field: "off_state", classic: "allow", reason: "ok", model: "active" });
    assert.deepEqual(w.see(w.deny("tier_too_low")), SEEN5("mismatched"), "classic refused for a tool reason = it saw the connection on");
    assert.equal(w.status().samples.at(-1).class, "baseline_drift");
    // classic says expired, the base says expired: the baseline agrees; the grant is what differs
    assert.deepEqual(w.see(w.deny("connection_expired")), SEEN5("mismatched"));
    assert.deepEqual(w.status().samples.at(-1), { at: w.at(45), kind: "call", class: "grant_difference", field: "elevated", classic: "deny", reason: "connection_expired", model: "active" });
    // a refusal no grant can change, on a base that is off: nothing can be told
    assert.deepEqual(w.see(w.deny("rate_limited")), SEEN5("uncomparable", "not_grantable"));
    assert.deepEqual(w.counts(), { ...ZERO, sampled: 5, compared: 4, matched: 1, mismatched: 3, uncomparable: 1, baseline_drift: 2, grant_difference: 1 });
  });

  test(`[${name}] 3f-5 finding 4: a refusal no grant can change (full_app_off, rate_limited, bad_arguments, code_locked, user_signin_off, other) is never grant_difference - matched when the base is on, uncomparable (not_grantable) when it is off`, () => {
    assert.deepEqual([...OBSERVE_NOT_GRANTABLE], ["rate_limited", "bad_arguments", "code_locked", "full_app_off", "user_signin_off", "other"]);
    assert.deepEqual([...OBSERVE_UNCOMPARABLE], ["row_changed", "bad_grant", "state_changed", "not_grantable"]);
    const w = world3f5();
    w.go(30); w.grant({ tier: "read-write" }); // a tier-only grant
    w.go(31);
    const before = restOf(w.storage);
    for (const reason of OBSERVE_NOT_GRANTABLE) assert.deepEqual(w.see(w.deny(reason, { tool: "full_app" })), SEEN5("matched"), reason + " (was grant_difference for full_app_off)");
    assert.deepEqual(w.status().samples, [], "no difference sample");
    // a permission refusal under the same grant is still the expected difference
    for (const reason of ["tier_too_low", "tool_not_allowed", "full_app_not_allowed"]) assert.deepEqual(w.see(w.deny(reason)), SEEN5("mismatched"), reason);
    assert.ok(w.status().samples.every((x) => x.class === "grant_difference"));
    // the base switched off (seeded at minute 32): such a refusal is not comparable, and never a difference
    w.go(32);
    w.d.command(seedCmd("s2", 32, [{ id: ID, classic: { tier: "read-only", enabled: false } }]));
    w.go(33);
    for (const reason of OBSERVE_NOT_GRANTABLE) assert.deepEqual(w.see(w.deny(reason)), SEEN5("uncomparable", "not_grantable"), reason);
    const c = w.counts();
    assert.deepEqual(c, { ...ZERO, sampled: 15, compared: 9, matched: 6, mismatched: 3, uncomparable: 6, grant_difference: 3 });
    assert.equal(c.mismatched, c.baseline_drift + c.grant_difference, "mismatched = the sum of the classes");
    assert.equal(c.compared, c.matched + c.mismatched);
    assert.notEqual(restOf(w.storage), before); // the seed
  });

  test(`[${name}] 3f-5: class totals - mismatched = baseline_drift + grant_difference; a record in the older shape (no class totals) is read with both = 0 and rewritten in the new shape; a half-new shape is damage`, () => {
    assert.deepEqual([...COUNTERS_NOW], [...OBSERVE_COUNTERS_V1, "baseline_drift", "grant_difference", "damaged"]);
    const w = world3f5();
    w.go(30);
    const sample = { at: w.at(25), kind: "call", class: "baseline_drift", field: "off_state", classic: "deny", reason: "connection_disabled", model: "no_grant" };
    const old = { counts: { sampled: 9, compared: 6, matched: 4, mismatched: 2, uncomparable: 3, dropped: 1 }, day: new Date(w.clock.t).toISOString().slice(0, 10), day_n: 9, samples: [sample] };
    obsPut(w.storage, old);
    assert.deepEqual(w.status(), { ...old.counts, baseline_drift: 0, grant_difference: 0, damaged: 0, samples: [sample] }, "decoded: the missing totals are 0");
    assert.equal(obsRows(w.storage)[0][1], JSON.stringify(old), "reading rewrites nothing");
    obsPut(w.storage,{...old,counts:{...old.counts,baseline_drift:0,grant_difference:0}});
    assert.equal(w.status().damaged,0);
    assert.deepEqual(w.see(w.deny("connection_disabled")), SEEN5("mismatched"));
    w.grant({ tier: "read-write" });
    assert.deepEqual(w.see(w.deny("tier_too_low")), SEEN5("mismatched"));
    assert.deepEqual(w.see(w.obs()), SEEN5("matched"));
    const rec = JSON.parse(obsRows(w.storage)[0][1]);
    assert.deepEqual(Object.keys(rec.counts).sort(), [...COUNTERS_NOW].sort(), "written in the new shape");
    assert.deepEqual(rec.counts, { sampled: 12, compared: 9, matched: 5, mismatched: 4, uncomparable: 3, dropped: 1, baseline_drift: 1, grant_difference: 1, damaged: 0 });
    assert.equal(rec.day_n, 12);
    assert.equal(rec.counts.mismatched - old.counts.mismatched, rec.counts.baseline_drift + rec.counts.grant_difference, "everything counted since the new shape adds up");
    // one new key without the other, or a bad value in a new key: damaged, never guessed
    for (const counts of [{ ...old.counts, baseline_drift: 0 }, { ...old.counts, grant_difference: 0 }, { ...rec.counts, baseline_drift: -1 }, { ...rec.counts, grant_difference: 1.5 }, { ...rec.counts, other: 0 }]) {
      obsPut(w.storage, { ...rec, counts });
      assert.deepEqual(w.see(w.obs()), { ok: false, available: false, shadow_only: true, reason: "unavailable", detail: "bad_record" }, JSON.stringify(counts));
      assert.equal(w.d.command({ type: "status" }).observe, null);
    }
  });
}
