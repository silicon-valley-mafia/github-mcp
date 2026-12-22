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
//   events(id, body)                                 recent shadow history; cleanup uses only rowids
// Reads and commands load only the SCOPE they need: the gate, the target row, the active grants (all of them for a
// command - bounded by the hard active ceiling - or the target's for a read), a grant named by the command and the
// rows of loaded grants, and the ONE receipt of the request id. History is never loaded.
// A replay (the request id already has a receipt) is answered READ-ONLY. Every other command also compacts at most
// COMPACT_BATCH expired receipts (oldest first, via the index) into tombstones, keeping receipts of active grants.
import { createHmac } from "node:crypto";
import { applyTimed, loadState, admit, activeGrantOf, emptyState, timedDecision, resolveLimits, LIMIT_CEILINGS, permissionKey, fingerprint } from "./timed-access.js";
import { reconcileOutcome } from "./timed-reconcile.js";
import { translateRow, inheritsTier, retierProfile, CLASSIC_TIERS as TIERS_OK } from "./timed-classic.js";
const SEED_RID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONN_ID = /^[a-f0-9]{16}$/;

export const TABLES = Object.freeze(["rows", "grants", "epochs", "receipts", "events"]);
export const COMPACT_BATCH = 20; // expired receipts turned into tombstones per command (bounded maintenance)
const EVENT_HISTORY = 1024;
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
export const SEED_KV = Object.freeze(["sync"]); // id/body table; seeds has its own age-indexed shape (fix 1 item 5)
export const DEFAULT_MARK = "default";
export const RECON_MARK = "recon_last"; // 3e: {at, last_success_at, summary} = the last reconcile run's counts / outcome codes (admin status only; never read for a decision)
const RECON_COUNT_KEYS = ["deleted", "seeded", "skipped", "seed_refused", "stale_grant", "unsynchronized"];
const reconSummaryOk = (s) => isObj(s) && Object.keys(s).length >= 1 && Object.keys(s).every((k) => (RECON_COUNT_KEYS.includes(k) ? Number.isSafeInteger(s[k]) && s[k] >= 0 && s[k] <= 1e9
  : k === "gate" ? RECON_GATE_OUTCOMES.includes(s[k]) : (k === "failed" || k === "partial") ? s[k] === true : false));
// review of 3e, item 3: a CLOSED list - what a gate snapshot can answer (#mirror outcomes) plus the reconcile's own "refused"
export const RECON_GATE_OUTCOMES = Object.freeze(["applied", "adopted", "noted", "in_sync", "stale", "gap", "duplicate", "replay", "refused"]);
export const SNAP_MARK = "gate_snap"; // third review 5a: {snap, at} = the newest permissions-document version whose gate state AGREED with the shadow (orders gate snapshots only, never Stop / Resume hooks)
export const STOP_MARK = "stop"; // 3d: the classic Stop the shadow gate mirrors {stop_at, state stopped|resumed|gap, epoch, at}
const MIRROR_KINDS = ["stop", "resume", "reset", "delete", "gate"]; // sync-table key: the shared default tier's OWN snapshot version (fix 1 item 1)
const ISO = (s) => typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s;
const DIGEST = /^[0-9a-f]{32}$/; // non-authoritative sync checksum, never a grant or request binding
export const SEED_OUTCOMES = Object.freeze(["seeded", "in_sync", "updated", "fenced", "stale_snapshot", "ambiguous", "unsynchronized"]);
const DAY_MS = 86400000;
const isVersion = (v) => Number.isSafeInteger(v) && v >= 1;
const SEED_RESULT_KEYS = ["ok", "shadow_only", "action", "request_id", "snapshot_at", "results", "counts", "settled", "noop"];
// step 3f-1: sampled observations of ALREADY-MADE classic decisions (the "observe" command). Stored: counters and a
// bounded ring of mismatch samples, in ONE record of their own table (so an unseeded object can count "uncomparable"
// without looking damaged to #load). Never read for a decision; no ids, tool names, bodies, headers, tokens, paths.
export const OBSERVE_TABLE = "observe";
export const OBSERVE_MARK = "stats";
export const OBSERVE_KINDS = Object.freeze(["list", "call", "files", "wake"]);
// classic outcome codes (closed): "ok" = allowed; the rest = why classic refused (checkCall codes, connection_off =
// the /wake and files check, rate_limited, other = anything else)
export const OBSERVE_REASONS = Object.freeze(["ok", "connection_off", "connection_disabled", "connection_expired", "tool_denied", "tool_not_allowed", "tier_too_low", "repo_not_allowed",
  "branch_not_allowed", "path_denied", "workflow_not_allowed", "api_not_allowed", "bad_arguments", "code_locked", "full_app_off", "full_app_not_allowed", "full_app_policy", "user_signin_off",
  "rate_limited", "other"]);
// 3f-5 (review #453 finding 4): the two difference classes have their own totals (mismatched = their sum for
// everything counted since); a record written before them (OBSERVE_COUNTERS_V1 only) is read with both = 0
export const OBSERVE_COUNTERS_V1 = Object.freeze(["sampled", "compared", "matched", "mismatched", "uncomparable", "dropped"]);
const OBSERVE_COUNTERS_V2 = [...OBSERVE_COUNTERS_V1, "baseline_drift", "grant_difference"];
export const OBSERVE_COUNTERS = Object.freeze([...OBSERVE_COUNTERS_V2, "damaged"]);
export const OBSERVE_CLASSES = Object.freeze(["baseline_drift", "grant_difference"]); // drift = classic and the seeded copy disagree; grant = an expected difference of a live shadow grant
export const OBSERVE_FIELDS = Object.freeze(["off_state", "elevated"]);
export const OBSERVE_SAMPLES_MAX = 20; // newest mismatch samples kept
export const OBSERVE_DAY_MAX = 5000; // observations taken per UTC day (each = one row written); the rest is dropped unwritten
export const OBSERVE_SKEW_MS = 5 * 60000; // a decision older than this (or from the future) is not compared
const OBSERVE_COUNT_MAX = 1e15;
const OBSERVE_TOOL = /^[A-Za-z0-9_.:\/-]{1,64}$/;
const OBSERVE_OFF = ["connection_off", "connection_disabled", "connection_expired"];
// 3f-5: refusals no grant of one connection can change (server-wide switches, the limiter, the request itself, an
// unnamed cause). Never a grant_difference; closed list, no tool policy is replayed.
export const OBSERVE_NOT_GRANTABLE = Object.freeze(["rate_limited", "bad_arguments", "code_locked", "full_app_off", "user_signin_off", "other"]);
// 3f-2 (bridge answer 4): the named reasons an observation is not compared (closed). Reported in the command's reply
// only ("why"); the stored record keeps the count.
export const OBSERVE_UNCOMPARABLE = Object.freeze(["row_changed", "bad_grant", "state_changed", "not_grantable"]);
// 3f-4 (review #453 finding 2): the instant of the newest comparison-relevant change, kept in the sync table (already
// keyed by connection; the observe table stays id-free) and written by #persist in the SAME transaction as the change itself: one mark per connection
// (its newest grant start / extension / end) and one for the gate (Stop, Resume, feature switch = any gate epoch
// move). {at}; it only moves forward. #compare reads two of them (one row each) - never the ended grants.
export const CHANGE_GATE = "chg:gate";
export const changeKey = (connection_id) => "chg:" + connection_id;
// 3f-4 (finding 3): the ONE at-issuance integrity check of a stored grant, shared by read() and #compare: at its own
// start instant, with this row's versions and the STORED gate epoch, it must be a fully valid elevation (identity,
// versions, interval, liveness at issuance, canonical patch, terms hash). -> "active" or the reason it is not.
const onFault = kind => console.warn("timed shadow decision failed", kind);
export function grantIntegrity(state, row, g, connection_id, sign) {
  return timedDecision({ ...row.profile, enabled: true }, g, {
    now: Date.parse(g.start_at), connection_id, generation: row.generation, policy_rev: row.policy_rev, sign, onFault,
    stop_epoch: state.stop_epoch, stop_active: false, feature_enabled: true, // fix 3: the STORED gate epoch
  }).reason;
}
export function observeShape(o) {
  return isObj(o) && Object.keys(o).sort().join(",") === "at,decision,generation,id,kind,reason,tool" && typeof o.id === "string" && CONN_ID.test(o.id)
    && (o.generation === null || (Number.isSafeInteger(o.generation) && o.generation >= 1)) && OBSERVE_KINDS.includes(o.kind)
    && (o.tool === null || (typeof o.tool === "string" && OBSERVE_TOOL.test(o.tool)))
    && (o.decision === "allow" || o.decision === "deny") && typeof o.reason === "string" && OBSERVE_REASONS.includes(o.reason) && (o.decision === "allow") === (o.reason === "ok") && ISO(o.at);
}
const observeEmpty = () => ({ counts: Object.fromEntries(OBSERVE_COUNTERS.map((k) => [k, 0])), day: "", day_n: 0, samples: [] });
const observeSampleOk = (x) => isObj(x) && Object.keys(x).sort().join(",") === "at,class,classic,field,kind,model,reason" && ISO(x.at) && OBSERVE_CLASSES.includes(x.class) && (x.classic === "allow" || x.classic === "deny")
  && OBSERVE_FIELDS.includes(x.field) && OBSERVE_KINDS.includes(x.kind) && VERIFIED_REASONS.includes(x.model) && OBSERVE_REASONS.includes(x.reason);
const observeStatsOk = (m) => isObj(m) && Object.keys(m).sort().join(",") === "counts,day,day_n,samples" && isObj(m.counts) && [OBSERVE_COUNTERS, OBSERVE_COUNTERS_V2, OBSERVE_COUNTERS_V1].some((l) => Object.keys(m.counts).sort().join(",") === [...l].sort().join(","))
  && Object.keys(m.counts).every((k) => Number.isSafeInteger(m.counts[k]) && m.counts[k] >= 0 && m.counts[k] <= OBSERVE_COUNT_MAX) && typeof m.day === "string" && /^(\d{4}-\d{2}-\d{2})?$/.test(m.day)
  && Number.isSafeInteger(m.day_n) && m.day_n >= 0 && m.day_n <= OBSERVE_DAY_MAX && Array.isArray(m.samples) && m.samples.length <= OBSERVE_SAMPLES_MAX && m.samples.every(observeSampleOk);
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
  // 2 = quarantined. Neither age nor release queries select it. Preserve
  // the original bytes and ID for inspection and strict direct lookups.
  quarantineReceipt: "UPDATE receipts SET protected=2 WHERE id=?",
  protectedOf: "SELECT id, at_ms, grant_id, body FROM receipts WHERE grant_id = ? AND protected = 1 LIMIT ?",
  gate: "SELECT id, body FROM epochs",
  byId: (t) => `SELECT id, body FROM ${t} WHERE id = ?`,
  anyRow: (t) => `SELECT id FROM ${t} LIMIT 1`,
  grantById: "SELECT id, connection_id, state, body FROM grants WHERE id = ?",
  grantsActive: "SELECT id, connection_id, state, body FROM grants WHERE state = ? ORDER BY due_ms",
  grantsActiveFor: "SELECT id, connection_id, state, body FROM grants WHERE connection_id = ? AND state = ?",
  expiredReceipts: "SELECT id, at_ms, protected, grant_id, body FROM receipts WHERE protected = 0 AND tombstone = 0 AND at_ms < ? ORDER BY at_ms LIMIT ?",
  oldTombstones: "SELECT id, at_ms, body FROM receipts WHERE protected = 0 AND tombstone = 1 AND at_ms < ? ORDER BY at_ms LIMIT ?",
  createSpent: "CREATE TABLE IF NOT EXISTS spent (id TEXT PRIMARY KEY) WITHOUT ROWID",
  markSpent: "INSERT OR IGNORE INTO spent (id) VALUES (?)",
  isSpent: "SELECT id FROM spent WHERE id = ?",
  dropReceipt: "DELETE FROM receipts WHERE id = ? AND protected = 0 AND tombstone = 1",
  upsertKV: (t) => `INSERT INTO ${t} (id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body`,
  upsertGrant: "INSERT INTO grants (id, connection_id, state, due_ms, body) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET connection_id = excluded.connection_id, state = excluded.state, due_ms = excluded.due_ms, body = excluded.body",
  upsertReceipt: "INSERT INTO receipts (id, at_ms, tombstone, protected, grant_id, body) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET at_ms = excluded.at_ms, tombstone = excluded.tombstone, protected = excluded.protected, grant_id = excluded.grant_id, body = excluded.body",
  insertEvent: "INSERT INTO events (id, body) VALUES (?, ?)",
  trimEvents: "DELETE FROM events WHERE rowid IN (SELECT rowid FROM events ORDER BY rowid LIMIT ?) AND rowid <= (SELECT max(rowid) FROM events) - ?",
  legacyEnded: "SELECT id, body FROM grants WHERE state='ended' AND due_ms IS NULL LIMIT ?",
  oldEnded: "SELECT id, body FROM grants WHERE state='ended' AND due_ms < ? ORDER BY due_ms LIMIT ?",
  dateEnded: "UPDATE grants SET due_ms=? WHERE id=? AND state='ended'",
  dropEnded: "DELETE FROM grants WHERE id=? AND state='ended'",
  // fix 1 item 5: seed receipts are bounded like command receipts (age from the stored creation time, tombstones keep
  // the request id refused for ever)
  createSeeds: "CREATE TABLE IF NOT EXISTS seeds (id TEXT PRIMARY KEY, at_ms INTEGER NOT NULL, tombstone INTEGER NOT NULL, body TEXT NOT NULL)",
  indexSeeds: "CREATE INDEX IF NOT EXISTS seeds_age ON seeds (tombstone, at_ms)",
  upsertSeed: "INSERT INTO seeds (id, at_ms, tombstone, body) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET at_ms = excluded.at_ms, tombstone = excluded.tombstone, body = excluded.body",
  expiredSeeds: "SELECT id, at_ms, body FROM seeds WHERE tombstone = 0 AND at_ms < ? ORDER BY at_ms LIMIT ?",
  // 3d: tombstones are dropped once no seed carrying their input could be accepted any more (snapshot window)
  oldSeedTombstones: "SELECT id, at_ms, body FROM seeds WHERE tombstone = 1 AND at_ms < ? ORDER BY at_ms LIMIT ?",
  deleteSeed: "DELETE FROM seeds WHERE id = ?",
  countRows: "SELECT COUNT(*) AS n FROM rows", // 3e: admin status (one number)
});
export const ALL_STATEMENTS = Object.freeze([
  SQL.oldTombstones, SQL.createSpent, SQL.markSpent, SQL.isSpent, SQL.dropReceipt, SQL.anyRow("spent"),
  ...["rows", "epochs", "events", ...SEED_KV].map(SQL.createKV), ...SEED_KV.flatMap((t) => [SQL.byId(t), SQL.upsertKV(t), SQL.anyRow(t)]),
  SQL.byId("seeds"), SQL.anyRow("seeds"), SQL.createSeeds, SQL.indexSeeds, SQL.upsertSeed, SQL.expiredSeeds, SQL.oldSeedTombstones, SQL.deleteSeed, SQL.createGrants, SQL.createReceipts, SQL.indexActive, SQL.indexConn,
  SQL.indexReceipts, SQL.indexReceiptGrant, SQL.gate, ...["rows", "receipts"].map(SQL.byId), ...["rows", "grants", "receipts", "events", "releases"].map(SQL.anyRow),
  SQL.grantById, SQL.grantsActive, SQL.grantsActiveFor, SQL.expiredReceipts, ...["rows", "epochs"].map(SQL.upsertKV),
  SQL.createReleases, SQL.nextRelease, SQL.enqueueRelease, SQL.deleteRelease, SQL.protectedOf, SQL.quarantineReceipt,
  SQL.upsertGrant, SQL.upsertReceipt, SQL.insertEvent, SQL.countRows,
  SQL.trimEvents, SQL.legacyEnded, SQL.oldEnded, SQL.dateEnded, SQL.dropEnded,
  SQL.createKV(OBSERVE_TABLE), SQL.byId(OBSERVE_TABLE), SQL.upsertKV(OBSERVE_TABLE), // 3f-1
]);

class Corrupt extends Error {}
export function mirrorShape(o, now) {
  if (!isObj(o) || !MIRROR_KINDS.includes(o.kind) || !ISO(o.observed_at) || Date.parse(o.observed_at) > now + 60000) return false;
  const keys = Object.keys(o).sort().join(",");
  if (o.kind === "stop" || o.kind === "resume") return keys === "kind,observed_at,stop_at" && ISO(o.stop_at) && Date.parse(o.stop_at) <= Date.parse(o.observed_at);
  // review item 5: a verified snapshot of classic's gate (paused since stop_at, or open = stop_at null), sent by the reconcile
  // re-review item 5: source_at = the permissions document's own last-write stamp (the VERSION the gate was read from);
  // observed_at is only when it was read. A snapshot without a version is not accepted at all.
  if (o.kind === "gate") return keys === "kind,observed_at,paused,source_at,stop_at" && typeof o.paused === "boolean" && ISO(o.source_at) && Date.parse(o.source_at) <= Date.parse(o.observed_at)
    && (o.paused ? ISO(o.stop_at) && Date.parse(o.stop_at) <= Date.parse(o.source_at) : o.stop_at === null);
  if (o.kind === "reset") return keys === "id,kind,live,observed_at" && CONN_ID.test(o.id) && typeof o.live === "boolean";
  // re-review item 4: a reconcile delete names the grant it was decided for (the listing's key, "generation.seq")
  if (keys === "grant,id,kind,observed_at") return o.kind === "delete" && CONN_ID.test(o.id) && typeof o.grant === "string" && o.grant.length <= 64 && /^\d+\.\d+(_\d+\.\d+)*$/.test(o.grant);
  return keys === "id,kind,observed_at" && CONN_ID.test(o.id);
}
export function mirrorRid(o) {
  if (o.kind === "stop" || o.kind === "resume") return `mirror:${o.kind}:all:${Date.parse(o.stop_at)}:${Date.parse(o.observed_at)}`;
  const t = o.observed_at;
  // reset: the live flag is part of the id (owner decision 2026-12-17): the same reset with the OTHER flag is another
  // request, and the object refuses it (request_id_reused) instead of replaying the first result
  const tail = o.kind === "reset" ? `:${o.live ? "live" : "gone"}` : o.kind === "gate" ? `:${o.paused ? Date.parse(o.stop_at) : "open"}` : o.kind === "delete" && typeof o.grant === "string" ? `:g${o.grant}` : "";
  return `mirror:${o.kind}:${o.id || "all"}:${Date.parse(t)}${tail}`;
}

// 3b-2 fix: the plain logic class (importable by Node tests). The bound Durable Object is TimedShadow in
// timed-shadow-entry.js: it extends DurableObject (cloudflare:workers) for RPC and delegates read/command here.
export class TimedShadowCore {
  // ctx.storage.sql + ctx.storage.transactionSync (Cloudflare SQLite DO API). opts.now / opts.limits are for tests
  // and the later binding; the clock is read once per command and handed to the pure reducer.
  #sign;
  #historyDays;
  #spent(id) { return typeof id === "string" && this.#rows(SQL.isSpent,id).length !== 0; }
  constructor(ctx, env, opts = {}) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.clock = typeof opts.now === "function" ? opts.now : () => Date.now();
    this.limits = {...opts.limits};
    const secret=env?.TIMED_FINGERPRINT_KEY;
    if (typeof secret === "string" && secret.trim().length>=32) {
      this.#sign = text => createHmac("sha256",secret).update(text).digest("hex");
    }
    const days=Number(env?.TIMED_HISTORY_DAYS);
    if(Number.isInteger(days) && days>=1 && days<=LIMIT_CEILINGS.HISTORY_DAYS_CEILING)this.limits.history_days=days;
    this.#historyDays=resolveLimits(this.limits).history_days;
    this.sql.exec(SQL.createSpent);
    for (const t of ["rows", "epochs", "events", ...SEED_KV, OBSERVE_TABLE]) this.sql.exec(SQL.createKV(t));
    this.observeDropped = 0; // 3f-1: observations dropped without a write (refused shape, daily budget); added to the stored count by the next write
    for (const q of [SQL.createSeeds, SQL.indexSeeds, SQL.createGrants, SQL.createReceipts, SQL.indexActive, SQL.indexConn, SQL.indexReceipts, SQL.indexReceiptGrant, SQL.createReleases]) this.sql.exec(q);
  }

  // No public surface: only the Worker-held binding's RPC methods (later) may reach the records.
  async fetch() { return new Response("not found", { status: 404 }); }

  #rows(q, ...args) { return this.sql.exec(q, ...args).toArray(); }
  #lastReconcile() {
    const rows = this.#rows(SQL.byId("sync"), RECON_MARK);
    if (!rows.length) return null;
    const m = this.#parse(rows[0].body);
    if (!isObj(m) || !ISO(m.at) || !reconSummaryOk(m.summary)) throw new Corrupt("bad_sync");
    const keys = Object.keys(m).sort().join(",");
    if (keys === "at,summary") m.last_success_at = reconcileOutcome(m.summary) === "success" ? m.at : null;
    else if (keys !== "at,last_success_at,summary" || (m.last_success_at !== null && !ISO(m.last_success_at))) throw new Corrupt("bad_sync");
    return m;
  }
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
      for (const t of ["rows", "grants", "receipts", "spent", "events", "releases", ...SEED_TABLES]) if (this.#rows(SQL.anyRow(t)).length) throw new Corrupt("no_gate");
      return { raw: emptyState(), bodies, fresh: true };
    }
    if (gates.length !== 1 || gates[0].id !== GATE) throw new Corrupt("bad_gate");
    const gate = this.#parse(gates[0].body);
    if (!isObj(gate) || ["rows", "grants", "receipts", "spent_ids"].some((k) => own(gate, k))) throw new Corrupt("bad_gate");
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
    // 3f-4: when this change was recorded = the newest stamp of its own events (every reducer change emits one)
    let evAt = -Infinity;
    for (const ev of events) if (ev && ISO(ev.recorded_at)) evAt = Math.max(evAt, Date.parse(ev.recorded_at));
    const recAt = () => (Number.isFinite(evAt) ? evAt : this.#nowMs());
    const changes = new Map(); // mark id -> instant (ms)
    const note = (k, ms) => { if (Number.isFinite(ms) && !(changes.get(k) >= ms)) changes.set(k, ms); };
    if (bodies.epochs.get(GATE) !== gateBody) {
      this.sql.exec(SQL.upsertKV("epochs"), GATE, gateBody);
      let old = null;
      try { old = bodies.epochs.has(GATE) ? JSON.parse(bodies.epochs.get(GATE)) : null; } catch { old = null; }
      if (!isObj(old) || ["stop_epoch", "stop_active", "feature_enabled"].some((k) => old[k] !== gate[k])) note(CHANGE_GATE, recAt());
    }
    for (const [id, rec] of Object.entries(rows)) { const b = JSON.stringify(rec); if (bodies.rows.get(id) !== b) this.sql.exec(SQL.upsertKV("rows"), id, b); }
    for (const [id, rec] of Object.entries(receipts)) if (bodies.receipts.get(id) !== JSON.stringify(rec)) this.#putReceipt(id, rec, state);
    for (const [id, g] of Object.entries(grants)) {
      const b = JSON.stringify(g);
      if (bodies.grants.get(id) === b) continue;
      const due = g.state === "ended" ? Math.max(Date.parse(g.recorded_at), Date.parse(g.ended_at))
        : typeof g.effective_end_at === "string" ? Date.parse(g.effective_end_at) : null;
      this.sql.exec(SQL.upsertGrant, id, g.connection_id, g.state, Number.isFinite(due) ? due : null, b);
      const before = bodies.grants.has(id) ? JSON.parse(bodies.grants.get(id)).state : null;
      // fix 5: leaving "active" queues ONE row; the flags are released later in bounded batches (#release). A grant
      // never becomes active again (no resurrection), and receipts written with an active grant get the flag at write.
      if (before === "active" && g.state !== "active") this.sql.exec(SQL.enqueueRelease, id);
      // 3f-4: an ended grant changed the connection at its end instant (and when that was recorded, if later: a
      // lapsed cutoff recorded late is still a change of the stored state); a started / extended one when recorded
      note(changeKey(g.connection_id), g.state === "active" ? Math.max(recAt(), before === null && ISO(g.start_at) ? Date.parse(g.start_at) : -Infinity)
        : Math.max(ISO(g.ended_at) ? Date.parse(g.ended_at) : -Infinity, ISO(g.recorded_at) ? Date.parse(g.recorded_at) : recAt()));
    }
    for (const [k, ms] of changes) {
      if (!(this.#changeAt(k) >= ms)) this.sql.exec(SQL.upsertKV("sync"), k, JSON.stringify({ at: new Date(ms).toISOString() }));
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
  #skipped(n = 0) {
    const body = this.#rows(SQL.byId("sync"), "maintenance_skipped")[0]?.body;
    const prior = Number(body);
    const total = Math.min(Number.MAX_SAFE_INTEGER, (Number.isSafeInteger(prior) && prior >= 0 ? prior : 0) + n);
    if (n) this.sql.exec(SQL.upsertKV("sync"), "maintenance_skipped", String(total));
    return total;
  }

  // Only for background maintenance. Direct #load still refuses corruption.
  #maintenanceReceipt(r) {
    let rec;
    try { rec = JSON.parse(r.body); } catch { /* malformed historical data */ }
    // Maintenance needs the envelope and grant link, not an action-specific
    // replay. Preserve legacy receipts whose readable link has gone stale.
    if (isObj(rec) && ISO(rec.at) && typeof rec.fp === "string" && /^(?:[0-9a-f]{32}|h1:[0-9a-f]{64})$/.test(rec.fp)) {
      const keys = Object.keys(rec).sort().join(",");
      if (rec.tombstone === true && keys === "at,fp,tombstone") return rec;
      if (keys === "at,fp,receipt" && isObj(rec.receipt) && rec.receipt.request_id === r.id &&
          rec.receipt.at === rec.at && typeof rec.receipt.ok === "boolean" &&
          (!own(rec.receipt,"grant_id") || typeof rec.receipt.grant_id === "string")) return rec;
    }
    this.sql.exec(SQL.quarantineReceipt, r.id);
    return null;
  }

  #release(state, now) {
    if (!validClock(now)) return 0;
    const horizon = now - resolveLimits(this.limits).receipt_days * 86400000;
    let budget = RELEASE_BATCH, n = 0, skipped = 0;
    for (let i = 0; i < RELEASE_BATCH && budget > 0; i++) {
      const q = this.#rows(SQL.nextRelease);
      if (q.length === 0) break;
      const gid = q[0].id;
      if (parseGrantId(gid) === null) { this.sql.exec(SQL.deleteRelease, gid); skipped++; continue; }
      if (this.#grantActive(gid, state)) { this.sql.exec(SQL.deleteRelease, gid); continue; } // damaged queue entry
      const take = budget;
      const rs = this.#rows(SQL.protectedOf, gid, take);
      for (const r of rs) {
        const rec = this.#maintenanceReceipt(r);
        if (!rec) { skipped++; continue; }
        const born = Date.parse(rec.at);
        if (!this.#grantActive(this.#linkOf(rec), state) && born < horizon && born <= now) {
          this.#putReceipt(r.id, { fp: rec.fp, at: rec.at, tombstone: true }, state); n += 1;
        } else this.#putReceipt(r.id, rec, state); // flag re-derived (0 unless its body's grant is active)
      }
      budget -= rs.length;
      if (rs.length < take) this.sql.exec(SQL.deleteRelease, gid); // none left for this grant
    }
    if (skipped) this.#skipped(skipped);
    return n;
  }

  // Only from a non-replay transaction. Keep a key-only uniqueness index:
  // legacy opaque IDs have no verifiable age and must never run again.
  #trimHistory(state, now) {
    this.sql.exec(SQL.trimEvents, COMPACT_BATCH, EVENT_HISTORY);
    // Reuse (state,due_ms) for ended rows. Backfill old NULLs incrementally.
    const cutoff = now - this.#historyDays * DAY_MS;
    const tombCutoff = cutoff - resolveLimits(this.limits).receipt_days * DAY_MS;
    let skipped = 0;
    for (const r of this.#rows(SQL.oldTombstones,tombCutoff,COMPACT_BATCH)) {
      const rec = this.#maintenanceReceipt(r);
      if (!rec) { skipped++; continue; }
      if (rec.tombstone !== true || Date.parse(rec.at) !== r.at_ms) {
        this.#putReceipt(r.id,rec,state); skipped++; continue;
      }
      this.sql.exec(SQL.markSpent,r.id);
      this.sql.exec(SQL.dropReceipt,r.id);
    }
    const batch = this.#rows(SQL.legacyEnded, COMPACT_BATCH);
    if (batch.length < COMPACT_BATCH) batch.push(...this.#rows(SQL.oldEnded, cutoff, COMPACT_BATCH - batch.length));
    const active = new Set(state.active_ids);
    for (const {id, body} of batch) {
      // Bad historical bytes must not disable live commands or be deleted.
      let grant;
      try { grant = JSON.parse(body); } catch { /* quarantine below */ }
      if (active.has(id) || grant?.state !== "ended" || grant.grant_id !== id || !ISO(grant.recorded_at) || !ISO(grant.ended_at)) {
        this.sql.exec(SQL.dateEnded, Number.MAX_SAFE_INTEGER, id);
        skipped++;
        continue;
      }
      const at = Math.max(Date.parse(grant.recorded_at), Date.parse(grant.ended_at));
      if (at < cutoff) this.sql.exec(SQL.dropEnded, id);
      else this.sql.exec(SQL.dateEnded, at, id);
    }
    return skipped;
  }

  #compact(state, now) {
    if (!validClock(now)) return 0;
    let skipped = this.#trimHistory(state, now);
    const horizon = now - resolveLimits(this.limits).receipt_days * 86400000;
    let n = 0;
    for (const r of this.#rows(SQL.expiredReceipts, horizon, COMPACT_BATCH)) {
      const rec = this.#maintenanceReceipt(r);
      if (!rec) { skipped++; continue; }
      const born = Date.parse(rec.at);
      const gid = this.#linkOf(rec);
      if (born !== r.at_ms || rec.tombstone === true || gid !== (r.grant_id ?? null)) { this.#putReceipt(r.id, rec, state); continue; } // stale index: repair
      if (!(born < horizon) || born > now) continue;
      if (this.#grantActive(gid, state)) { this.#putReceipt(r.id, rec, state); continue; } // protected now: flag it
      this.#putReceipt(r.id, { fp: rec.fp, at: rec.at, tombstone: true }, state);
      n += 1;
    }
    if (skipped) this.#skipped(skipped);
    return n;
  }

  // ---------- step 3c fix 1: strict stored shapes (sync marks, default mark, seed receipts) ----------
  // review of 3e, item 2: SEEDED = a seed command was accepted. The first accepted seed always writes the default
  // mark; nothing else does. A gate alone (written by any command of the generic path) is not a seeded object.
  #seeded() { return this.#rows(SQL.byId("sync"), DEFAULT_MARK).length > 0; }
  // ms of the newest agreeing gate snapshot noted (SNAP_MARK); -Infinity = none
  #snapMs() {
    const r = this.#rows(SQL.byId("sync"), SNAP_MARK);
    if (!r.length) return -Infinity;
    const m = this.#parse(r[0].body);
    if (!isObj(m) || Object.keys(m).sort().join(",") !== "at,snap" || !ISO(m.snap) || !ISO(m.at)) throw new Corrupt("bad_sync");
    return Date.parse(m.snap);
  }
  #syncMark(id) {
    const r = this.#rows(SQL.byId("sync"), id);
    if (!r.length) return null;
    const m = this.#parse(r[0].body);
    if (!isObj(m)) throw new Corrupt("bad_sync");
    if (id === STOP_MARK) {
      // review item 5: seen = the instant of the newest gate observation applied (a Stop's stop_at, a Resume's / a gate
      // snapshot's observed_at); optional in marks written before it existed (then = stop_at)
      // fourth review: pend = true (only with state "resumed") = classic is KNOWN OPEN after this Stop (a later open
      // document was noted), but the Stop's Resume has not been processed: the grants are settled through stop_at only
      if (Object.keys(m).some((k) => !["stop_at", "state", "epoch", "at", "seen", "pend"].includes(k)) || Object.keys(m).length !== 4 + (own(m, "seen") ? 1 : 0) + (own(m, "pend") ? 1 : 0) || (own(m, "seen") && !ISO(m.seen))
        || (own(m, "pend") && (m.pend !== true || m.state !== "resumed"))
        || !ISO(m.stop_at) || !["stopped", "resumed", "gap"].includes(m.state) || !Number.isSafeInteger(m.epoch) || m.epoch < 0 || !ISO(m.at)) throw new Corrupt("bad_sync");
      return m;
    }
    if (id === DEFAULT_MARK) {
      // fix 2: last OBSERVATION (snapshot_at) vs last CHANGE (changed_at) of the shared default; "ambiguous" = two
      // observations at the same time disagreed (inherited rows are not comparable until a newer observation)
      if (Object.keys(m).length !== 5 || Object.keys(m).some((k) => !["snapshot_at", "changed_at", "tier", "state", "at"].includes(k)) || !ISO(m.snapshot_at) || !ISO(m.changed_at)
        || Date.parse(m.changed_at) > Date.parse(m.snapshot_at) || !TIERS_OK.includes(m.tier) || !["synced", "ambiguous"].includes(m.state) || !ISO(m.at)) throw new Corrupt("bad_sync");
      return m;
    }
    const synced = m.state === "synced";
    // review item 6: lifecycle = true marks an observation written by a mirrored reset / delete (not by a seed): a seed
    // may replace it only with classic content that is provably newer (its source_at), see #seed
    // re-review item 6: src = the newest classic SOURCE VERSION this row has taken on (a mirrored reset / delete: its
    // observation instant = the committing document's stamp; a seed: its source_at). It never goes back, it outlives
    // the lifecycle flag, and it is what later seeds AND later-delivered lifecycle observations are ordered by.
    if (Object.keys(m).some((k) => !["snapshot_at", "digest", "state", "reason", "generation", "at", "lifecycle", "src"].includes(k)) || (own(m, "lifecycle") && m.lifecycle !== true) || (own(m, "src") && !ISO(m.src)) || !ISO(m.snapshot_at) || !ISO(m.at)
      || (!synced && m.state !== "unsynchronized") || typeof m.digest !== "string" || !(DIGEST.test(m.digest) || (!synced && m.digest === "uncomparable"))
      || !(synced ? isVersion(m.generation) : m.generation === null || isVersion(m.generation))
      || (synced ? own(m, "reason") : typeof m.reason !== "string" || !m.reason)) throw new Corrupt("bad_sync");
    return m;
  }
  // Why a connection may not be compared / elevated now (null = fine). Its mark must belong to its CURRENT generation;
  // an inherited row whose last seed is older than the applied default must be re-seeded first.
  #syncBlock(id, row) {
    const sm = this.#syncMark(STOP_MARK); // 3d: a missed Stop / Resume = the whole gate is not comparable
    if (sm && sm.state === "gap") return "unsynchronized";
    const m = this.#syncMark(id);
    if (!m) return row && !row.deleted ? "unsynchronized" : null; // fix 2: a live row without sync evidence is never compared
    if (m.state !== "synced") return "unsynchronized";
    if (!row || m.generation !== row.generation) throw new Corrupt("sync_generation");
    const dm = this.#syncMark(DEFAULT_MARK);
    if (dm && inheritsTier(row) && (dm.state !== "synced" || Date.parse(m.snapshot_at) < Date.parse(dm.changed_at))) return "unsynchronized";
    return null;
  }
  #seedReceipt(body, rid) {
    const p = this.#parse(body);
    if (!isObj(p) || typeof p.fp !== "string" || !ISO(p.at)) throw new Corrupt("bad_seed_receipt");
    if (own(p, "tombstone")) { if (p.tombstone !== true || Object.keys(p).length !== 3) throw new Corrupt("bad_seed_receipt"); return p; }
    const r = p.result;
    if (Object.keys(p).some((k) => !["fp", "at", "result"].includes(k)) || !isObj(r) || Object.keys(r).some((k) => !SEED_RESULT_KEYS.includes(k))
      || r.ok !== true || r.shadow_only !== true || r.action !== "seed" || r.request_id !== rid || !ISO(r.snapshot_at) || !isObj(r.results) || !isObj(r.counts) || !Array.isArray(r.settled)
      || (own(r, "noop") && r.noop !== true)) throw new Corrupt("bad_seed_receipt");
    // fix 2: nested data too - outcomes per connection id, counts that are exactly those outcomes, canonical grant ids
    const ids = Object.keys(r.results);
    if (ids.length < 1 || !ids.every((k) => CONN_ID.test(k) && SEED_OUTCOMES.includes(r.results[k]))) throw new Corrupt("bad_seed_receipt");
    const want = {};
    for (const k of ids) want[r.results[k]] = (want[r.results[k]] || 0) + 1;
    const ck = Object.keys(r.counts);
    if (ck.length !== Object.keys(want).length || !ck.every((k) => Number.isSafeInteger(r.counts[k]) && r.counts[k] === want[k])) throw new Corrupt("bad_seed_receipt");
    if (new Set(r.settled).size !== r.settled.length || !r.settled.every((g) => typeof g === "string" && parseGrantId(g) !== null)) throw new Corrupt("bad_seed_receipt");
    return p;
  }
  // bounded: at most COMPACT_BATCH seed receipts per pass become tombstones {fp, at, tombstone}; age from the body
  #compactSeeds(now) {
    if (!validClock(now)) return 0;
    const horizon = now - resolveLimits(this.limits).receipt_days * 86400000;
    let n = 0;
    for (const r of this.#rows(SQL.expiredSeeds, horizon, COMPACT_BATCH)) {
      const p = this.#seedReceipt(r.body, r.id);
      const born = Date.parse(p.at);
      if (born !== r.at_ms || p.tombstone === true) { this.sql.exec(SQL.upsertSeed, r.id, born, p.tombstone === true ? 1 : 0, r.body); continue; } // stale index: repair
      if (!(born < horizon) || born > now) continue;
      this.sql.exec(SQL.upsertSeed, r.id, born, 1, JSON.stringify({ fp: p.fp, at: p.at, tombstone: true }));
      n += 1;
    }
    // 3d tombstone cap: a seed with an unknown id older than the window is refused (snapshot_expired), and a receipt
    // is written after its snapshot. So once a tombstone is 2 windows old, no request carrying its input
    // can be accepted again: dropping it cannot let that request run twice. Bounded: COMPACT_BATCH per pass.
    for (const r of this.#rows(SQL.oldSeedTombstones, now - 2 * resolveLimits(this.limits).receipt_days * DAY_MS, COMPACT_BATCH)) {
      const p = this.#seedReceipt(r.body, r.id);
      if (p.tombstone !== true || Date.parse(p.at) !== r.at_ms || !(r.at_ms < now - 2 * resolveLimits(this.limits).receipt_days * DAY_MS)) continue;
      this.sql.exec(SQL.deleteSeed, r.id); n += 1;
    }
    return n;
  }

  // One shadow command (start / extend / end / expire / reconcile / permanent_edit / reset / delete / revoke / stop /
  // resume / disable_feature / enable_feature) -> { ok, shadow_only, receipt, events, compacted } or unavailable.
  command(action) {
    const now = this.clock();
    const a = isObj(action) ? action : {};
    if (a.type === "seed") return this.#seed(a, now); // step 3c (not a reducer action: rows come from classic)
    if (a.type === "mirror") return this.#mirror(a, now); // step 3d (a committed classic lifecycle change)
    if (a.type === "observe") return this.#observe(a, now); // step 3f-1 (a sampled, already-made classic decision; counters only)
    if (a.type === "status") { // step 3e: READ-ONLY numbers for the admin status route (no ids, no profiles)
      try {
        if (Object.keys(a).length !== 1) return { ok: false, shadow_only: true, receipt: { ok: false, code: "bad_request" } };
        const L = this.#load({ rowIds: [], grants: "all" });
        const bulk_rows = resolveLimits(this.limits).bulk_rows;
        if (L.fresh) return { ok: true, shadow_only: true, seeded: false, rows: 0, live_grants: 0, connections_with_grant: 0, bulk_rows, gate: null, last_reconcile: null, maintenance_skipped: 0, observe: this.#observeView() };
        if (!loadState(L.raw).ok) return unavailable("corrupt_state");
        const gm = this.#syncMark(STOP_MARK);
        const seenMs = Math.max(gm ? Date.parse(own(gm, "seen") ? gm.seen : gm.stop_at) : -Infinity, this.#snapMs());
        const gate = { stop_active: L.raw.stop_active === true, stop_epoch: L.raw.stop_epoch, feature_enabled: L.raw.feature_enabled === true,
          state: gm ? (gm.pend === true ? "gap" : gm.state) : null, stop_at: gm ? gm.stop_at : null, seen: Number.isFinite(seenMs) ? new Date(seenMs).toISOString() : null };
        const last = this.#lastReconcile();
        const n = this.#rows(SQL.countRows);
        return { ok: true, shadow_only: true, seeded: this.#seeded(), maintenance_skipped: this.#skipped(), rows: Number(n.length ? n[0].n : 0), live_grants: L.raw.active_ids.length,
          connections_with_grant: new Set(L.raw.active_ids.map((gid) => L.raw.grants[gid].connection_id)).size, bulk_rows, gate, last_reconcile: last, observe: this.#observeView() };
      } catch (e) { return unavailable(e instanceof Corrupt ? e.message : "read_error"); }
    }
    if (a.type === "feature") { // step 3e-3: the shadow's own feature switch, by the admin route
      // { type, request_id, enabled }. The caller names no epoch: the object reads its CURRENT gate epoch inside this
      // transaction and hands the reducer enable_feature (bound to that epoch) or disable_feature (ends the live
      // grants: ended, not deleted; nothing is ever recreated). An identical retry is answered from the recorded
      // receipt BEFORE the reducer is asked (its epoch has moved since); the same id for the other direction is refused.
      const no = (c) => ({ ok: false, shadow_only: true, receipt: { ok: false, code: c }, events: 0, compacted: 0 });
      if (!validClock(now)) return no("bad_clock");
      if (Object.keys(a).sort().join(",") !== "enabled,request_id,type" || typeof a.enabled !== "boolean" || typeof a.request_id !== "string" || !/^admin:[A-Za-z0-9][A-Za-z0-9._-]{7,99}$/.test(a.request_id)) return no("bad_request");
      const type = a.enabled ? "enable_feature" : "disable_feature";
      let out;
      try {
        this.storage.transactionSync(() => {
          const L = this.#load({ rowIds: [], grants: "all", receiptId: a.request_id });
          if (this.#spent(a.request_id)) { out=no("request_expired"); return; }
          if (L.fresh || !this.#seeded()) { out = no("not_seeded"); return; } // not seeded: nothing is written, seed first
          if (!loadState(L.raw).ok) throw new Corrupt("corrupt_state");
          if (this.#rows(SQL.byId("seeds"), a.request_id).length) { out = no("request_id_reused"); return; }
          if (L.bodies.receipts.has(a.request_id)) {
            const rec = L.raw.receipts[a.request_id];
            const born = isObj(rec) ? Date.parse(rec.at) : NaN;
            if (!isObj(rec) || rec.tombstone === true || !(now - born < resolveLimits(this.limits).receipt_days * DAY_MS) || born > now) out = no("request_expired");
            else if (!isObj(rec.receipt) || rec.receipt.action !== type ||
                rec.fp!==fingerprint(a,this.#sign,"feature")) out = no("request_id_reused");
            else out = { ok: rec.receipt.ok === true, shadow_only: true, replay: true, receipt: JSON.parse(JSON.stringify(rec.receipt)), events: 0, compacted: 0 };
            return;
          }
          const r = applyTimed(L.raw, a.enabled ? { type, request_id: a.request_id, expected_epoch: L.raw.stop_epoch, actor_ref: "admin" } : { type, request_id: a.request_id, actor_ref: "admin" }, { now, limits: this.limits, sign:this.#sign, indexedHistory:true });
          if(r.state.receipts[a.request_id])r.state.receipts[a.request_id].fp=fingerprint(a,this.#sign,"feature");
          if (r.receipt && r.receipt.code === "corrupt_state") throw new Corrupt("corrupt_state");
          if (!loadState(r.state).ok) throw new Corrupt("feature_integrity");
          let compacted = this.#release(r.state, now);
          this.#persist(L.bodies, r.state, r.events);
          compacted += this.#compact(r.state, now);
          out = { ok: r.receipt && r.receipt.ok === true, shadow_only: true, receipt: r.receipt, events: r.events.length, compacted };
        });
      } catch (e) { return unavailable(e instanceof Corrupt ? e.message : "storage_error"); }
      return out;
    }
    if (a.type === "reconcile_note") { // step 3e: the reconcile leaves its last summary (counts / codes) for the status route
      const no = (c) => ({ ok: false, shadow_only: true, receipt: { ok: false, code: c } });
      try {
        if (!validClock(now)) return no("bad_clock");
        if (Object.keys(a).sort().join(",") !== "summary,type" || !reconSummaryOk(a.summary)) return no("bad_request");
        let out;
        this.storage.transactionSync(() => {
          const L = this.#load({ rowIds: [], grants: "none" });
          if (L.fresh || !this.#seeded()) { out = no("not_seeded"); return; } // an unseeded object is left as it is
          const at = new Date(now).toISOString();
          const summary = Object.fromEntries(Object.keys(a.summary).sort().map((k) => [k, a.summary[k]]));
          const last_success_at = reconcileOutcome(summary) === "success" ? at : (this.#lastReconcile()?.last_success_at ?? null);
          this.sql.exec(SQL.upsertKV("sync"), RECON_MARK, JSON.stringify({ at, last_success_at, summary }));
          out = { ok: true, shadow_only: true, noted: true };
        });
        return out;
      } catch (e) { return unavailable(e instanceof Corrupt ? e.message : "storage_error"); }
    }
    if (a.type === "active_connections") { // step 3d reconcile: READ-ONLY, connections holding an active shadow grant
      try {
        if (Object.keys(a).length !== 1) return { ok: false, shadow_only: true, receipt: { ok: false, code: "bad_request" } };
        const L = this.#load({ rowIds: [], grants: "all" });
        // 3d review items 2 + 4: the listing also states this object's seed limit (rows per seed command) and, per
        // connection, which grant(s) are outstanding ("generation.seq", server-derived numbers only), so the reconcile
        // can split its window and tell a NEW grant of a returned connection from the one it already asked to end
        const bulk_rows = resolveLimits(this.limits).bulk_rows;
        if (L.fresh) return { ok: true, shadow_only: true, ids: [], bulk_rows, grants: {}, gate: null };
        // review item 5: the shadow gate, so the reconcile can compare it with classic's `paused`
        const gm = this.#syncMark(STOP_MARK);
        const gate = { stop_active: L.raw.stop_active === true, state: gm ? (gm.pend === true ? "gap" : gm.state) : null, stop_at: gm ? gm.stop_at : null, seen: ((ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null))(Math.max(gm ? Date.parse(own(gm, "seen") ? gm.seen : gm.stop_at) : -Infinity, this.#snapMs())) }; // seen = the newest gate version held (round 3 item 5a)
        const by = new Map();
        for (const gid of L.raw.active_ids) {
          const c = L.raw.grants[gid].connection_id, p = parseGrantId(gid);
          if (!by.has(c)) by.set(c, []);
          by.get(c).push(p ? `${p.generation}.${p.seq}` : "?");
        }
        const ids = [...by.keys()].sort();
        return { ok: true, shadow_only: true, ids, bulk_rows, grants: Object.fromEntries(ids.map((c) => [c, by.get(c).sort().join("_")])), gate };
      } catch (e) { return unavailable(e instanceof Corrupt ? e.message : "read_error"); }
    }
    let out;
    try {
      this.storage.transactionSync(() => {
        const L = this.#load({ rowIds: [a.id], grants: "all", grantId: a.grant_id, receiptId: a.request_id });
        if (!L.fresh && !loadState(L.raw).ok) throw new Corrupt("corrupt_state");
        const replay = typeof a.request_id === "string" && L.bodies.receipts.has(a.request_id);
        const no = (c) => { out = { ok: false, shadow_only: true, receipt: { ok: false, code: c }, events: 0, compacted: 0 }; };
        // fix 1 item 4: ONE request-id namespace - an id used by a seed is never accepted by a command (zero writes)
        if (this.#spent(a.request_id)) return no("request_expired");
        if (!replay && typeof a.request_id === "string" && this.#rows(SQL.byId("seeds"), a.request_id).length) return no("request_id_reused");
        // review of 3e: commands of the admin grants route (request ids "admin:...")
        const adminGrant = typeof a.request_id === "string" && a.request_id.startsWith("admin:") && ["start", "extend", "end"].includes(a.type);
        // item 2: on an object no seed command was accepted by, an admin grant command writes NOTHING (no gate, no
        // receipt): "not_seeded" is not an outcome of the request, it may be sent again once the object is seeded
        if (!replay && adminGrant && (L.fresh || !this.#seeded())) return no("not_seeded");
        // fix 1 item 2: no grant is issued or extended on a connection that is not verified in sync with classic
        if (!replay && (a.type === "start" || a.type === "extend") && typeof a.id === "string") {
          const why = this.#syncBlock(a.id, own(L.raw.rows, a.id) ? L.raw.rows[a.id] : null);
          if (why) {
            // item 1: for the admin route this refusal is DEFINITIVE: it is recorded under the request id (the
            // model's own fingerprint of the command + the refusal) in this transaction. The identical request sent
            // again - also after the connection is back in sync - gets this refusal, never a grant; the same id
            // with other content is request_id_reused (the model's replay check).
            if (adminGrant && validClock(now)) {
              const at = new Date(now).toISOString();
              const receipt = { ok: false, action: a.type, request_id: a.request_id, at, code: why, error: "" };
              Object.defineProperty(L.raw.receipts, a.request_id, { value: { fp: fingerprint(action,this.#sign), at, receipt }, writable: true, enumerable: true, configurable: true });
              if (!loadState(L.raw).ok) throw new Corrupt("refusal_integrity");
              this.#persist(L.bodies, L.raw, []);
              out = { ok: false, shadow_only: true, receipt: JSON.parse(JSON.stringify(receipt)), events: 0, compacted: 0 };
              return;
            }
            return no(why);
          }
        }
        const r = applyTimed(L.raw, action, { now, limits: this.limits, sign:this.#sign, indexedHistory:true });
        if (r.receipt && r.receipt.code === "corrupt_state") throw new Corrupt("corrupt_state");
        let compacted = 0;
        if (!replay) { // a replay is answered READ-ONLY
          // fix 5: release grants queued by EARLIER commands first, so a command that ends grants itself only writes
          // O(1) rows per grant (independent of how many receipts they protect)
          if (!L.fresh) compacted = this.#release(r.state, now);
          this.#persist(L.bodies, r.state, r.events);
          if (typeof a.id === "string" && own(L.raw.rows, a.id) && own(r.state.rows, a.id) && r.state.rows[a.id].generation !== L.raw.rows[a.id].generation) {
            const m = this.#syncMark(a.id); // fix 2: a reset / delete moves the generation; its sync evidence follows it
            if (m) this.sql.exec(SQL.upsertKV("sync"), a.id, JSON.stringify({ ...m, generation: r.state.rows[a.id].generation }));
          }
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
    // Review item 6: source_at (optional) = when classic's document that these rows were read from was last WRITTEN
    // (its own stamp), as opposed to snapshot_at = when it was read. A row whose last observation is a mirrored
    // reset / delete is replaced only by content written at or after that observation; a seed without source_at
    // cannot prove that and leaves such rows alone ("stale_snapshot"). Rows last observed by a seed are unaffected.
    if (a.source_at !== undefined && (typeof a.source_at !== "string" || !ISO(a.source_at) || Date.parse(a.source_at) > snapMs)) return refuse("bad_source_at");
    const srcMs = a.source_at === undefined ? NaN : Date.parse(a.source_at);
    const max = resolveLimits(this.limits).bulk_rows;
    if (!Array.isArray(a.rows) || a.rows.length < 1 || a.rows.length > max) return refuse("bad_rows");
    const ids = [];
    for (const r of a.rows) {
      if (!isObj(r) || typeof r.id !== "string" || !CONN_ID.test(r.id) || Object.keys(r).some((k) => k !== "id" && k !== "classic")) return refuse("bad_rows");
      ids.push(r.id);
    }
    if (new Set(ids).size !== ids.length) return refuse("duplicate_id");
    let fp;
    try { fp = fingerprint({ snapshot_at: a.snapshot_at, default_tier: a.default_tier, rows: a.rows, ...(a.source_at === undefined ? {} : { source_at: a.source_at }) },this.#sign,"seed"); } catch { return refuse("bad_rows"); }
    let out;
    try {
      this.storage.transactionSync(() => {
        // fix 1 item 4: the gate is checked BEFORE any cached result (a seeds-only store is damaged, never replayed)
        const L = this.#load({ rowIds: ids, grants: "all" });
        const raw = L.raw;
        if (!L.fresh && !loadState(raw).ok) throw new Corrupt("corrupt_state");
        const prev = this.#rows(SQL.byId("seeds"), a.request_id);
        if (prev.length) { // replay: stored result (validated), zero writes
          const p = this.#seedReceipt(prev[0].body, a.request_id);
          // fix 3: a stored result is returned only for THIS input: same snapshot time and exactly the same connection ids
          if (p.fp === fp && p.tombstone !== true) {
            const got = Object.keys(p.result.results);
            if (p.result.snapshot_at !== a.snapshot_at || got.length !== ids.length || !ids.every((x) => own(p.result.results, x))) throw new Corrupt("bad_seed_receipt");
          }
          const born = Date.parse(p.at), window = resolveLimits(this.limits).receipt_days * DAY_MS;
          // fix 2: the id is bound to the hash of the FULL input; the retry window is measured from the stored creation
          // time on replay itself (no write needed): past it -> request_id_expired, nothing executed
          out = p.fp !== fp ? refuse("request_id_reused") : p.tombstone === true || !(now - born < window) || born > now ? refuse("request_id_expired") : { ...p.result, replay: true };
          return;
        }
        // 3d (tombstone cap): a NEW seed older than the window is refused - so a dropped tombstone's input can never run
        if (!(snapMs >= now - resolveLimits(this.limits).receipt_days * DAY_MS)) { out = refuse("snapshot_expired"); return; }
        // one request-id namespace: a command's id is never accepted by a seed
        if (this.#spent(a.request_id) || this.#rows(SQL.byId("receipts"), a.request_id).length) { out = refuse("request_id_reused"); return; }
        const results = {}, events = [], syncWrites = [];
        const at = new Date(now).toISOString();
        const counted = () => { const c = {}; for (const v of Object.values(results)) c[v] = (c[v] || 0) + 1; return c; };
        // fix 2 item 1: rows are ordered ONE BY ONE (a seed only judges the rows it carries). The shared default keeps
        // its last observation and its last change separately; an older seed never touches it, and only the INHERITED
        // rows it carries are judged against it (older than the last change, or contradicting it = stale).
        const dmark = this.#syncMark(DEFAULT_MARK);
        const dSeen = dmark ? Date.parse(dmark.snapshot_at) : -Infinity, dChanged = dmark ? Date.parse(dmark.changed_at) : -Infinity;
        let newMark = null, defaultMoved = false, defaultAmbiguous = false;
        if (!dmark || snapMs > dSeen) {
          const changedNow = !dmark || dmark.state !== "synced" || dmark.tier !== a.default_tier;
          newMark = { snapshot_at: a.snapshot_at, changed_at: changedNow ? a.snapshot_at : dmark.changed_at, tier: a.default_tier, state: "synced", at };
          defaultMoved = raw.default_tier !== a.default_tier;
        } else if (snapMs === dSeen && dmark.state === "synced" && dmark.tier !== a.default_tier) {
          newMark = { ...dmark, state: "ambiguous", at }; defaultAmbiguous = true; // fenced below; re-sync needs a newer observation
        }
        const inheritedStale = !!dmark && (snapMs < dChanged || (snapMs <= dSeen && (dmark.tier !== a.default_tier || dmark.state !== "synced")));
        const fenced = new Set(); // connections fenced by this seed: none of their grants may stay active
        const bump = (id, row, content) => {
          raw.rows[id] = { generation: row.generation + 1, policy_rev: row.policy_rev + 1, row_rev: row.row_rev + 1, stored: content.stored, raw_base: content.raw_base, profile: content.profile };
          fenced.add(id);
          return raw.rows[id];
        };
        const outside = new Set(); // inherited rows with a live grant whose permissions moved with the default
        if (defaultMoved || defaultAmbiguous) {
          for (const gid of raw.active_ids) {
            const g = raw.grants[gid], r = g && raw.rows[g.connection_id];
            if (r && !r.deleted && inheritsTier(r) && (defaultAmbiguous || permissionKey(retierProfile(r, a.default_tier)) !== permissionKey(r.profile))) outside.add(g.connection_id);
          }
          if (defaultMoved) raw.default_tier = a.default_tier;
        }
        const tierFor = raw.default_tier;
        const probeBase = { ...raw, rows: {}, grants: {}, receipts: {}, active_ids: [] };
        // Only isolate connection-local damage. Shared gate/default corruption
        // and storage failures must still abort the transaction.
        const seedMark = (id, cur) => {
          let mark;
          try { mark = this.#syncMark(id); }
          catch (e) { if (!(e instanceof Corrupt)) throw e; }
          if (mark === null || (mark && mark.generation === (cur?.generation ?? null))) return mark;
          // Retain known ordering floors; do not adopt content during repair.
          const later = (a,b) => !b || Date.parse(a) >= Date.parse(b) ? a : b;
          const src = a.source_at ? later(a.source_at, mark?.src) : mark?.src;
          return { snapshot_at: later(a.snapshot_at, mark?.snapshot_at), ...(src ? {src} : {}),
            digest: "uncomparable", state: "unsynchronized", reason: "damaged_sync", at, repair: true };
        };
        for (const r of [...a.rows].sort((x, y) => (x.id < y.id ? -1 : 1))) {
          const id = r.id;
          const cur = own(raw.rows, id) ? raw.rows[id] : null;
          const sync = seedMark(id, cur);
          if (sync?.repair) {
            const {repair, ...mark} = sync;
            const row = cur && !cur.deleted ? bump(id,cur,{...cur,profile:retierProfile(cur,tierFor)}) : cur;
            outside.delete(id);
            results[id] = "unsynchronized";
            syncWrites.push([id,{...mark,generation:row?.generation ?? null}]);
            continue;
          }
          let t;
          try { t = translateRow(r.classic === undefined ? null : r.classic, id, { default_tier: a.default_tier }); } catch { t = { ok: false, code: "untranslatable" }; }
          // fix 1 item 2: a row the model itself would refuse (non-normalizable values) is uncomparable -> fenced
          if (t.ok) { let ok = false; try { ok = loadState({ ...probeBase, rows: { [id]: t.row } }).ok === true; } catch { ok = false; } if (!ok) t = { ok: false, code: "unrepresentable" }; }
          const digest = t.ok ? fingerprint({ stored: t.row.stored, raw: t.row.raw_base, tier: inheritsTier(t.row) ? a.default_tier : null }) /* fix 2: the default only matters to inherited rows */ : "uncomparable";
          if (sync && Date.parse(sync.snapshot_at) > snapMs) { results[id] = "stale_snapshot"; continue; }
          // item 6 (+ re-review): content older than the row's source version never replaces it - also after an
          // accepted seed cleared the lifecycle flag; a seed without a version cannot prove anything against one
          if (sync && own(sync, "src") && !(srcMs >= Date.parse(sync.src))) { results[id] = "stale_snapshot"; continue; }
          if (inheritedStale && t.ok && inheritsTier(t.row)) { results[id] = "stale_snapshot"; continue; } // judged under a superseded default
          const sameSnap = !!sync && sync.snapshot_at === a.snapshot_at;
          // a duplicate observation reports the STORED outcome (an unsynchronized row stays unsynchronized)
          if (sameSnap && sync.digest === digest && !outside.has(id)) { results[id] = sync.state === "synced" ? "in_sync" : "unsynchronized"; continue; }
          let outcome, state = "synced", reason;
          if (!t.ok || (sameSnap && sync.digest !== digest)) {
            outcome = t.ok ? "ambiguous" : "unsynchronized"; state = "unsynchronized"; reason = t.ok ? "same_snapshot_other_content" : code(t.code || t.reason || "uncomparable") || "uncomparable";
            if (cur && !cur.deleted) bump(id, cur, { ...cur, profile: retierProfile(cur, tierFor) }); // content kept
          } else if (!cur || cur.deleted) {
            raw.rows[id] = { ...t.row, generation: cur ? cur.generation : 1 };
            outcome = "seeded";
          } else if (sync && sync.state === "unsynchronized") {
            bump(id, cur, t.row); outcome = "fenced"; // re-sync after a gap: anything from the gap is fenced, never revived
          } else if (permissionKey(cur.profile) !== permissionKey(t.row.profile) || outside.has(id)) {
            bump(id, cur, t.row); outcome = "fenced";
          } else if (cur.stored === t.row.stored && fingerprint(cur.raw_base) === fingerprint(t.row.raw_base) && fingerprint(cur.profile) === fingerprint(t.row.profile)) {
            outcome = "in_sync";
          } else {
            raw.rows[id] = { ...cur, row_rev: cur.row_rev + 1, stored: t.row.stored, raw_base: t.row.raw_base, profile: t.row.profile };
            outcome = "updated";
          }
          outside.delete(id);
          results[id] = outcome;
          const row = own(raw.rows, id) ? raw.rows[id] : null;
          if (outcome !== "in_sync" && row) events.push({ type: "row-" + outcome, event_id: `row-${outcome}:${id}:${row.generation}:${row.row_rev}:${a.request_id}`, connection_id: id,
            generation: row.generation, row_rev: row.row_rev, snapshot_at: a.snapshot_at, operation: "seed", operation_id: a.request_id, actor: "system/cron", recorded_at: at });
          syncWrites.push([id, { snapshot_at: a.snapshot_at, digest, state, ...(reason ? { reason } : {}), generation: row ? row.generation : null, ...(a.source_at !== undefined ? { src: a.source_at } : {}), at }]);
        }
        for (const id of outside) { // inherited rows outside this batch: fenced under the new default (re-seed to compare)
          const cur = raw.rows[id];
          const row = bump(id, cur, { ...cur, profile: retierProfile(cur, tierFor) });
          const m = seedMark(id, cur);
          if (m) {
            const {repair, ...mark} = m;
            syncWrites.push([id, { ...mark, generation: row.generation }]);
          }
          events.push({ type: "row-fenced", event_id: `row-fenced:${id}:${row.generation}:${row.row_rev}:${a.request_id}`, connection_id: id, generation: row.generation,
            reason: "default_tier", operation: "seed", operation_id: a.request_id, actor: "system/cron", recorded_at: at });
        }
        const writes = syncWrites.length > 0 || fenced.size > 0 || newMark !== null;
        if (!writes) { // only stale / duplicate observations: no state written, but the id is BOUND (one receipt row)
          this.#compactSeeds(now);
          const result = { ok: true, shadow_only: true, action: "seed", request_id: a.request_id, snapshot_at: a.snapshot_at, results, counts: counted(), settled: [], noop: true };
          this.sql.exec(SQL.upsertSeed, a.request_id, now, 0, JSON.stringify({ fp, at, result }));
          out = result;
          return;
        }
        // fix 1 item 3: settle EVERY fenced grant in this transaction (no batch: the pass covers every active record,
        // which is bounded by the hard ceiling), then prove none is left active
        // fix 2 NEW: the fenced set is settled IN FULL, unrelated overdue grants only within the configured
        // reconcile_batch: pass 1 sees only the fenced grants, pass 2 the rest with the normal budget
        const fencedIds = raw.active_ids.filter((gid) => fenced.has(raw.grants[gid].connection_id));
        const hidden = {}, shown = {};
        for (const [gid, g] of Object.entries(raw.grants)) (g.state === "active" && !fencedIds.includes(gid) ? hidden : shown)[gid] = g;
        const rc1 = applyTimed({ ...raw, grants: shown, active_ids: fencedIds }, { type: "reconcile" }, { now, indexedHistory:true, sign:this.#sign, limits: { ...(this.limits || {}), reconcile_batch: LIMIT_CEILINGS.RECONCILE_BATCH_CEILING } });
        if (!rc1.receipt || rc1.receipt.ok !== true) throw new Corrupt(rc1.receipt && rc1.receipt.code === "corrupt_state" ? "corrupt_state" : "seed_rejected");
        const left = new Set(rc1.state.active_ids);
        const rcIn = { ...rc1.state, grants: { ...rc1.state.grants, ...hidden }, active_ids: raw.active_ids.filter((gid) => !fencedIds.includes(gid) || left.has(gid)) };
        const rc2 = applyTimed(rcIn, { type: "reconcile" }, { now, limits: this.limits, sign:this.#sign, indexedHistory:true });
        if (!rc2.receipt || rc2.receipt.ok !== true) throw new Corrupt(rc2.receipt && rc2.receipt.code === "corrupt_state" ? "corrupt_state" : "seed_rejected");
        const rc = { state: rc2.state, events: [...rc1.events, ...rc2.events], receipt: { ok: true, settled: [...(rc1.receipt.settled || []), ...(rc2.receipt.settled || [])] } };
        for (const gid of rc.state.active_ids) if (fenced.has(rc.state.grants[gid].connection_id)) throw new Corrupt("fence_incomplete");
        // fix 1 item 4: the state about to be stored must pass the model's own validation, else refused (zero writes)
        if (!loadState(rc.state).ok) throw new Corrupt("seed_integrity");
        // fix 1 item 5: the same bounded maintenance as commands (release first, compaction after)
        let compacted = L.fresh ? 0 : this.#release(rc.state, now);
        this.#persist(L.bodies, rc.state, [...events, ...rc.events]);
        if (!L.fresh) compacted += this.#compact(rc.state, now);
        compacted += this.#compactSeeds(now);
        for (const [id, body] of syncWrites) this.sql.exec(SQL.upsertKV("sync"), id, JSON.stringify(body));
        if (newMark) this.sql.exec(SQL.upsertKV("sync"), DEFAULT_MARK, JSON.stringify(newMark));
        const result = { ok: true, shadow_only: true, action: "seed", request_id: a.request_id, snapshot_at: a.snapshot_at, results, counts: counted(), settled: rc.receipt.settled || [] };
        this.sql.exec(SQL.upsertSeed, a.request_id, now, 0, JSON.stringify({ fp, at, result }));
        out = { ...result, compacted };
      });
    } catch (e) {
      return unavailable(e instanceof Corrupt ? e.message : "storage_error"); // rolled back: nothing written
    }
    return out;
  }

  // ---------- step 3d: mirror a COMMITTED classic lifecycle change (timed-mirror.js observations) ----------
  // action = { type: "mirror", request_id, observation } with request_id = mirror:<kind>:<id|all>:<ms> (content-derived)
  //   stop    {stop_at}      first sight of this Stop: reducer stop (ends live grants, epoch + 1); the same Stop again =
  //                          duplicate; a Stop while the shadow is still stopped (a Resume was missed) = "gap"
  //   resume  {stop_at}      only when it lifts the Stop the gate mirrors (same stop_at, still stopped): reducer resume
  //                          (never recreates a grant); anything else = "gap" (every connection unsynchronized until a
  //                          later matching Stop/Resume)
  //   reset   {id, live}     reducer reset at the object's OWN generation; the row's sync mark moves to observed_at
  //   delete  {id}           reducer delete (or a deleted placeholder if unseen); sync mark at observed_at
  // A row whose sync mark is newer than the observation is left alone ("stale"). Older seeds are stale afterwards.
  #mirror(a, now) {
    const no = (c) => ({ ok: false, shadow_only: true, receipt: { ok: false, code: c }, events: 0, compacted: 0 });
    if (!validClock(now)) return no("bad_clock");
    const o = isObj(a.observation) ? a.observation : null;
    if (Object.keys(a).sort().join(",") !== "observation,request_id,type" || !o || !mirrorShape(o, now) || a.request_id !== mirrorRid(o)) return no("bad_observation");
    let out;
    try {
      // Bind both reducer and synthetic receipts to the stable observation,
      // never to derived state (epoch, generation or the first outcome).
      const fp = fingerprint(o, this.#sign, "mirror");
      this.storage.transactionSync(() => {
        const id = o.id;
        let L = this.#load({ rowIds: id ? [id] : [], grants: "all", receiptId: a.request_id });
        if (this.#spent(a.request_id)) { out=no("request_expired"); return; }
        if (L.fresh) { out = no("not_seeded"); return; } // nothing mirrored yet: a later seed starts from classic
        if (o.kind === "gate") { // gap recovery ends single grants: their rows are needed (bounded by the active ceiling)
          const conns = [...new Set(L.raw.active_ids.map((gid) => L.raw.grants[gid].connection_id))];
          if (conns.length) L = this.#load({ rowIds: conns, grants: "all", receiptId: a.request_id });
        }
        const raw = L.raw;
        if (!loadState(raw).ok) throw new Corrupt("corrupt_state");
        if (this.#rows(SQL.byId("seeds"), a.request_id).length) { out = no("request_id_reused"); return; }
        // Review item 7: an identical retry returns the result RECORDED for this request id. The id is derived from the
        // observation (kind, connection, instant - checked above), so the stored receipt belongs to this observation;
        // the reducer is not asked again (its input would carry the generation / epoch the first delivery already
        // moved, which read as request_id_reused). Also true for a row deleted since: its original receipt, never a
        // made-up success. Past the retry window: request_expired, nothing executed. Zero writes in every case.
        if (L.bodies.receipts.has(a.request_id)) {
          const rec = raw.receipts[a.request_id];
          const born = isObj(rec) ? Date.parse(rec.at) : NaN;
          if (!isObj(rec) || rec.tombstone === true || !(now - born < resolveLimits(this.limits).receipt_days * DAY_MS) || born > now) out = no("request_expired");
          else if (!isObj(rec.receipt) || rec.fp !== fp ||
              (o.kind === "gate" ? !["stop", "resume"].includes(rec.receipt.action) : rec.receipt.action !== o.kind)) out = no("receipt_mismatch");
          else out = { ok: rec.receipt.ok === true, shadow_only: true, mirror: "replay", receipt: JSON.parse(JSON.stringify(rec.receipt)), events: 0, compacted: 0 };
          return;
        }
        // the same reset (connection, instant) already recorded with the OTHER live flag: a different request under the
        // same observation - refused, never replayed and never applied a second time
        if (o.kind === "reset" && (this.#spent(mirrorRid({...o,live:!o.live})) || this.#rows(SQL.byId("receipts"), mirrorRid({ ...o, live: !o.live })).length)) { out = no("request_id_reused"); return; }
        const at = new Date(now).toISOString();
        const marks = [];
        let action = null, outcome = "applied", recover = false, bind = false, recCut = null, recMark = null;
        const sm = this.#syncMark(STOP_MARK);
        if (o.kind === "stop" || o.kind === "resume" || o.kind === "gate") {
          // Review item 5: gate observations are ORDERED by the instant they describe, never by arrival:
          //   Stop = its stop_at, Resume / gate snapshot = its observed_at. The newest one applied is kept (mark.seen).
          //   Anything not newer than it is "stale" (ignored, zero writes) - e.g. an old Stop delivered after a newer
          //   Stop / Resume pair does not close the gate again.
          // A newer observation is applied to what the shadow gate IS now (no dependence on having seen every step):
          //   Stop  while open    -> reducer stop (ends live grants)      Stop  while stopped -> adopted (mark only)
          //   Resume while stopped (of the mirrored Stop or a later one)  -> reducer resume (never recreates a grant)
          //   Resume while open   -> a Stop was missed: "gap" (unsynchronized) until a gate snapshot or a newer Stop
          //   gate snapshot (reconcile, classic's own `paused`): paused -> stop / adopt; open -> resume; open after a
          //   gap -> the grants that STARTED at or before classic's gate change (the missed Stop's Resume) are ended
          //   one by one; grants started after it stay, the epoch does not move, none is revived
          // Third review 5a: TWO clocks. seenMs = the newest gate evidence APPLIED (a hook, or a snapshot that changed
          // the gate): Stop / Resume hooks are ordered against it only. snapMs = the newest AGREEING document noted:
          // it only rejects older gate-state snapshots; it never discards a delayed Stop / Resume, which is still
          // needed to settle the grants from before it.
          const seenMs = sm ? Date.parse(own(sm, "seen") ? sm.seen : sm.stop_at) : -Infinity;
          const snapMs = this.#snapMs(), highMs = Math.max(seenMs, snapMs);
          const mark = (stop_at, state, seen) => marks.push([STOP_MARK, { stop_at, state, epoch: raw.stop_epoch, seen, at }]);
          const stopAct = (rid) => ({ type: "stop", request_id: rid });
          const resumeAct = (rid, epoch) => ({ type: "resume", request_id: rid, expected_epoch: epoch });
          if (o.kind === "stop") {
            if (sm && sm.stop_at === o.stop_at && sm.state !== "gap") outcome = "duplicate";
            else if (Date.parse(o.stop_at) <= seenMs) outcome = "stale";
            else if (raw.stop_active) { outcome = "adopted"; mark(o.stop_at, "stopped", o.stop_at); }
            // a delayed Stop from BEFORE a document noted as open: classic reopened since. The gate stays open; the
            // grants this Stop would have ended (started at or before it) are ended, later ones stay. Fourth review:
            // that is "known open after this Stop", NOT "settled through its Resume" (mark.pend): the interval up to
            // the Resume is settled when the Resume arrives (below), or by the next gate snapshot.
            else if (Date.parse(o.stop_at) < snapMs) { recover = true; recCut = Date.parse(o.stop_at); recMark = { stop_at: o.stop_at, state: "resumed", seen: o.stop_at, pend: true }; }
            else action = stopAct(a.request_id);
          } else if (o.kind === "resume") {
            if (sm && sm.stop_at === o.stop_at && sm.state === "resumed" && sm.pend === true && !raw.stop_active) {
              // the Resume of a Stop that was settled through stop_at only: the grants that started in the stopped
              // interval, up to AND INCLUDING the Resume's commit instant, are ended now. The gate stays open, the
              // epoch does not move, later grants stay.
              recover = true; recCut = Date.parse(o.observed_at); recMark = { stop_at: o.stop_at, state: "resumed", seen: o.observed_at };
            } else if (sm && sm.stop_at === o.stop_at && sm.state === "resumed") outcome = "duplicate";
            else if (Date.parse(o.observed_at) <= seenMs || (sm && Date.parse(o.stop_at) < Date.parse(sm.stop_at))) outcome = "stale";
            else if (raw.stop_active) action = resumeAct(a.request_id, raw.stop_epoch);
            else { outcome = "gap"; mark(o.stop_at, "gap", o.observed_at); }
          // re-review item 5: a snapshot is ordered by the document VERSION it was read from, never by the read time
          // (KV may serve an older document later). Older than the newest gate observation applied = not evidence of
          // a change ("stale"). The same version is the document the newest observation came from: usable.
          } else if (Date.parse(o.source_at) < highMs) outcome = "stale";
          else if (o.paused) {
            if (!raw.stop_active) action = stopAct(a.request_id);
            else if (sm && sm.state === "stopped" && sm.stop_at === o.stop_at) { if (Date.parse(o.source_at) > highMs) { outcome = "noted"; marks.push([SNAP_MARK, { snap: o.source_at, at }]); } else outcome = "in_sync"; }
            else { outcome = "adopted"; mark(o.stop_at, "stopped", o.source_at); }
          } else if (raw.stop_active) action = resumeAct(a.request_id, raw.stop_epoch);
          else if (sm && sm.state === "gap") recover = true;
          // fourth review: the Resume of a delayed Stop never came (lost). Classic was open at the noted document
          // version, so the Resume is not later than it: the interval is settled through that version (inclusive).
          else if (sm && sm.pend === true) { recover = true; recCut = Math.max(Date.parse(sm.stop_at), Number.isFinite(snapMs) ? snapMs : Date.parse(sm.stop_at)); recMark = { stop_at: sm.stop_at, state: "resumed", seen: new Date(recCut).toISOString() }; }
          // Round 3 item 5a: classic and the shadow AGREE, and the document is newer than the newest gate version held:
          // only that version is recorded ("noted": the epoch does not move, no grant is ended, the reducer is not
          // asked). An older contrary document arriving later is then "stale".
          else if (Date.parse(o.source_at) > highMs) { outcome = "noted"; marks.push([SNAP_MARK, { snap: o.source_at, at }]); }
          else outcome = "in_sync";
        } else {
          const cur = own(raw.rows, id) ? raw.rows[id] : null;
          const m = this.#syncMark(id);
          if (m && cur && m.generation !== cur.generation) throw new Corrupt("sync_generation");
          // Re-review item 4: a delete decided for a LISTED grant applies only while that very grant is still the
          // connection's outstanding one - checked here, in the transaction that would delete. Another grant (the
          // row was restored and a new grant issued between the listing and this delivery) or none: nothing is
          // written ("stale_grant"); the reconcile looks again at its next run.
          if (o.kind === "delete" && own(o, "grant")) {
            const have = raw.active_ids.filter((gid) => raw.grants[gid].connection_id === id).map((gid) => { const p = parseGrantId(gid); return p ? `${p.generation}.${p.seq}` : "?"; }).sort().join("_");
            if (have !== o.grant) { out = { ok: false, shadow_only: true, mirror: "stale_grant", receipt: { ok: false, code: "stale_grant" }, events: 0, compacted: 0 }; return; }
          }
          // Re-review item 6: against a row that knows its source version, the observation is ordered by VERSION: it
          // is stale only when the row already holds content from a newer document. A seed of older content that was
          // merely READ later does not make a reset / delete stale (it is applied; the equal version = the reset's own
          // commit, applied too so a grant from before it ends). No version on the row: the read-time order, as before.
          const lateMs = (x, y) => (Date.parse(x) >= Date.parse(y) ? x : y);
          const stamp = (extra) => ({ snapshot_at: m ? lateMs(m.snapshot_at, o.observed_at) : o.observed_at, ...extra, lifecycle: true, src: m && own(m, "src") ? lateMs(m.src, o.observed_at) : o.observed_at, at });
          if (m && (own(m, "src") ? Date.parse(m.src) > Date.parse(o.observed_at) : Date.parse(m.snapshot_at) > Date.parse(o.observed_at))) outcome = "stale";
          else if (!cur || cur.deleted) {
            // Review item 6: no row to change, but the observation still MOVES the row's last-observed version (a
            // reset or delete of a row the shadow never saw, a repeated delete of a deleted row), so a seed from an
            // older snapshot cannot bring the row back. An unseen row gets a deleted placeholder to carry the mark.
            if (!cur) raw.rows[id] = { generation: 1, deleted: true };
            marks.push([id, stamp({ digest: fingerprint({ deleted: true }), state: "synced", generation: cur ? cur.generation : 1 })]);
            if (!(o.kind === "delete" && !cur)) outcome = "no_row";
            // Re-review item 7: this ACCEPTED outcome changes the store (the mark) without the reducer, so no receipt
            // would exist for it. It is bound to its observation here (a receipt under the same request id, written in
            // this transaction): the identical delivery replays THIS result also after a later seed, and the same
            // reset with the other live flag finds it and is refused (request_id_reused).
            bind = true;
          } else if (o.kind === "reset") {
            action = { type: "reset", request_id: a.request_id, id, generation: cur.generation, actor_ref: "admin",
              ...(o.live ? { directory: { source: "oauth_directory", connection_id: id, generation: cur.generation, live: true, name: null } } : {}) };
          } else action = { type: "delete", request_id: a.request_id, id, generation: cur.generation, actor_ref: "admin" };
        }
        let r = { state: raw, events: [], receipt: { ok: true } };
        if (recover) {
          // Owner decision 2026-12-17: classic is open again and the shadow missed the Stop. The gap mark holds the
          // instant classic's gate changed (seen = the observed Resume). A grant that started at or before it would
          // have been ended by the missed Stop -> ended now (reducer "end", one per grant). A grant that started
          // after it was issued on classic's open gate -> stays, with its epoch. Nothing is recreated.
          const cutoff = recCut !== null ? recCut : Date.parse(own(sm, "seen") ? sm.seen : sm.stop_at);
          let st = raw, n = 0, failed = null;
          const evs = [], ended = [];
          for (const gid of raw.active_ids.slice().sort()) {
            const gr = st.grants[gid];
            if (!gr || gr.state !== "active" || !(Date.parse(gr.start_at) <= cutoff)) continue;
            const row = own(st.rows, gr.connection_id) ? st.rows[gr.connection_id] : null;
            const r1 = applyTimed(st, { type: "end", request_id: `${a.request_id}:end:${n++}`, id: gr.connection_id, generation: row ? row.generation : gr.generation, grant_id: gid, grant_rev: gr.grant_rev, actor_ref: "system/cron" }, { now, limits: this.limits, sign:this.#sign, indexedHistory:true });
            if (r1.receipt && r1.receipt.code === "corrupt_state") throw new Corrupt("corrupt_state");
            if (r1.receipt.ok !== true) {
              // a record of a deleted / reset connection or one that already ended grants nothing (the admission
              // check stops it): left to reconcile. ANY other refusal: nothing is written, the gap stays, and the
              // caller sees "refused" - never a silent partial recovery.
              if (["unknown_connection", "stale_generation", "not_active"].includes(r1.receipt.code)) continue;
              failed = r1; break;
            }
            st = r1.state; evs.push(...r1.events); ended.push(gid);
          }
          if (failed) { r = { state: raw, events: [], receipt: failed.receipt }; outcome = "refused"; }
          else {
            r = { state: st, events: evs, receipt: { ok: true, action: "gate", ended } };
            marks.push([STOP_MARK, recMark ? { ...recMark, epoch: st.stop_epoch, at } : { stop_at: sm.stop_at, state: "resumed", epoch: st.stop_epoch, seen: o.source_at, at }]);
          }
        } else if (action) {
          r = applyTimed(raw, action, { now, limits: this.limits, sign:this.#sign, indexedHistory:true });
          if (r.receipt && r.receipt.code === "corrupt_state") throw new Corrupt("corrupt_state");
        }
        if (action && r.receipt.ok === true) {
          if (o.kind === "stop") marks.push([STOP_MARK, { stop_at: o.stop_at, state: "stopped", epoch: r.state.stop_epoch, seen: o.stop_at, at }]);
          else if (o.kind === "resume") marks.push([STOP_MARK, { stop_at: o.stop_at, state: "resumed", epoch: r.state.stop_epoch, seen: o.observed_at, at }]);
          else if (o.kind === "gate") marks.push([STOP_MARK, { stop_at: o.paused ? o.stop_at : sm ? sm.stop_at : o.source_at, state: o.paused ? "stopped" : "resumed", epoch: r.state.stop_epoch, seen: o.source_at, at }]);
          else {
            const row = r.state.rows[id];
            const digest = row.deleted ? fingerprint({ deleted: true }) : fingerprint({ stored: row.stored, raw: row.raw_base, tier: inheritsTier(row) ? r.state.default_tier : null });
            const m0 = this.#syncMark(id), late = (x, y) => (Date.parse(x) >= Date.parse(y) ? x : y);
            marks.push([id, { snapshot_at: m0 ? late(m0.snapshot_at, o.observed_at) : o.observed_at, digest, state: "synced", generation: row.generation, lifecycle: true,
              src: m0 && own(m0, "src") ? late(m0.src, o.observed_at) : o.observed_at, at }]);
          }
        } else if (action) outcome = "refused";
        if (bind) {
          // the reducer's own receipt shape for the action (a reset names the generation: here the unchanged one of the placeholder / deleted row)
          const receipt = { ok: true, action: o.kind, request_id: a.request_id, at, ...(o.kind === "reset" ? { generation: r.state.rows[o.id].generation } : {}) };
          Object.defineProperty(r.state.receipts, a.request_id, { value: { fp, at, receipt }, writable: true, enumerable: true, configurable: true });
          r = { ...r, receipt };
        } else if (r.state.receipts[a.request_id]) r.state.receipts[a.request_id].fp = fp;
        if (!loadState(r.state).ok) throw new Corrupt("mirror_integrity");
        let compacted = this.#release(r.state, now);
        this.#persist(L.bodies, r.state, r.events);
        compacted += this.#compact(r.state, now);
        for (const [k, body] of marks) this.sql.exec(SQL.upsertKV("sync"), k, JSON.stringify(body));
        out = { ok: outcome !== "refused", shadow_only: true, mirror: outcome, receipt: r.receipt, events: r.events.length, compacted };
      });
    } catch (e) {
      return unavailable(e instanceof Corrupt ? e.message : "storage_error");
    }
    return out;
  }

  // ---------- step 3f-1: observe ----------
  #nowMs() { try { const t = this.clock(); return validClock(t) ? t : NaN; } catch { return NaN; } }
  // 3f-4: one change mark (ms; -Infinity = never written). A damaged mark is damage, never "no change".
  #changeAt(k) {
    const r = this.#rows(SQL.byId("sync"), k);
    if (!r.length) return -Infinity;
    const m = this.#parse(r[0].body);
    if (!isObj(m) || Object.keys(m).join(",") !== "at" || !ISO(m.at)) throw new Corrupt("bad_record");
    return Date.parse(m.at);
  }
  #observeStats() {
    const r = this.#rows(SQL.byId(OBSERVE_TABLE), OBSERVE_MARK);
    if (!r.length) return observeEmpty();
    const m = this.#parse(r[0].body);
    if (!observeStatsOk(m)) throw new Corrupt("bad_record");
    for (const k of OBSERVE_COUNTERS) if (!own(m.counts, k)) m.counts[k] = 0; // 3f-5: the older shape has no class totals
    return m;
  }
  // status: the counters (+ what was dropped since the last write) and the samples; null = the record cannot be read
  #observeView() {
    try {
      const m = this.#observeStats();
      return { ...m.counts, dropped: Math.min(OBSERVE_COUNT_MAX, m.counts.dropped + this.observeDropped), samples: m.samples.map((x) => ({ ...x })) };
    } catch { return null; }
  }
  #drop() { if (this.observeDropped < OBSERVE_COUNT_MAX) this.observeDropped += 1; }
  // classic's decision against the seeded copy (baseline) and then against admit() at the decision's own clock.
  // Pure reads only. -> { result: "matched" | "mismatched" | "uncomparable" | "damaged", sample? }. Anything that cannot be
  // matched due to ordinary gaps is uncomparable. Corrupt records count separately.
  #compare(o, now) {
    const unc = { result: "uncomparable" };
    try {
      const clock = Date.parse(o.at);
      if (!validClock(clock) || clock > now + 60000 || now - clock > OBSERVE_SKEW_MS) return unc;
      const L = this.#load({ rowIds: [o.id], grants: o.id });
      if (L.fresh || !this.#seeded()) return unc;
      const S = loadState(L.raw);
      if (!S.ok) return { result: "damaged" };
      if (S.state.stop_active !== false) return unc;
      const row = own(S.state.rows, o.id) ? S.state.rows[o.id] : null;
      if (!row || row.deleted || !isObj(row.profile) || this.#syncBlock(o.id, row)) return unc;
      if (o.generation !== null && o.generation !== row.generation) return unc;
      // 3f-2 (bridge answer 4): the row was last synchronized (seed / reconcile / mirrored lifecycle change) AFTER the
      // decision's clock, so the seeded copy may already hold a classic edit that decision never saw: not comparable
      // (it used to show as a false baseline_drift until the next reconcile)
      const sm = this.#syncMark(o.id);
      if (!sm || Math.max(Date.parse(sm.snapshot_at), own(sm, "src") ? Date.parse(sm.src) : -Infinity) > clock) return { result: "uncomparable", why: OBSERVE_UNCOMPARABLE[0] };
      // 3f-4 (finding 3): a stored grant that fails the at-issuance integrity check read() uses is never compared
      // (admit() alone masks the damage before the grant's start and after its cutoff)
      const g = activeGrantOf(S.state, o.id);
      if (g && grantIntegrity(S.state, row, g, o.id,this.#sign) !== "active") return { result: "uncomparable", why: OBSERVE_UNCOMPARABLE[1] };
      // 3f-4 (finding 2): never classify against state that changed AFTER the decision's clock - the active grant
      // started after it, the connection's newest grant change (start / extension / end) or the gate (the mirrored
      // Stop / Resume, the feature switch, any gate epoch move) is newer than it. Bounded: three single-row reads.
      const changed = { result: "uncomparable", why: OBSERVE_UNCOMPARABLE[2] };
      if (g && !(Date.parse(g.start_at) <= clock)) return changed;
      const gm = this.#syncMark(STOP_MARK);
      if (gm && Math.max(Date.parse(gm.stop_at), own(gm, "seen") ? Date.parse(gm.seen) : -Infinity) > clock) return changed;
      if (this.#changeAt(CHANGE_GATE) > clock || this.#changeAt(changeKey(o.id)) > clock) return changed;
      const a = admit(L.raw, o.id, clock,{sign:this.#sign,onFault});
      if (!a.available || !VERIFIED_REASONS.includes(a.reason)) return unc;
      const p = row.profile;
      const baseOff = p.enabled !== true || !!(p.expires_at && !(Date.parse(p.expires_at) > clock));
      const sample = (cls, field) => ({ result: "mismatched", sample: { at: o.at, kind: o.kind, class: cls, field, classic: o.decision, reason: o.reason, model: a.reason } });
      const classicOff = OBSERVE_OFF.includes(o.reason);
      // 3f-5 (finding 4). 0. a refusal no grant can change says nothing about this connection's permissions: it
      // matches when the seeded copy has the connection on as well; where the copy has it off, what classic saw of
      // the connection cannot be told from that refusal -> uncomparable (never a difference class)
      if (o.decision === "deny" && OBSERVE_NOT_GRANTABLE.includes(o.reason)) return baseOff ? { result: "uncomparable", why: OBSERVE_UNCOMPARABLE[3] } : { result: "matched" };
      // 1. baseline FIRST, unconditionally: classic and the seeded copy disagree on off (switched off / expired) -
      // whatever a live grant does to the effective expiry
      if (baseOff !== classicOff) return sample("baseline_drift", "off_state");
      // 2. the grant: the model would use a raised profile where classic refused (a permission reason, or an expiry
      // the grant extends)
      if (a.elevated === true && o.decision === "deny") return sample("grant_difference", "elevated");
      return { result: "matched" };
    } catch (e) { return e instanceof Corrupt ? {result:"damaged"} : unc; }
  }
  // { type: "observe", observation: { id, generation | null, kind, tool | null, decision, reason, at } }
  // -> { ok, shadow_only, observed: "matched" | "mismatched" | "uncomparable" | "damaged" | "dropped" }. Writes at most the ONE
  // stats record. A refused shape and anything over the daily budget are dropped WITHOUT a write.
  #observe(a, now) {
    const no = (c) => ({ ok: false, shadow_only: true, receipt: { ok: false, code: c } });
    try {
      if (!validClock(now)) return no("bad_clock");
      if (Object.keys(a).sort().join(",") !== "observation,type" || !observeShape(a.observation)) { this.#drop(); return no("bad_request"); }
      const o = a.observation;
      let out;
      this.storage.transactionSync(() => {
        const m = this.#observeStats();
        const day = new Date(now).toISOString().slice(0, 10);
        if (m.day !== day) { m.day = day; m.day_n = 0; }
        if (m.day_n >= OBSERVE_DAY_MAX) { this.#drop(); out = { ok: true, shadow_only: true, observed: "dropped" }; return; }
        const v = this.#compare(o, now);
        const add = (k, n = 1) => { m.counts[k] = Math.min(OBSERVE_COUNT_MAX, m.counts[k] + n); };
        m.day_n += 1;
        add("sampled");
        if (v.result === "uncomparable" || v.result === "damaged") add(v.result);
        else { add("compared"); add(v.result); if (v.sample) add(v.sample.class); }
        if (v.sample) m.samples = [...m.samples, v.sample].slice(-OBSERVE_SAMPLES_MAX);
        const carried = this.observeDropped;
        add("dropped", carried);
        this.sql.exec(SQL.upsertKV(OBSERVE_TABLE), OBSERVE_MARK, JSON.stringify(m));
        this.observeDropped -= carried;
        out = { ok: true, shadow_only: true, observed: v.result, ...(v.why ? { why: v.why } : {}) };
      });
      return out;
    } catch (e) { return unavailable(e instanceof Corrupt ? e.message : "storage_error"); }
  }

  // One consistent read for comparison. Never returns a profile to act on: only versions and the decision class.
  // The grant is VERIFIED FIRST, independent of the clock and gate: at its own start instant, with this row's versions,
  // it must be a fully valid elevation (identity, versions, interval, liveness at issuance, canonical patch, terms
  // hash). Any failure - or any error anywhere - is "unavailable" with no grant, row or decision fields, at every instant.
  read(connection_id) {
    if (typeof connection_id !== 'string' || !CONN_ID.test(connection_id)) return unavailable("no_identity");
    try {
      const now = this.clock();
      const L = this.#load({ rowIds: [connection_id], grants: String(connection_id) });
      const S = loadState(L.raw);
      if (!S.ok) return unavailable("corrupt_state");
      // step 3c: a connection marked unsynchronized (gap, ambiguous order, uncomparable classic data) is never
      // compared until a later valid seed re-syncs it
      const row0 = own(S.state.rows, connection_id) ? S.state.rows[connection_id] : null;
      const why = this.#syncBlock(String(connection_id), row0); // strict shape, current generation, default order
      if (why) return unavailable(why);
      const state = S.state;
      const row = own(state.rows, connection_id) ? state.rows[connection_id] : null;
      const g = row && !row.deleted ? activeGrantOf(state, connection_id) : null;
      if (g) {
        const check = grantIntegrity(state, row, g, connection_id,this.#sign); // 3f-4: the helper #compare shares
        if (check !== "active") return unavailable(check);
      }
      const a = admit(L.raw, connection_id, now,{sign:this.#sign,onFault});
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
