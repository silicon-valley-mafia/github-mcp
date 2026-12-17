// Timed access step 3b-1: TimedShadow, a SQLite Durable Object that stores the SHADOW timed-access state.
// Plan: agent-webchat-logs handoff/agents/gaOA01/2026-12-17-timed-step3-plan.md sections 1 and 6.2.
// NOT bound, NOT exported from index.js, no wrangler.toml entry yet (3b-2 adds the binding + migration v5).
// Classic alone decides: nothing here changes a live decision; every answer carries shadow_only: true.
//
// Storage (SQLite, the object's own database; one named instance per deployment):
//   rows(id, body)                                   one connection row per id
//   grants(id, connection_id, state, due_ms, body)   one grant record per id; indexed by (state, due_ms) and
//                                                    (connection_id, state): active grants and due times
//   epochs(id, body)                                 exactly one record "gate": stop epoch/active, feature switch,
//                                                    default tier, seq, active ids
//   receipts(id, body)                               one idempotency receipt per request id (looked up by key)
//   events(id, body)                                 append-only; never read here - the PRIMARY KEY makes an event
//                                                    id unique for ever (a duplicate INSERT throws -> rollback)
// Reads and commands load only the SCOPE they need (step 3b-1 fix, gaOA01 blocker 1): the gate, the target row, the
// active grants (all of them for a command - bounded by the hard active ceiling - or the target's for a read), a
// grant named by the command and the rows of loaded grants, and the ONE receipt of the request id. History (events,
// ended grants, other receipts) is never loaded, so the cost does not grow with history.
// A replay (the request id already has a receipt) is answered READ-ONLY: no reducer housekeeping is persisted.
import { applyTimed, loadState, admit, activeGrantOf, emptyState } from "./timed-access.js";

export const TABLES = Object.freeze(["rows", "grants", "epochs", "receipts", "events"]);
const GATE = "gate";
const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const put = (map, k, v) => Object.defineProperty(map, k, { value: v, writable: true, enumerable: true, configurable: true });
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const unavailable = (reason) => ({ ok: false, available: false, shadow_only: true, reason: "unavailable", detail: reason });
// admission reasons that are VERIFIED baseline facts; anything else with a grant present is an integrity failure
// (forged / inconsistent terms or versions) and is reported as unavailable, never as a comparable decision
export const VERIFIED_REASONS = Object.freeze(["active", "no_grant", "feature_off", "stopped", "ended", "not_started", "connection_expired", "disabled"]);

export const SQL = Object.freeze({
  createKV: (t) => `CREATE TABLE IF NOT EXISTS ${t} (id TEXT PRIMARY KEY, body TEXT NOT NULL)`,
  createGrants: "CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, state TEXT NOT NULL, due_ms INTEGER, body TEXT NOT NULL)",
  indexActive: "CREATE INDEX IF NOT EXISTS grants_active ON grants (state, due_ms)",
  indexConn: "CREATE INDEX IF NOT EXISTS grants_conn ON grants (connection_id, state)",
  gate: "SELECT id, body FROM epochs",
  byId: (t) => `SELECT id, body FROM ${t} WHERE id = ?`,
  anyRow: (t) => `SELECT id FROM ${t} LIMIT 1`,
  grantById: "SELECT id, connection_id, state, body FROM grants WHERE id = ?",
  grantsActive: "SELECT id, connection_id, state, body FROM grants WHERE state = ? ORDER BY due_ms",
  grantsActiveFor: "SELECT id, connection_id, state, body FROM grants WHERE connection_id = ? AND state = ?",
  upsertKV: (t) => `INSERT INTO ${t} (id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body`,
  upsertGrant: "INSERT INTO grants (id, connection_id, state, due_ms, body) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET connection_id = excluded.connection_id, state = excluded.state, due_ms = excluded.due_ms, body = excluded.body",
  insertEvent: "INSERT INTO events (id, body) VALUES (?, ?)",
});
export const ALL_STATEMENTS = Object.freeze([
  ...["rows", "epochs", "receipts", "events"].map(SQL.createKV), SQL.createGrants, SQL.indexActive, SQL.indexConn, SQL.gate,
  ...["rows", "receipts"].map(SQL.byId), ...["rows", "grants", "receipts"].map(SQL.anyRow), SQL.grantById, SQL.grantsActive,
  SQL.grantsActiveFor, ...["rows", "epochs", "receipts"].map(SQL.upsertKV), SQL.upsertGrant, SQL.insertEvent,
]);

class Corrupt extends Error {}

export class TimedShadow {
  // ctx.storage.sql + ctx.storage.transactionSync (Cloudflare SQLite DO API). opts.now / opts.limits are for tests
  // and the later binding; the clock is read once per command and handed to the pure reducer.
  constructor(ctx, env, opts = {}) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.clock = typeof opts.now === "function" ? opts.now : () => Date.now();
    this.limits = opts.limits;
    for (const t of ["rows", "epochs", "receipts", "events"]) this.sql.exec(SQL.createKV(t));
    this.sql.exec(SQL.createGrants); this.sql.exec(SQL.indexActive); this.sql.exec(SQL.indexConn);
  }

  // No public surface: only the Worker-held binding's RPC methods (later) may reach the records.
  async fetch() { return new Response("not found", { status: 404 }); }

  #rows(q, ...args) { return this.sql.exec(q, ...args).toArray(); }
  #parse(body) {
    if (typeof body !== "string") throw new Corrupt("bad_record");
    try { return JSON.parse(body); } catch { throw new Corrupt("bad_json"); }
  }
  // Scoped load. scope = { rowIds: [...], grants: "all" | connection_id, grantId?, receiptId? }.
  // Returns { raw, bodies } where raw is a module state limited to the scope (active_ids filtered to the loaded
  // grants for a per-connection read) and bodies holds the stored text of every loaded record (for the write delta).
  #load(scope) {
    const bodies = { rows: new Map(), grants: new Map(), receipts: new Map(), epochs: new Map() };
    const gates = this.#rows(SQL.gate);
    if (gates.length === 0) {
      for (const t of ["rows", "grants", "receipts"]) if (this.#rows(SQL.anyRow(t)).length) throw new Corrupt("no_gate");
      return { raw: emptyState(), bodies, fresh: true };
    }
    if (gates.length !== 1 || gates[0].id !== GATE) throw new Corrupt("bad_gate");
    const gate = this.#parse(gates[0].body);
    if (!isObj(gate) || ["rows", "grants", "receipts"].some((k) => own(gate, k)) || !Array.isArray(gate.active_ids)) throw new Corrupt("bad_gate");
    bodies.epochs.set(GATE, gates[0].body);
    const raw = { ...gate, rows: {}, grants: {}, receipts: {} };
    const addGrant = (r) => {
      if (bodies.grants.has(r.id)) return;
      const g = this.#parse(r.body);
      if (!isObj(g) || g.grant_id !== r.id || g.connection_id !== r.connection_id || g.state !== r.state) throw new Corrupt("grant_index");
      bodies.grants.set(r.id, r.body); put(raw.grants, r.id, g);
    };
    const active = scope.grants === "all" ? this.#rows(SQL.grantsActive, "active") : this.#rows(SQL.grantsActiveFor, scope.grants, "active");
    for (const r of active) addGrant(r);
    if (typeof scope.grantId === "string") for (const r of this.#rows(SQL.grantById, scope.grantId)) addGrant(r);
    // the gate's active list must match the indexed active records exactly (for the loaded scope)
    const want = scope.grants === "all" ? gate.active_ids : gate.active_ids.filter((gid) => typeof gid === "string" && gid.startsWith(`tg_${scope.grants}_`));
    const got = active.map((r) => r.id);
    if (want.length !== got.length || !want.every((x) => got.includes(x))) throw new Corrupt("active_index");
    raw.active_ids = want.slice();
    const rowIds = new Set(scope.rowIds.filter((x) => typeof x === "string"));
    for (const g of Object.values(raw.grants)) rowIds.add(g.connection_id);
    for (const id of rowIds) for (const r of this.#rows(SQL.byId("rows"), id)) { bodies.rows.set(r.id, r.body); put(raw.rows, r.id, this.#parse(r.body)); }
    if (typeof scope.receiptId === "string") for (const r of this.#rows(SQL.byId("receipts"), scope.receiptId)) { bodies.receipts.set(r.id, r.body); put(raw.receipts, r.id, this.#parse(r.body)); }
    return { raw, bodies, fresh: false };
  }

  // Write only what the reducer changed among the loaded records; insert the new events.
  #persist(bodies, state, events) {
    const { rows, grants, receipts, ...gate } = state;
    const gateBody = JSON.stringify(gate);
    if (bodies.epochs.get(GATE) !== gateBody) this.sql.exec(SQL.upsertKV("epochs"), GATE, gateBody);
    for (const [id, rec] of Object.entries(rows)) { const b = JSON.stringify(rec); if (bodies.rows.get(id) !== b) this.sql.exec(SQL.upsertKV("rows"), id, b); }
    for (const [id, rec] of Object.entries(receipts)) { const b = JSON.stringify(rec); if (bodies.receipts.get(id) !== b) this.sql.exec(SQL.upsertKV("receipts"), id, b); }
    for (const [id, g] of Object.entries(grants)) {
      const b = JSON.stringify(g);
      if (bodies.grants.get(id) === b) continue;
      const due = g.state === "active" && typeof g.effective_end_at === "string" ? Date.parse(g.effective_end_at) : null;
      this.sql.exec(SQL.upsertGrant, id, g.connection_id, g.state, Number.isFinite(due) ? due : null, b);
    }
    for (const ev of events) {
      if (!ev || typeof ev.event_id !== "string" || !ev.event_id) throw new Error("event without id");
      this.sql.exec(SQL.insertEvent, ev.event_id, JSON.stringify(ev)); // duplicate id -> throws -> rollback
    }
  }

  // One shadow command (start / extend / end / expire / reconcile / permanent_edit / reset / delete / revoke / stop /
  // resume / disable_feature / enable_feature) -> { ok, shadow_only, receipt, events } or unavailable.
  command(action) {
    const now = this.clock();
    const a = isObj(action) ? action : {};
    let out;
    try {
      this.storage.transactionSync(() => {
        const L = this.#load({ rowIds: [a.id], grants: "all", grantId: a.grant_id, receiptId: a.request_id });
        if (!L.fresh && !loadState(L.raw).ok) throw new Corrupt("corrupt_state");
        const replay = typeof a.request_id === "string" && L.bodies.receipts.has(a.request_id);
        const r = applyTimed(L.raw, action, { now, limits: this.limits });
        if (r.receipt && r.receipt.code === "corrupt_state") throw new Corrupt("corrupt_state");
        // blocker 2: a request id that already has a receipt is answered from it, READ-ONLY (no housekeeping write)
        if (!replay) this.#persist(L.bodies, r.state, r.events);
        out = { ok: r.receipt && r.receipt.ok === true, shadow_only: true, receipt: r.receipt, events: replay ? 0 : r.events.length };
      });
    } catch (e) {
      return unavailable(e instanceof Corrupt ? e.message : "storage_error"); // rolled back: nothing written
    }
    return out;
  }

  // One consistent read for comparison. Never returns a profile to act on: only versions and the decision class.
  // Unverified state (corrupt records, an integrity failure in the grant) -> unavailable, without grant metadata.
  read(connection_id) {
    const now = this.clock();
    let L;
    try { L = this.#load({ rowIds: [connection_id], grants: String(connection_id) }); } catch (e) { return unavailable(e instanceof Corrupt ? e.message : "storage_error"); }
    const a = admit(L.raw, connection_id, now);
    if (!a.available) return a.reason === "corrupt_state" ? unavailable("corrupt_state") : { ok: false, available: false, shadow_only: true, reason: a.reason };
    if (!VERIFIED_REASONS.includes(a.reason)) return unavailable(String(a.reason).replace(/[^a-z_]/g, "").slice(0, 40)); // blocker 3
    const state = loadState(L.raw).state;
    const row = state.rows[connection_id];
    const g = activeGrantOf(state, connection_id);
    return {
      ok: true, available: true, shadow_only: true,
      row: { connection_id, generation: row.generation, policy_rev: row.policy_rev, row_rev: row.row_rev, stored: row.stored },
      grant: g ? { grant_id: g.grant_id, grant_rev: g.grant_rev, generation: g.generation, stop_epoch: g.stop_epoch, end_at: g.end_at, terms_hash: g.terms_hash } : null,
      gate: { stop_epoch: state.stop_epoch, stop_active: state.stop_active, feature_enabled: state.feature_enabled },
      decision: { elevated: a.elevated === true, reason: a.reason },
    };
  }
}
