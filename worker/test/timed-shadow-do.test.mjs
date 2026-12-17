// Timed access step 3b-1: the TimedShadow SQLite Durable Object (not bound yet).
// Runs against an in-memory SQL shim that accepts ONLY the statements the object uses (anything else throws), and,
// when this Node has node:sqlite, the same scenarios against a real SQLite database.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { TimedShadow, TABLES, SQL } from "../src/timed-shadow-do.js";
import { emptyState, rowFrom, applyTimed } from "../src/timed-access.js";
import { normalizeProfile } from "../src/profiles.js";

const ID = "aaaaaaaaaaaaaaaa", ID2 = "bbbbbbbbbbbbbbbb";
const T0 = Date.parse("2026-12-16T09:00:00.000Z"), MIN = 60000;

// ---------- in-memory shim of ctx.storage (sql.exec + transactionSync) ----------
function shimStorage() {
  let tables = new Map();
  const log = [];
  const re = {
    create: /^CREATE TABLE IF NOT EXISTS (\w+) \(id TEXT PRIMARY KEY, body TEXT NOT NULL\)$/,
    all: /^SELECT id, body FROM (\w+)$/,
    upsert: /^INSERT INTO (\w+) \(id, body\) VALUES \(\?, \?\) ON CONFLICT\(id\) DO UPDATE SET body = excluded\.body$/,
    insert: /^INSERT INTO (\w+) \(id, body\) VALUES \(\?, \?\)$/,
    remove: /^DELETE FROM (\w+) WHERE id = \?$/,
  };
  const tbl = (t) => { if (!tables.has(t)) throw new Error("no such table: " + t); return tables.get(t); };
  const cursor = (rows) => ({ toArray: () => rows, one: () => rows[0] });
  const sql = {
    exec(q, ...args) {
      log.push(q);
      let m;
      if ((m = re.create.exec(q))) { if (!tables.has(m[1])) tables.set(m[1], new Map()); return cursor([]); }
      if ((m = re.all.exec(q))) return cursor([...tbl(m[1])].map(([id, body]) => ({ id, body })));
      if ((m = re.upsert.exec(q))) { if (typeof args[1] !== "string") throw new Error("NOT NULL"); tbl(m[1]).set(args[0], args[1]); return cursor([]); }
      if ((m = re.insert.exec(q))) { const t = tbl(m[1]); if (t.has(args[0])) throw new Error("UNIQUE constraint failed: " + m[1] + ".id"); t.set(args[0], args[1]); return cursor([]); }
      if ((m = re.remove.exec(q))) { tbl(m[1]).delete(args[0]); return cursor([]); }
      throw new Error("shim: unsupported SQL: " + q);
    },
  };
  return {
    sql, log,
    transactionSync(fn) {
      const snap = new Map([...tables].map(([k, v]) => [k, new Map(v)]));
      try { return fn(); } catch (e) { tables = snap; throw e; }
    },
    _tables: () => tables,
  };
}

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
    _tables: () => new Map(TABLES.map((t) => [t, new Map(db.prepare(`SELECT id, body FROM ${t}`).all().map((r) => [r.id, r.body]))])),
  };
}

const BACKENDS = [["shim", shimStorage], ...(DatabaseSync ? [["node:sqlite", realStorage]] : [])];
// write a whole model state into the tables (the layout the object uses) - stands in for 3c's seeding
function writeState(storage, state) {
  const { rows, grants, receipts, ...gate } = state;
  for (const t of TABLES) storage.sql.exec(SQL.create(t));
  for (const [id, r] of Object.entries(rows)) storage.sql.exec(SQL.upsert("rows"), id, JSON.stringify(r));
  for (const [id, g] of Object.entries(grants)) storage.sql.exec(SQL.upsert("grants"), id, JSON.stringify(g));
  for (const [id, r] of Object.entries(receipts)) storage.sql.exec(SQL.upsert("receipts"), id, JSON.stringify(r));
  storage.sql.exec(SQL.upsert("epochs"), "gate", JSON.stringify(gate));
}
const world = () => {
  const s = emptyState({ feature_enabled: true });
  s.rows[ID] = rowFrom(normalizeProfile({ tier: "read-only", repos: ["team/docs"] }));
  s.rows[ID2] = rowFrom(normalizeProfile({ tier: "read-only" }));
  return s;
};
const start = (extra = {}) => ({ type: "start", request_id: "r-start", id: ID, generation: 1, base_rev: 1, stop_epoch: 0, duration_minutes: 60, patch: { tier: "read-write" }, ...extra });
const dump = (storage) => JSON.stringify([...storage._tables()].map(([t, m]) => [t, [...m].sort()]).sort());
const mk = (storage, clock) => new TimedShadow({ storage }, {}, { now: () => clock.t });

for (const [name, make] of BACKENDS) {
  test(`[${name}] fresh object: empty state, no row -> not available (never a grant); no public fetch surface`, async () => {
    const storage = make(), clock = { t: T0 };
    const d = mk(storage, clock);
    const r = d.read(ID);
    assert.equal(r.available, false); assert.equal(r.shadow_only, true); assert.equal(r.reason, "no_row");
    assert.equal((await d.fetch(new Request("https://x/any"))).status, 404);
    // a command on the fresh state is refused by the reducer (no row); still nothing that could elevate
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
    assert.equal(r.available, true);
    assert.deepEqual(r.row, { connection_id: ID, generation: 1, policy_rev: 1, row_rev: 1, stored: true });
    assert.equal(r.grant.grant_id, c.receipt.grant_id); assert.equal(r.grant.grant_rev, 1); assert.equal(r.grant.generation, 1);
    assert.deepEqual(r.gate, { stop_epoch: 0, stop_active: false, feature_enabled: true });
    assert.deepEqual(r.decision, { elevated: true, reason: "active" });
    assert.equal(JSON.stringify(r).includes("read-write"), false, "no profile to act on is returned");
    // the stored event is the reducer's, under its own unique id
    assert.equal(storage._tables().get("events").size, 1);
    assert.ok(storage._tables().get("events").has("grant-started:" + c.receipt.grant_id));
    // at the deadline the shadow decision is base again
    clock.t = T0 + 60 * MIN;
    assert.deepEqual(d.read(ID).decision.elevated, false);
  });

  test(`[${name}] restart: a new object on the same storage sees the committed state; same request id = same receipt, no new writes`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const first = mk(storage, clock).command(start());
    const before = dump(storage);
    const d2 = mk(storage, clock); // restart (new instance, same database)
    const exec = storage.sql.exec.bind(storage.sql);
    const writes = [];
    storage.sql.exec = (q, ...a) => { if (!/^(SELECT|CREATE)/.test(q)) writes.push(q); return exec(q, ...a); };
    const again = d2.command(start());
    storage.sql.exec = exec;
    assert.deepEqual(writes, [], "an idempotent retry issues no write statement at all");
    assert.deepEqual(again.receipt, first.receipt, "duplicate request id: the recorded receipt");
    assert.equal(again.events, 0);
    assert.equal(dump(storage), before, "nothing written by the retry");
    // the same request id with a different body is refused, nothing written
    const reused = d2.command(start({ duration_minutes: 30 }));
    assert.equal(reused.receipt.code, "request_id_reused");
    assert.equal(dump(storage), before);
    clock.t = T0 + MIN;
    assert.equal(d2.read(ID).decision.elevated, true);
  });

  test(`[${name}] rollback: a throw inside the command (duplicate event id) leaves NOTHING of it in storage`, () => {
    const storage = make(), clock = { t: T0 };
    writeState(storage, world());
    const d = mk(storage, clock);
    // pre-existing event with the id the next Start will emit -> the insert fails after rows/grants/receipts were written
    const g = applyTimed(world(), start(), { now: T0 });
    storage.sql.exec(SQL.insert("events"), g.events[0].event_id, "{}");
    const before = dump(storage);
    const r = d.command(start());
    assert.equal(r.available, false); assert.equal(r.reason, "unavailable"); assert.equal(r.detail, "storage_error");
    assert.equal(dump(storage), before, "rows, grants, gate and receipt all rolled back");
    clock.t = T0 + MIN;
    assert.equal(d.read(ID).decision.elevated, false, "no grant after the failed command");
    // a storage that throws on write also rolls back
    const d3 = mk(storage, clock);
    const exec = storage.sql.exec.bind(storage.sql);
    let n = 0;
    storage.sql.exec = (q, ...a) => { if (/^INSERT INTO grants/.test(q) && ++n === 1) throw new Error("disk full"); return exec(q, ...a); };
    assert.equal(d3.command(start({ request_id: "r2" })).detail, "storage_error");
    storage.sql.exec = exec;
    assert.equal(dump(storage), before);
  });

  test(`[${name}] corrupt / unknown state -> unavailable for reads AND commands, never a grant, nothing written`, () => {
    const cases = [
      ["bad json in a row", (s) => s.sql.exec(SQL.upsert("rows"), ID, "{not json")],
      ["row that fails the module's validation", (s) => s.sql.exec(SQL.upsert("rows"), ID, JSON.stringify({ generation: 0 }))],
      ["grant with a malformed hash", (s, gid) => { const g = JSON.parse(s._tables().get("grants").get(gid)); g.terms_hash = "forged"; s.sql.exec(SQL.upsert("grants"), gid, JSON.stringify(g)); }],
      ["grant patch with expires_at ''", (s, gid) => { const g = JSON.parse(s._tables().get("grants").get(gid)); g.patch.expires_at = ""; s.sql.exec(SQL.upsert("grants"), gid, JSON.stringify(g)); }],
      ["gate missing", (s) => s.sql.exec(SQL.remove("epochs"), "gate")],
      ["an extra gate-like record", (s) => s.sql.exec(SQL.upsert("epochs"), "other", "{}")],
      ["gate holding a split map", (s) => { const g = JSON.parse(s._tables().get("epochs").get("gate")); g.rows = {}; s.sql.exec(SQL.upsert("epochs"), "gate", JSON.stringify(g)); }],
      ["gate stop_epoch not a counter", (s) => { const g = JSON.parse(s._tables().get("epochs").get("gate")); g.stop_epoch = -1; s.sql.exec(SQL.upsert("epochs"), "gate", JSON.stringify(g)); }],
    ];
    for (const [label, corrupt] of cases) {
      const storage = make(), clock = { t: T0 };
      writeState(storage, world());
      const d = mk(storage, clock);
      const gid = d.command(start()).receipt.grant_id;
      clock.t = T0 + MIN;
      assert.equal(d.read(ID).decision.elevated, true, label + ": control");
      corrupt(storage, gid);
      const before = dump(storage);
      const r = d.read(ID);
      assert.equal(r.available, false, label); assert.equal(r.reason, "unavailable", label); assert.equal(r.shadow_only, true);
      assert.equal(own(r, "decision"), false, label + ": no decision at all");
      const c = d.command({ type: "end", request_id: "r-end", id: ID, generation: 1, grant_id: gid, grant_rev: 1 });
      assert.equal(c.reason, "unavailable", label);
      assert.equal(dump(storage), before, label + ": nothing written");
    }
  });

  test(`[${name}] tampered but well-formed terms (other hash / other patch) load, but never elevate`, () => {
    for (const tamper of [(g) => { g.terms_hash = "0".repeat(32); }, (g) => { g.patch = { tier: "full" }; }, (g) => { g.end_at = new Date(T0 + 600 * MIN).toISOString(); }]) {
      const storage = make(), clock = { t: T0 };
      writeState(storage, world());
      const d = mk(storage, clock);
      const gid = d.command(start()).receipt.grant_id;
      const g = JSON.parse(storage._tables().get("grants").get(gid)); tamper(g);
      storage.sql.exec(SQL.upsert("grants"), gid, JSON.stringify(g));
      clock.t = T0 + MIN;
      const r = d.read(ID);
      assert.equal(r.decision ? r.decision.elevated : false, false, String(tamper));
    }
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

const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

test("shim covers exactly the statements the object issues (unknown SQL throws)", () => {
  const s = shimStorage();
  assert.throws(() => s.sql.exec("DROP TABLE rows"), /unsupported/);
  s.log.length = 0;
  const d = new TimedShadow({ storage: s }, {}, { now: () => T0 });
  d.read(ID);
  for (const q of s.log) assert.ok(Object.values(SQL).some((f) => TABLES.some((t) => f(t) === q)), q);
});

test("node:sqlite run (when available) - reported, not required", { skip: DatabaseSync ? false : "node:sqlite not available in this Node" }, () => {
  assert.ok(DatabaseSync);
});

test("not wired: the Worker entry does not reach the shadow object (no import, no export, no binding yet)", () => {
  const src = (f) => fs.readFileSync(new URL("../src/" + f, import.meta.url), "utf8");
  assert.doesNotMatch(src("index.js"), /TimedShadow|timed-shadow/);
  const toml = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.doesNotMatch(toml, /TimedShadow|TIMED_SHADOW/);
});
