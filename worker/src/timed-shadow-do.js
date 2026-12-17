// Timed access step 3b-1: TimedShadow, a SQLite Durable Object that stores the SHADOW timed-access state.
// Plan: agent-webchat-logs handoff/agents/gaOA01/2026-12-17-timed-step3-plan.md sections 1 and 6.2.
// 3b-2: bound as TIMED_SHADOW (migration v5) through timed-shadow-entry.js (extends DurableObject, delegates here);
// this file stays plain (no cloudflare:* import) and is never imported by index.js. Nothing calls the binding yet.
// Classic alone decides: nothing here changes a live decision; every answer carries shadow_only: true.
//
// Storage (SQLite, the object's own database; one named instance per deployment):
//   rows(id, body)                                   one connection row per id
//   grants(id, connection_id, state, due_ms, body)   one grant record per id; indexed by (state, due_ms) and
//                                                    (connection_id, state): active grants and due times
//   epochs(id, body)                                 exactly one record "gate": stop epoch/active, feature switch,
//                                                    default tier, seq, active ids
//   receipts(id, at_ms, tombstone, body)             one idempotency receipt per request id (looked up by key);
//                                                    indexed by (tombstone, at_ms) for bounded compaction
//   releases(id)                                     fix 5: grants that stopped being active and may still have
//                                                    receipts flagged protected; released in bounded batches later
//   events(id, body)                                 append-only; never read except "is there any record" when the
//                                                    gate is missing - the PRIMARY KEY makes an event id unique
// Reads and commands load only the SCOPE they need: the gate, the target row, the active grants (all of them for a
// command - bounded by the hard active ceiling - or the target's for a read), a grant named by the command and the
// rows of loaded grants, and the ONE receipt of the request id. History is never loaded.
// A replay (the request id already has a receipt) is answered READ-ONLY. Every other command also compacts at most
// COMPACT_BATCH expired receipts (oldest first, via the index) into tombstones, keeping receipts of active grants.
import { applyTimed, loadState, admit, activeGrantOf, emptyState, timedDecision, resolveLimits, LIMIT_CEILINGS, permissionKey, fingerprint } from "./timed-access.js";
import { translateRow, CLASSIC_TIERS as TIERS_OK } from "./timed-classic.js";
const SEED_RID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONN_ID = /^[a-f0-9]{16}$/;

export const TABLES = Object.freeze(["rows", "grants", "epochs", "receipts", "events"]);
export const COMPACT_BATCH = 20; // expired receipts turned into tombstones per command (bounded maintenance)
export const RELEASE_BATCH = 20; // protected receipts of ended grants released per command (fix 5)
const GATE = "gate";
// fix 4 b: ONE canonical grant-id parser (decimal, no zero padding, no sign; generation >= 1, sequence >= 1), used by
// read, every command and reconciliation (gate list, grant rows, receipt links)
const GRANT_ID = /^tg_([a-f0-9]{16})_([1-9][0-9]{0,14})_([1-9][0-9]{0,14})$/;
export function parseGrantId(x, maxSeq = Infinity) {
  const m = typeof x === "string" ? GRANT_ID.exec(x) : null;
  if (!m) return null;
  const generation = Number(m[2]), seq = Number(m[3]);
  if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(seq) || seq > maxSeq) return null;
  return { connection_id: m[1], generation, seq };
}
const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const put = (map, k, v) => Object.defineProperty(map, k, { value: v, writable: true, enumerable: true, configurable: true });
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const validClock = (now) => typeof now === "number" && Number.isFinite(now) && Math.abs(now) <= 8.64e15 - 60000; // the module's own range
const code = (s) => String(s).replace(/[^a-z_]/g, "").slice(0, 40);
const unavailable = (reason) => ({ ok: false, available: false, shadow_only: true, reason: "unavailable", detail: code(reason) });
// admission reasons that are VERIFIED baseline facts (only after the grant itself was verified, see read())
export const VERIFIED_REASONS = Object.freeze(["active", "no_grant", "feature_off", "stopped", "ended", "not_started", "connection_expired", "disabled"]);

// step 3c: per-connection sync marks (sync: {snapshot_at, digest, state, reason}) and seed receipts (seeds: {fp, at, result})
export const SEED_TABLES = Object.freeze(["sync", "seeds"]);
export const SQL = Object.freeze({
  createKV: (t) => `CREATE TABLE IF NOT EXISTS ${t} (id TEXT PRIMARY KEY, body TEXT NOT NULL)`,
  createGrants: "CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, state TEXT NOT NULL, due_ms INTEGER, body TEXT NOT NULL)",
  // fix 4 d: `protected` = 1 while the receipt's grant is active (kept in sync in the same transaction as the grant's
  // state change); cleanup reads only the (protected = 0, tombstone = 0) prefix of the age index
  createReceipts: "CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, at_ms INTEGER NOT NULL, tombstone INTEGER NOT NULL, protected INTEGER NOT NULL, grant_id TEXT, body TEXT NOT NULL)",
  indexActive: "CREATE INDEX IF NOT EXISTS grants_active ON grants (state, due_ms)",
  indexConn: "CREATE INDEX IF NOT EXISTS grants_conn ON grants (connection_id, state)",
  indexReceipts: "CREATE INDEX IF NOT EXISTS receipts_age ON receipts (protected, tombstone, at_ms)",
  indexReceiptGrant: "CREATE INDEX IF NOT EXISTS receipts_grant ON receipts (grant_id, protected)",
  // fix 5: release queue - a grant that leaves "active" is queued with O(1) rows in its own transaction; its
  // receipts' protected flags are cleared later, at most RELEASE_BATCH per command
  createReleases: "CREATE TABLE IF NOT EXISTS releases (id TEXT PRIMARY KEY)",
  nextRelease: "SELECT id FROM releases ORDER BY id LIMIT 1",
  enqueueRelease: "INSERT INTO releases (id) VALUES (?) ON CONFLICT(id) DO NOTHING",
  deleteRelease: "DELETE FROM releases WHERE id = ?",
  protectedOf: "SELECT id, at_ms, grant_id, body FROM receipts WHERE grant_id = ? AND protected = 1 LIMIT ?",
  gate: "SELECT id, body FROM epochs",
  byId: (t) => `SELECT id, body FROM ${t} WHERE id = ?`,
  anyRow: (t) => `SELECT id FROM ${t} LIMIT 1`,
  grantById: "SELECT id, connection_id, state, body FROM grants WHERE id = ?",
  grantsActive: "SELECT id, connection_id, state, body FROM grants WHERE state = ? ORDER BY due_ms",
  grantsActiveFor: "SELECT id, connection_id, state, body FROM grants WHERE connection_id = ? AND state = ?",
  expiredReceipts: "SELECT id, at_ms, protected, grant_id, body FROM receipts WHERE protected = 0 AND tombstone = 0 AND at_ms < ? ORDER BY at_ms LIMIT ?",
  upsertKV: (t) => `INSERT INTO ${t} (id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body`,
  upsertGrant: "INSERT INTO grants (id, connection_id, state, due_ms, body) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET connection_id = excluded.connection_id, state = excluded.state, due_ms = excluded.due_ms, body = excluded.body",
  upsertReceipt: "INSERT INTO receipts (id, at_ms, tombstone, protected, grant_id, body) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET at_ms = excluded.at_ms, tombstone = excluded.tombstone, protected = excluded.protected, grant_id = excluded.grant_id, body = excluded.body",
  insertEvent: "INSERT INTO events (id, body) VALUES (?, ?)",
});
export const ALL_STATEMENTS = Object.freeze([
  ...["rows", "epochs", "events", ...SEED_TABLES].map(SQL.createKV), ...SEED_TABLES.flatMap((t) => [SQL.byId(t), SQL.upsertKV(t), SQL.anyRow(t)]), SQL.createGrants, SQL.createReceipts, SQL.indexActive, SQL.indexConn,
  SQL.indexReceipts, SQL.indexReceiptGrant, SQL.gate, ...["rows", "receipts"].map(SQL.byId), ...["rows", "grants", "receipts", "events", "releases"].map(SQL.anyRow),
  SQL.grantById, SQL.grantsActive, SQL.grantsActiveFor, SQL.expiredReceipts, ...["rows", "epochs"].map(SQL.upsertKV),
  SQL.createReleases, SQL.nextRelease, SQL.enqueueRelease, SQL.deleteRelease, SQL.protectedOf,
  SQL.upsertGrant, SQL.upsertReceipt, SQL.insertEvent,
]);

class Corrupt extends Error {}

// 3b-2 fix: the plain logic class (importable by Node tests). The bound Durable Object is TimedShadow in
// timed-shadow-entry.js: it extends DurableObject (cloudflare:workers) for RPC and delegates read/command here.
export class TimedShadowCore {
  // ctx.storage.sql + ctx.storage.transactionSync (Cloudflare SQLite DO API). opts.now / opts.limits are for tests
  // and the later binding; the clock is read once per command and handed to the pure reducer.
  constructor(ctx, env, opts = {}) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.clock = typeof opts.now === "function" ? opts.now : () => Date.now();
    this.limits = opts.limits;
    for (const t of ["rows", "epochs", "events", ...SEED_TABLES]) this.sql.exec(SQL.createKV(t));
    for (const q of [SQL.createGrants, SQL.createReceipts, SQL.indexActive, SQL.indexConn, SQL.indexReceipts, SQL.indexReceiptGrant, SQL.createReleases]) this.sql.exec(q);
  }

  // No public surface: only the Worker-held binding's RPC methods (later) may reach the records.
  async fetch() { return new Response("not found", { status: 404 }); }

  #rows(q, ...args) { return this.sql.exec(q, ...args).toArray(); }
  #parse(body) {
    if (typeof body !== "string") throw new Corrupt("bad_record");
    try { return JSON.parse(body); } catch { throw new Corrupt("bad_json"); }
  }
  // Scoped load. scope = { rowIds: [...], grants: "all" | connection_id, grantId?, receiptId? }.
  #load(scope) {
    const bodies = { rows: new Map(), grants: new Map(), receipts: new Map(), epochs: new Map() };
    const gates = this.#rows(SQL.gate);
    if (gates.length === 0) {
      // fresh only when EVERY table is empty (an events-only or rows-only database is damaged, never re-initialised)
      for (const t of ["rows", "grants", "receipts", "events", "releases", ...SEED_TABLES]) if (this.#rows(SQL.anyRow(t)).length) throw new Corrupt("no_gate");
      return { raw: emptyState(), bodies, fresh: true };
    }
    if (gates.length !== 1 || gates[0].id !== GATE) throw new Corrupt("bad_gate");
    const gate = this.#parse(gates[0].body);
    if (!isObj(gate) || ["rows", "grants", "receipts"].some((k) => own(gate, k))) throw new Corrupt("bad_gate");
    // the SHARED active list is validated whole (types, uniqueness, ceiling) before any per-connection slicing
    const ids = gate.active_ids;
    if (!Number.isSafeInteger(gate.seq) || gate.seq < 0) throw new Corrupt("bad_gate");
    const okId = (x) => parseGrantId(x, gate.seq) !== null; // fix 4 b: the one canonical parser
    if (!Array.isArray(ids) || ids.length > LIMIT_CEILINGS.HARD_MAX_ACTIVE_CEILING || !ids.every(okId) || new Set(ids).size !== ids.length) throw new Corrupt("bad_gate_ids");
    bodies.epochs.set(GATE, gates[0].body);
    const raw = { ...gate, rows: {}, grants: {}, receipts: {} };
    const addGrant = (r) => {
      if (bodies.grants.has(r.id)) return;
      const g = this.#parse(r.body);
      if (!okId(r.id)) throw new Corrupt("bad_grant_id");
      if (!isObj(g) || g.grant_id !== r.id || g.connection_id !== r.connection_id || g.state !== r.state) throw new Corrupt("grant_index");
      bodies.grants.set(r.id, r.body); put(raw.grants, r.id, g);
    };
    const active = scope.grants === "all" ? this.#rows(SQL.grantsActive, "active") : this.#rows(SQL.grantsActiveFor, scope.grants, "active");
    for (const r of active) addGrant(r);
    if (typeof scope.grantId === "string" && okId(scope.grantId)) for (const r of this.#rows(SQL.grantById, scope.grantId)) addGrant(r);
    const want = scope.grants === "all" ? ids : ids.filter((gid) => parseGrantId(gid).connection_id === scope.grants);
    const got = active.map((r) => r.id);
    if (want.length !== got.length || !want.every((x) => got.includes(x))) throw new Corrupt("active_index");
    raw.active_ids = want.slice();
    const rowIds = new Set(scope.rowIds.filter((x) => typeof x === "string"));
    for (const g of Object.values(raw.grants)) rowIds.add(g.connection_id);
    for (const id of rowIds) for (const r of this.#rows(SQL.byId("rows"), id)) { bodies.rows.set(r.id, r.body); put(raw.rows, r.id, this.#parse(r.body)); }
    if (typeof scope.receiptId === "string") for (const r of this.#rows(SQL.byId("receipts"), scope.receiptId)) { bodies.receipts.set(r.id, r.body); put(raw.receipts, r.id, this.#parse(r.body)); }
    return { raw, bodies, fresh: false };
  }

  // The grant a receipt protects is derived from its BODY; whether it is protected is the grant's CURRENT state
  // (the reducer's new state when given, else the stored grant row); an unknown / missing grant protects nothing.
  #linkOf(rec) { return rec && rec.tombstone !== true && isObj(rec.receipt) && typeof rec.receipt.grant_id === "string" ? rec.receipt.grant_id : null; }
  #grantActive(gid, state) {
    if (!gid) return false;
    if (state && own(state.grants, gid)) return state.grants[gid].state === "active";
    const r = this.#rows(SQL.grantById, gid);
    return r.length === 1 && r[0].state === "active";
  }
  #putReceipt(id, rec, state) {
    const at = Date.parse(rec && rec.at);
    if (!Number.isFinite(at)) throw new Corrupt("bad_receipt");
    const gid = this.#linkOf(rec);
    this.sql.exec(SQL.upsertReceipt, id, at, rec.tombstone === true ? 1 : 0, this.#grantActive(gid, state) ? 1 : 0, gid, JSON.stringify(rec));
  }

  // Write only what the reducer changed among the loaded records; insert the new events.
  #persist(bodies, state, events) {
    const { rows, grants, receipts, ...gate } = state;
    const gateBody = JSON.stringify(gate);
    if (bodies.epochs.get(GATE) !== gateBody) this.sql.exec(SQL.upsertKV("epochs"), GATE, gateBody);
    for (const [id, rec] of Object.entries(rows)) { const b = JSON.stringify(rec); if (bodies.rows.get(id) !== b) this.sql.exec(SQL.upsertKV("rows"), id, b); }
    for (const [id, rec] of Object.entries(receipts)) if (bodies.receipts.get(id) !== JSON.stringify(rec)) this.#putReceipt(id, rec, state);
    for (const [id, g] of Object.entries(grants)) {
      const b = JSON.stringify(g);
      if (bodies.grants.get(id) === b) continue;
      const due = g.state === "active" && typeof g.effective_end_at === "string" ? Date.parse(g.effective_end_at) : null;
      this.sql.exec(SQL.upsertGrant, id, g.connection_id, g.state, Number.isFinite(due) ? due : null, b);
      const before = bodies.grants.has(id) ? JSON.parse(bodies.grants.get(id)).state : null;
      // fix 5: leaving "active" queues ONE row; the flags are released later in bounded batches (#release). A grant
      // never becomes active again (no resurrection), and receipts written with an active grant get the flag at write.
      if (before === "active" && g.state !== "active") this.sql.exec(SQL.enqueueRelease, id);
    }
    for (const ev of events) {
      if (!ev || typeof ev.event_id !== "string" || !ev.event_id) throw new Error("event without id");
      this.sql.exec(SQL.insertEvent, ev.event_id, JSON.stringify(ev)); // duplicate id -> throws -> rollback
    }
  }

  // Bounded receipt maintenance (fix 2 NEW d): at most COMPACT_BATCH expired receipts, oldest first, become
  // tombstones {fp, at, tombstone} (the request id stays refused for ever); a receipt of a still-active grant is
  // kept (same rule as the reducer). Never runs on a replay.
  // fix 3: the age comes from the receipt BODY's own creation time (the index column only selects candidates); a row
  // whose index disagrees with its body (age, tombstone or grant) is re-indexed from the body instead of compacted;
  // a receipt is tombstoned only if body time < horizon <= now; never with a clock the reducer refused.
  // fix 4: the query reads only the (protected = 0, tombstone = 0, at_ms < horizon) range of the age index, so the
  // work per command is <= COMPACT_BATCH rows however many receipts are protected. Every decision re-reads the truth:
  // age from the body, the protecting grant from the body and its CURRENT state from the grants table (an index
  // column or a stale link is never trusted; unknown / missing grant = not protected).
  // fix 5: bounded release of queued (no longer active) grants: at most RELEASE_BATCH protected receipts per command.
  // Each receipt is re-derived from its body and its grant's CURRENT state: still active -> stays protected; otherwise
  // unprotected - and if it is already expired (body time < horizon <= now) it becomes a tombstone right here (the
  // flag never retains an expired receipt). A queue entry is removed once its grant has no protected receipt left.
  #release(state, now) {
    if (!validClock(now)) return 0;
    const horizon = now - resolveLimits(this.limits).receipt_days * 86400000;
    let budget = RELEASE_BATCH, n = 0;
    for (let i = 0; i < RELEASE_BATCH && budget > 0; i++) {
      const q = this.#rows(SQL.nextRelease);
      if (q.length === 0) break;
      const gid = q[0].id;
      if (parseGrantId(gid) === null) throw new Corrupt("bad_release");
      if (this.#grantActive(gid, state)) { this.sql.exec(SQL.deleteRelease, gid); continue; } // damaged queue entry
      const take = budget;
      const rs = this.#rows(SQL.protectedOf, gid, take);
      for (const r of rs) {
        const rec = this.#parse(r.body);
        if (!isObj(rec) || typeof rec.fp !== "string" || typeof rec.at !== "string") throw new Corrupt("bad_receipt");
        const born = Date.parse(rec.at);
        if (!Number.isFinite(born)) throw new Corrupt("bad_receipt");
        if (!this.#grantActive(this.#linkOf(rec), state) && born < horizon && born <= now) {
          this.#putReceipt(r.id, { fp: rec.fp, at: rec.at, tombstone: true }, state); n += 1;
        } else this.#putReceipt(r.id, rec, state); // flag re-derived (0 unless its body's grant is active)
      }
      budget -= rs.length;
      if (rs.length < take) this.sql.exec(SQL.deleteRelease, gid); // none left for this grant
    }
    return n;
  }

  #compact(state, now) {
    if (!validClock(now)) return 0;
    const horizon = now - resolveLimits(this.limits).receipt_days * 86400000;
    let n = 0;
    for (const r of this.#rows(SQL.expiredReceipts, horizon, COMPACT_BATCH)) {
      const rec = this.#parse(r.body);
      if (!isObj(rec) || typeof rec.fp !== "string" || typeof rec.at !== "string") throw new Corrupt("bad_receipt");
      const born = Date.parse(rec.at);
      if (!Number.isFinite(born)) throw new Corrupt("bad_receipt");
      const gid = this.#linkOf(rec);
      if (born !== r.at_ms || rec.tombstone === true || gid !== (r.grant_id ?? null)) { this.#putReceipt(r.id, rec, state); continue; } // stale index: repair
      if (!(born < horizon) || born > now) continue;
      if (this.#grantActive(gid, state)) { this.#putReceipt(r.id, rec, state); continue; } // protected now: flag it
      this.#putReceipt(r.id, { fp: rec.fp, at: rec.at, tombstone: true }, state);
      n += 1;
    }
    return n;
  }

  // One shadow command (start / extend / end / expire / reconcile / permanent_edit / reset / delete / revoke / stop /
  // resume / disable_feature / enable_feature) -> { ok, shadow_only, receipt, events, compacted } or unavailable.
  command(action) {
    const now = this.clock();
    const a = isObj(action) ? action : {};
    if (a.type === "seed") return this.#seed(a, now); // step 3c (not a reducer action: rows come from classic)
    let out;
    try {
      this.storage.transactionSync(() => {
        const L = this.#load({ rowIds: [a.id], grants: "all", grantId: a.grant_id, receiptId: a.request_id });
        if (!L.fresh && !loadState(L.raw).ok) throw new Corrupt("corrupt_state");
        const replay = typeof a.request_id === "string" && L.bodies.receipts.has(a.request_id);
        const r = applyTimed(L.raw, action, { now, limits: this.limits });
        if (r.receipt && r.receipt.code === "corrupt_state") throw new Corrupt("corrupt_state");
        let compacted = 0;
        if (!replay) { // a replay is answered READ-ONLY
          // fix 5: release grants queued by EARLIER commands first, so a command that ends grants itself only writes
          // O(1) rows per grant (independent of how many receipts they protect)
          if (!L.fresh) compacted = this.#release(r.state, now);
          this.#persist(L.bodies, r.state, r.events);
          if (!L.fresh) compacted += this.#compact(r.state, now); // #compact refuses an invalid clock itself
        }
        out = { ok: r.receipt && r.receipt.ok === true, shadow_only: true, receipt: r.receipt, events: replay ? 0 : r.events.length, compacted };
      });
    } catch (e) {
      return unavailable(e instanceof Corrupt ? e.message : "storage_error"); // rolled back: nothing written
    }
    return out;
  }

  // ---------- step 3c: seed / reconcile selected classic rows (shadow only) ----------
  // action = { type: "seed", request_id, snapshot_at, default_tier, rows: [{ id, classic }] }
  //   rows         selected connections from ONE read-only classic snapshot: classic = data.connections[id] as stored
  //                (undefined / null = the row inherits); id is the server-derived connection id. At most bulk_rows.
  //   snapshot_at  the server time the classic snapshot was read (orders seeds; arrival order is never used)
  //   default_tier the deployment's default tier at that read
  // Per row, translated on a copy with timed-classic.js translateRow (no labels, opaque extensions or credential
  // values; stored vs inherited preserved), compared with the shadow row:
  //   absent / deleted                    -> "seeded" (a new generation; grants are NEVER created by a seed)
  //   same content                        -> "in_sync"
  //   same permissions, other content     -> "updated" (row_rev + 1; a live grant is kept, like a rename)
  //   different permissions               -> "fenced": generation + 1 with the classic content; the old grant can
  //                                          never apply again and is settled ("revoked") in the same transaction
  //   older snapshot than the last one    -> "stale_snapshot" (nothing changes)
  //   same snapshot time, other content   -> "ambiguous": fenced (generation + 1, content kept) and UNSYNCHRONIZED
  //   uncomparable classic data           -> "unsynchronized": fenced, content kept; read() answers unavailable
  //                                          "unsynchronized" until a later valid seed
  // A changed default tier fences every active grant of an inherited row (its permissions moved with the default).
  // Idempotent by request_id (same request -> stored result, zero writes; other content -> request_id_reused).
  #seed(a, now) {
    const refuse = (c) => ({ ok: false, shadow_only: true, code: c });
    if (!validClock(now)) return refuse("bad_clock");
    if (typeof a.request_id !== "string" || !SEED_RID.test(a.request_id)) return refuse("request_id_required");
    const snapMs = typeof a.snapshot_at === "string" ? Date.parse(a.snapshot_at) : NaN;
    if (!Number.isFinite(snapMs) || new Date(snapMs).toISOString() !== a.snapshot_at || snapMs > now + 60000) return refuse("bad_snapshot_at");
    if (!TIERS_OK.includes(a.default_tier)) return refuse("bad_default_tier");
    const max = resolveLimits(this.limits).bulk_rows;
    if (!Array.isArray(a.rows) || a.rows.length < 1 || a.rows.length > max) return refuse("bad_rows");
    const ids = [];
    for (const r of a.rows) {
      if (!isObj(r) || typeof r.id !== "string" || !CONN_ID.test(r.id) || Object.keys(r).some((k) => k !== "id" && k !== "classic")) return refuse("bad_rows");
      ids.push(r.id);
    }
    if (new Set(ids).size !== ids.length) return refuse("duplicate_id");
    let fp;
    try { fp = fingerprint({ snapshot_at: a.snapshot_at, default_tier: a.default_tier, rows: a.rows }); } catch { return refuse("bad_rows"); }
    let out;
    try {
      this.storage.transactionSync(() => {
        const prev = this.#rows(SQL.byId("seeds"), a.request_id);
        if (prev.length) { // replay: stored result, zero writes
          const p = this.#parse(prev[0].body);
          if (!isObj(p) || typeof p.fp !== "string" || !isObj(p.result)) throw new Corrupt("bad_seed_receipt");
          out = p.fp === fp ? { ...p.result, replay: true } : refuse("request_id_reused");
          return;
        }
        const L = this.#load({ rowIds: ids, grants: "all" });
        const raw = L.raw;
        if (!L.fresh && !loadState(raw).ok) throw new Corrupt("corrupt_state");
        const results = {}, events = [], syncWrites = [];
        const at = new Date(now).toISOString();
        const fenceAll = new Set();
        if (raw.default_tier !== a.default_tier) {
          // the default moved: inherited rows changed permissions; fence their live grants (bounded: active grants)
          for (const gid of raw.active_ids) { const g = raw.grants[gid], r = g && raw.rows[g.connection_id]; if (r && !r.deleted && !r.stored) fenceAll.add(g.connection_id); }
          raw.default_tier = a.default_tier;
        }
        const bump = (id, row, content) => {
          const next = { generation: row.generation + 1, policy_rev: row.policy_rev + 1, row_rev: row.row_rev + 1, stored: content.stored, raw_base: content.raw_base, profile: content.profile };
          raw.rows[id] = next;
          return next;
        };
        for (const r of [...a.rows].sort((x, y) => (x.id < y.id ? -1 : 1))) {
          const id = r.id;
          const syncRows = this.#rows(SQL.byId("sync"), id);
          const sync = syncRows.length ? this.#parse(syncRows[0].body) : null;
          if (sync !== null && (!isObj(sync) || typeof sync.snapshot_at !== "string" || typeof sync.digest !== "string")) throw new Corrupt("bad_sync");
          const t = translateRow(r.classic === undefined ? null : r.classic, id, { default_tier: a.default_tier });
          const digest = t.ok ? fingerprint({ stored: t.row.stored, raw: t.row.raw_base, tier: a.default_tier }) : "uncomparable";
          const cur = own(raw.rows, id) ? raw.rows[id] : null;
          if (sync && Date.parse(sync.snapshot_at) > snapMs) { results[id] = "stale_snapshot"; continue; }
          const sameSnap = sync && sync.snapshot_at === a.snapshot_at;
          if (sameSnap && sync.digest === digest) { results[id] = "in_sync"; continue; } // duplicate observation
          let outcome, state = "synced", reason;
          if (!t.ok || (sameSnap && sync.digest !== digest)) {
            outcome = t.ok ? "ambiguous" : "unsynchronized"; state = "unsynchronized"; reason = t.ok ? "same_snapshot_other_content" : code(t.code || t.reason || "uncomparable");
            if (cur && !cur.deleted) bump(id, cur, cur); // fence: old grants can never apply again; content kept
          } else if (!cur || cur.deleted) {
            raw.rows[id] = { ...t.row, generation: cur ? cur.generation : 1 };
            outcome = "seeded";
          } else if (cur.stored === t.row.stored && fingerprint(cur.raw_base) === fingerprint(t.row.raw_base) && !fenceAll.has(id)) {
            outcome = "in_sync";
          } else if (permissionKey(cur.profile) === permissionKey(t.row.profile) && !fenceAll.has(id)) {
            raw.rows[id] = { ...cur, row_rev: cur.row_rev + 1, stored: t.row.stored, raw_base: t.row.raw_base, profile: t.row.profile };
            outcome = "updated";
          } else {
            bump(id, cur, t.row);
            outcome = "fenced";
          }
          fenceAll.delete(id);
          results[id] = outcome;
          const row = own(raw.rows, id) ? raw.rows[id] : null;
          if (outcome !== "in_sync" && row) events.push({ type: "row-" + outcome, event_id: `row-${outcome}:${id}:${row.generation}:${row.row_rev}:${a.request_id}`, connection_id: id,
            generation: row.generation, row_rev: row.row_rev, snapshot_at: a.snapshot_at, operation: "seed", operation_id: a.request_id, actor: "system/cron", recorded_at: at });
          syncWrites.push([id, { snapshot_at: a.snapshot_at, digest, state, ...(reason ? { reason } : {}), generation: row ? row.generation : null, at }]);
        }
        for (const id of fenceAll) { // inherited rows outside this batch whose default moved
          const cur = raw.rows[id];
          bump(id, cur, cur);
          events.push({ type: "row-fenced", event_id: `row-fenced:${id}:${cur.generation + 1}:${cur.row_rev + 1}:${a.request_id}`, connection_id: id, generation: cur.generation + 1,
            reason: "default_tier", operation: "seed", operation_id: a.request_id, actor: "system/cron", recorded_at: at });
        }
        // settle the fenced grants (orphans now) with the reducer, in this same transaction
        const rc = applyTimed(raw, { type: "reconcile" }, { now, limits: this.limits });
        if (!rc.receipt || rc.receipt.ok !== true) throw new Corrupt(rc.receipt && rc.receipt.code === "corrupt_state" ? "corrupt_state" : "seed_rejected");
        this.#persist(L.bodies, rc.state, [...events, ...rc.events]);
        for (const [id, body] of syncWrites) this.sql.exec(SQL.upsertKV("sync"), id, JSON.stringify(body));
        const counts = {};
        for (const v of Object.values(results)) counts[v] = (counts[v] || 0) + 1;
        const result = { ok: true, shadow_only: true, action: "seed", request_id: a.request_id, snapshot_at: a.snapshot_at, results, counts, settled: rc.receipt.settled || [] };
        this.sql.exec(SQL.upsertKV("seeds"), a.request_id, JSON.stringify({ fp, at, result }));
        out = result;
      });
    } catch (e) {
      return unavailable(e instanceof Corrupt ? e.message : "storage_error"); // rolled back: nothing written
    }
    return out;
  }

  // One consistent read for comparison. Never returns a profile to act on: only versions and the decision class.
  // The grant is VERIFIED FIRST, independent of the clock and gate: at its own start instant, with this row's versions,
  // it must be a fully valid elevation (identity, versions, interval, liveness at issuance, canonical patch, terms
  // hash). Any failure - or any error anywhere - is "unavailable" with no grant, row or decision fields, at every instant.
  read(connection_id) {
    try {
      const now = this.clock();
      const L = this.#load({ rowIds: [connection_id], grants: String(connection_id) });
      const S = loadState(L.raw);
      if (!S.ok) return unavailable("corrupt_state");
      // step 3c: a connection marked unsynchronized (gap, ambiguous order, uncomparable classic data) is never
      // compared until a later valid seed re-syncs it
      const sy = this.#rows(SQL.byId("sync"), String(connection_id));
      if (sy.length) {
        const m = this.#parse(sy[0].body);
        if (!isObj(m) || (m.state !== "synced" && m.state !== "unsynchronized")) return unavailable("bad_sync");
        if (m.state !== "synced") return unavailable("unsynchronized");
      }
      const state = S.state;
      const row = own(state.rows, connection_id) ? state.rows[connection_id] : null;
      const g = row && !row.deleted ? activeGrantOf(state, connection_id) : null;
      if (g) {
        const check = timedDecision({ ...row.profile, enabled: true }, g, {
          now: Date.parse(g.start_at), connection_id, generation: row.generation, policy_rev: row.policy_rev,
          stop_epoch: state.stop_epoch, stop_active: false, feature_enabled: true, // fix 3: the STORED gate epoch
        });
        if (check.reason !== "active") return unavailable(check.reason);
      }
      const a = admit(L.raw, connection_id, now);
      if (!a.available) return a.reason === "corrupt_state" ? unavailable("corrupt_state") : { ok: false, available: false, shadow_only: true, reason: code(a.reason) };
      if (!VERIFIED_REASONS.includes(a.reason)) return unavailable(a.reason);
      return {
        ok: true, available: true, shadow_only: true,
        row: { connection_id, generation: row.generation, policy_rev: row.policy_rev, row_rev: row.row_rev, stored: row.stored },
        grant: g ? { grant_id: g.grant_id, grant_rev: g.grant_rev, generation: g.generation, stop_epoch: g.stop_epoch, end_at: g.end_at, terms_hash: g.terms_hash } : null,
        gate: { stop_epoch: state.stop_epoch, stop_active: state.stop_active, feature_enabled: state.feature_enabled },
        decision: { elevated: a.elevated === true, reason: a.reason },
      };
    } catch (e) {
      return unavailable(e instanceof Corrupt ? e.message : "read_error");
    }
  }
}
