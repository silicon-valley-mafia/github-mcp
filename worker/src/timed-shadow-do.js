// Timed access step 3b-1: TimedShadow, a SQLite Durable Object that stores the SHADOW timed-access state.
// Plan: agent-webchat-logs handoff/agents/gaOA01/2026-12-17-timed-step3-plan.md sections 1 and 6.2.
// NOT bound, NOT exported from index.js, no wrangler.toml entry yet (3b-2 adds the binding + migration v5).
// Classic alone decides: nothing here changes a live decision; every answer carries shadow_only: true.
//
// Storage (SQLite, the object's own database; one named instance per deployment):
//   rows(id, body)      one connection row per id            (body = the reducer's row record, JSON)
//   grants(id, body)    one grant record per grant id
//   epochs(id, body)    one record "gate": stop epoch/active, feature switch, default tier, seq, active ids
//   receipts(id, body)  one idempotency receipt per request id
//   events(id, body)    append-only lifecycle events; the PRIMARY KEY makes an event id unique for ever
// Every command runs in ONE transactionSync: load + validate (the module's loadState) -> reduce (applyTimed) ->
// write only the changed records + insert the new events. A throw anywhere rolls the whole command back.
// A read returns row/generation, grant/revision and gate/epoch from the same synchronous snapshot and runs the
// module's validation (admit -> loadState). Unknown, missing or corrupt state = "unavailable", never a grant.
import { applyTimed, loadState, admit, activeGrantOf, emptyState } from "./timed-access.js";

export const TABLES = Object.freeze(["rows", "grants", "epochs", "receipts", "events"]);
const GATE = "gate";
const SPLIT = new Set(["rows", "grants", "receipts"]); // state maps kept one record per key; everything else = gate
const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const put = (map, k, v) => Object.defineProperty(map, k, { value: v, writable: true, enumerable: true, configurable: true });
const unavailable = (reason) => ({ ok: false, available: false, shadow_only: true, reason: "unavailable", detail: reason });

export const SQL = Object.freeze({
  create: (t) => `CREATE TABLE IF NOT EXISTS ${t} (id TEXT PRIMARY KEY, body TEXT NOT NULL)`,
  all: (t) => `SELECT id, body FROM ${t}`,
  upsert: (t) => `INSERT INTO ${t} (id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body`,
  insert: (t) => `INSERT INTO ${t} (id, body) VALUES (?, ?)`,
  remove: (t) => `DELETE FROM ${t} WHERE id = ?`,
});

export class TimedShadow {
  // ctx.storage.sql + ctx.storage.transactionSync (Cloudflare SQLite DO API). opts.now / opts.limits are for tests
  // and the later binding; the clock is read once per command and handed to the pure reducer.
  constructor(ctx, env, opts = {}) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.clock = typeof opts.now === "function" ? opts.now : () => Date.now();
    this.limits = opts.limits;
    for (const t of TABLES) this.sql.exec(SQL.create(t));
  }

  // No public surface: only the Worker-held binding's RPC methods (later) may reach the records.
  async fetch() { return new Response("not found", { status: 404 }); }

  // Raw records -> { ok, raw, bodies } | { ok:false, reason }. A fresh database (no record at all) is the empty state;
  // a database with records but no gate, or any unparsable body, is corrupt.
  #load() {
    const bodies = {}, parsed = {};
    let any = false;
    for (const t of TABLES) {
      bodies[t] = new Map(); parsed[t] = {};
      for (const r of this.sql.exec(SQL.all(t)).toArray()) {
        any = true;
        if (typeof r.id !== "string" || typeof r.body !== "string") return { ok: false, reason: "bad_record" };
        let v;
        try { v = JSON.parse(r.body); } catch { return { ok: false, reason: "bad_json" }; }
        bodies[t].set(r.id, r.body);
        put(parsed[t], r.id, v);
      }
    }
    let raw;
    if (!any) raw = emptyState();
    else {
      if (!own(parsed.epochs, GATE) || Object.keys(parsed.epochs).length !== 1) return { ok: false, reason: "no_gate" };
      const gate = parsed.epochs[GATE];
      if (!gate || typeof gate !== "object" || Array.isArray(gate) || TABLES.some((k) => own(gate, k)) || [...SPLIT].some((k) => own(gate, k))) return { ok: false, reason: "bad_gate" };
      raw = { ...gate, rows: parsed.rows, grants: parsed.grants, receipts: parsed.receipts };
    }
    const L = loadState(raw);
    if (!L.ok) return { ok: false, reason: "corrupt_state" };
    return { ok: true, raw, state: L.state, bodies };
  }

  // Write the difference between the stored bodies and the reducer's new state; insert the new events.
  #persist(bodies, state, events) {
    const want = { rows: new Map(), grants: new Map(), receipts: new Map(), epochs: new Map() };
    const gate = {};
    for (const [k, v] of Object.entries(state)) {
      if (SPLIT.has(k)) for (const [id, rec] of Object.entries(v)) want[k].set(id, JSON.stringify(rec));
      else gate[k] = v;
    }
    want.epochs.set(GATE, JSON.stringify(gate));
    for (const t of ["rows", "grants", "receipts", "epochs"]) {
      for (const [id, body] of want[t]) if (bodies[t].get(id) !== body) this.sql.exec(SQL.upsert(t), id, body);
      for (const id of bodies[t].keys()) if (!want[t].has(id)) this.sql.exec(SQL.remove(t), id);
    }
    for (const ev of events) {
      if (!ev || typeof ev.event_id !== "string" || !ev.event_id) throw new Error("event without id");
      this.sql.exec(SQL.insert("events"), ev.event_id, JSON.stringify(ev)); // duplicate id -> throws -> rollback
    }
  }

  // One shadow command (start / extend / end / expire / reconcile / permanent_edit / reset / delete / revoke / stop /
  // resume / disable_feature / enable_feature / seed...) -> { ok, shadow_only, receipt, events } or unavailable.
  command(action) {
    const now = this.clock();
    let out;
    try {
      this.storage.transactionSync(() => {
        const L = this.#load();
        if (!L.ok) { out = unavailable(L.reason); return; }
        const r = applyTimed(L.raw, action, { now, limits: this.limits });
        this.#persist(L.bodies, r.state, r.events);
        out = { ok: r.receipt && r.receipt.ok === true, shadow_only: true, receipt: r.receipt, events: r.events.length };
      });
    } catch {
      return unavailable("storage_error"); // rolled back: nothing of this command was written
    }
    return out;
  }

  // One consistent read for comparison. Never returns a profile to act on: only versions and the decision class.
  read(connection_id) {
    const now = this.clock();
    let L;
    try { L = this.#load(); } catch { return unavailable("storage_error"); }
    if (!L.ok) return unavailable(L.reason);
    const a = admit(L.raw, connection_id, now);
    if (!a.available) return a.reason === "corrupt_state" ? unavailable("corrupt_state") : { ok: false, available: false, shadow_only: true, reason: a.reason };
    const row = L.state.rows[connection_id];
    const g = activeGrantOf(L.state, connection_id);
    return {
      ok: true, available: true, shadow_only: true,
      row: { connection_id, generation: row.generation, policy_rev: row.policy_rev, row_rev: row.row_rev, stored: row.stored },
      grant: g ? { grant_id: g.grant_id, grant_rev: g.grant_rev, generation: g.generation, stop_epoch: g.stop_epoch, end_at: g.end_at, terms_hash: g.terms_hash } : null,
      gate: { stop_epoch: L.state.stop_epoch, stop_active: L.state.stop_active, feature_enabled: L.state.feature_enabled },
      decision: { elevated: a.elevated === true, reason: a.reason || null },
    };
  }
}
