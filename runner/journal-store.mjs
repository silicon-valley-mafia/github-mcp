// Standalone PC journal. No production caller. Import this optional module only when needed.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";

const [major, minor] = process.versions.node.split(".").map(Number);
let DatabaseSync, warned = false;
if (major > 23 || (major === 23 && minor >= 4) || (major === 22 && minor >= 13)) {
  try { ({ DatabaseSync } = await import("node:sqlite")); } catch { /* unavailable in this build */ }
}
export function journalAvailable() {
  return DatabaseSync ? { ok: true, reason: null } : { ok: false, reason: `journal: unavailable (node ${process.versions.node})` };
}

const error = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });
function classified(e) {
  if (e.code?.startsWith("JOURNAL_")) return e;
  const rc = e.errcode & 255;
  if (rc === 5 || rc === 6 || /database (?:table |schema )?is locked/i.test(e.message))
    return error("JOURNAL_LOCKED", "journal is busy; retry later", e);
  if (rc === 11 || rc === 26 || /not a database|database disk image is malformed/i.test(e.message))
    return error("JOURNAL_CORRUPT", "invalid journal; preserve the file for recovery", e);
  return error("JOURNAL_IO", "journal operation failed", e);
}
const argument = (ok, message) => { if (!ok) throw error("JOURNAL_ARGUMENT", message); };
const text = (s) => typeof s === "string" && s.length > 0;
const posix = process.platform !== "win32";
const unsafe = () => error("JOURNAL_UNSAFE", "journal requires a private directory and regular, private files");
function checkPath(p, directory = false) {
  const s = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!s && !directory) return;
  if (!s || (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) ||
      (posix && (s.uid !== process.getuid() || (s.mode & 0o077) !== 0))) throw unsafe();
}
function syncDir(p) {
  if (!posix) return;
  const fd = fs.openSync(p, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function prepareFile(dir, name) {
  argument(text(dir) && text(name) && /^[a-z0-9][a-z0-9._-]*$/i.test(name) &&
    !/(?:\.|-(?:wal|shm|journal))$/i.test(name) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name), "invalid journal directory or filename");
  const root = path.resolve(dir);
  const first = fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  checkPath(root, true);
  const file = path.join(root, name);
  for (const ext of ["", "-wal", "-shm", "-journal"]) checkPath(file + ext);
  try { fs.closeSync(fs.openSync(file, "wx", 0o600)); }
  catch (e) { if (e.code !== "EEXIST") throw e; }
  checkPath(file);
  syncDir(root);
  if (posix && first) for (let p = root; ; p = path.dirname(p)) {
    const parent = path.dirname(p);
    syncDir(parent);
    if (p === first || p === parent) break;
  }
  return file;
}

const schema = `
  CREATE TABLE journal_schema(version INTEGER PRIMARY KEY);
  INSERT INTO journal_schema VALUES(1);
  CREATE TABLE batches(id TEXT PRIMARY KEY NOT NULL, sink TEXT NOT NULL, sealed_ms INTEGER NOT NULL,
    first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL, sha256 TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('sealed','uploaded','acked')), receipt TEXT, jsonl BLOB NOT NULL);
  CREATE TABLE records(seq INTEGER PRIMARY KEY AUTOINCREMENT, sink TEXT NOT NULL, kind TEXT NOT NULL,
    body TEXT NOT NULL, created_ms INTEGER NOT NULL, batch_id TEXT REFERENCES batches(id) ON DELETE CASCADE);
  CREATE INDEX record_queue ON records(sink,seq) WHERE batch_id IS NULL;
  CREATE INDEX record_batch ON records(batch_id);
  CREATE INDEX batch_queue ON batches(sink,first_seq);`;

// v1 did not record destinations. Isolate that backlog rather than invent a binding.
// Keep global primary keys, original sealed bytes, IDs, receipts and quota triggers intact.
function migrateStreams(db) {
  db.exec(`CREATE TABLE streams(id TEXT PRIMARY KEY NOT NULL, sink TEXT NOT NULL, destination TEXT,
    active INTEGER NOT NULL CHECK(active IN(0,1)), last_seq INTEGER NOT NULL DEFAULT 0
    CHECK(last_seq BETWEEN 0 AND 9007199254740991), CHECK(destination IS NOT NULL OR active=0));
    CREATE UNIQUE INDEX current_stream ON streams(sink) WHERE active=1;
    CREATE UNIQUE INDEX legacy_stream ON streams(sink) WHERE destination IS NULL;
    ALTER TABLE records ADD COLUMN stream_id TEXT REFERENCES streams(id);
    ALTER TABLE records ADD COLUMN stream_seq INTEGER;
    ALTER TABLE batches ADD COLUMN stream_id TEXT REFERENCES streams(id);`);
  const legacy = db.prepare("INSERT INTO streams(id,sink,active) VALUES(?,?,0)");
  for (const { sink } of db.prepare("SELECT sink FROM records UNION SELECT sink FROM batches").all())
    legacy.run(randomBytes(16).toString("hex"), sink);
  db.exec(`WITH ranks AS MATERIALIZED (SELECT seq,row_number() OVER(PARTITION BY sink ORDER BY seq) AS n FROM records)
    UPDATE records SET stream_seq=ranks.n,stream_id=(SELECT id FROM streams WHERE streams.sink=records.sink)
    FROM ranks WHERE ranks.seq=records.seq;
    UPDATE batches SET stream_id=(SELECT id FROM streams WHERE streams.sink=batches.sink);
    UPDATE streams SET last_seq=(SELECT count(*) FROM records WHERE records.sink=streams.sink);
    CREATE UNIQUE INDEX stream_record ON records(stream_id,stream_seq);
    CREATE INDEX stream_batch ON batches(stream_id,first_seq);
    CREATE TRIGGER legacy_record AFTER INSERT ON records WHEN NEW.stream_id IS NULL BEGIN
      INSERT INTO streams(id,sink,active) SELECT lower(hex(randomblob(16))),NEW.sink,0
        WHERE NOT EXISTS(SELECT 1 FROM streams WHERE sink=NEW.sink AND destination IS NULL);
      UPDATE streams SET last_seq=last_seq+1 WHERE sink=NEW.sink AND destination IS NULL;
      UPDATE records SET (stream_id,stream_seq)=(SELECT id,last_seq FROM streams WHERE sink=NEW.sink AND destination IS NULL)
        WHERE seq=NEW.seq; END;
    CREATE TRIGGER legacy_batch AFTER INSERT ON batches WHEN NEW.stream_id IS NULL BEGIN
      UPDATE batches SET stream_id=(SELECT id FROM streams WHERE sink=NEW.sink AND destination IS NULL) WHERE id=NEW.id; END;
    CREATE TRIGGER matching_batch BEFORE UPDATE OF batch_id ON records WHEN NEW.batch_id IS NOT NULL
      AND NEW.stream_id IS NOT (SELECT stream_id FROM batches WHERE id=NEW.batch_id)
      BEGIN SELECT RAISE(ABORT,'journal stream mismatch'); END;
    UPDATE journal_schema SET version=2;`);
}
// v3 (row 10): the acknowledged frontier survives pruning, so the next seal still proves
// contiguity. real_path is the resolved file root recorded when a file stream is bound.
function migrateFrontier(db) {
  db.exec(`ALTER TABLE streams ADD COLUMN real_path TEXT;
    ALTER TABLE streams ADD COLUMN frontier_seq INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE streams ADD COLUMN frontier_sha TEXT;
    UPDATE journal_schema SET version=3;`);
}
function json(value) {
  const out = JSON.stringify(value);
  argument(out !== undefined, "expected a JSON value");
  return out;
}
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function batch(row) {
  const bytes = Buffer.from(row.jsonl);
  if (digest(bytes) !== row.sha256) throw error("JOURNAL_CORRUPT", "sealed batch checksum mismatch");
  const { jsonl, receipt, ...meta } = row;
  return { ...meta, receipt: receipt === null ? null : JSON.parse(receipt), bytes };
}

// Missing engine: return null and report the RAM fallback once on attempted open. Never downgrade
// after an I/O, lock, schema or integrity failure. Caller supplies already-sanitized JSON bodies.
export function openJournalConnection({ dir, name = "spool.sqlite3", log = console.warn } = {}) {
  if (!DatabaseSync) {
    if (!warned) { warned = true; log(`${journalAvailable().reason}; continuing in RAM (requires built-in node:sqlite DatabaseSync)`); }
    return null;
  }
  let db, closed = false;
  const stmt = (sql) => db.prepare(sql);
  const run = (fn) => {
    if (closed) throw error("JOURNAL_CLOSED", "journal is closed");
    try { return fn(); } catch (e) { throw classified(e); }
  };
  const tx = (fn) => run(() => {
    db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (e) { try { db.exec("ROLLBACK"); } catch { /* retain original failure */ } throw e; }
  });
  function version() {
    const tables = stmt("SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
    if (!tables.length) return 0;
    if (!tables.some((r) => r.name === "journal_schema")) throw error("JOURNAL_SCHEMA", "not a journal database");
    const rows = stmt("SELECT version FROM journal_schema").all();
    if (rows.length !== 1 || ![1,2,3].includes(rows[0].version)) throw error("JOURNAL_SCHEMA", "unsupported journal schema");
    return rows[0].version;
  }
  let settings;
  try {
    db = new DatabaseSync(prepareFile(dir, name));
    db.exec("PRAGMA busy_timeout=750; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON");
    // Must precede WAL and the first table. Never rebuild a populated v1 journal on open.
    if (!version()) db.exec("PRAGMA auto_vacuum=INCREMENTAL");
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
    if (process.platform === "darwin") db.exec("PRAGMA fullfsync=ON");
    const pragma = (k) => Object.values(stmt(`PRAGMA ${k}`).get())[0]; // busy_timeout's column is named "timeout"
    settings = { journal_mode: pragma("journal_mode"), synchronous: pragma("synchronous"), busy_timeout: pragma("busy_timeout") };
    if (settings.journal_mode !== "wal" || settings.synchronous !== 2 || settings.busy_timeout !== 750 ||
        pragma("foreign_keys") !== 1 || (process.platform === "darwin" && pragma("fullfsync") !== 1))
      throw error("JOURNAL_CONFIG", "could not enable durable SQLite settings");
    tx(() => {
      const v=version(); if (!v) db.exec(schema);
      if (v<2) migrateStreams(db);
      else db.exec("DROP INDEX IF EXISTS stream_unsealed"); // early v2; stream_record serves the range seek
      if (v<3) migrateFrontier(db);
    });
    if (stmt("PRAGMA quick_check(1)").get().quick_check !== "ok") throw error("JOURNAL_CORRUPT", "journal integrity check failed");
  } catch (e) { try { db?.close(); } catch {} throw classified(e); }

  return { stmt, run, tx, settings, close() { if (!closed) { db.close(); closed = true; } } };
}

export function openJournal(options) {
  const c = openJournalConnection(options);
  if (!c) return null;
  const { stmt, run, tx, settings, close } = c;
  const legacy = "stream_id IN (SELECT id FROM streams WHERE destination IS NULL)";
  const get = (id) => {
    const r = stmt(`SELECT state,receipt FROM batches WHERE id=? AND ${legacy}`).get(id);
    if (!r) throw error("JOURNAL_STATE", "unknown batch");
    return r;
  };
  return {
    append(sink, kind, body) {
      argument(text(sink) && text(kind), "expected sink and kind");
      const payload = json(body);
      return tx(() => {
        let s=stmt("SELECT id,last_seq FROM streams WHERE sink=? AND destination IS NULL").get(sink);
        if (!s) {
          s={id:randomBytes(16).toString("hex"),last_seq:0};
          stmt("INSERT INTO streams(id,sink,active) VALUES(?,?,0)").run(s.id,sink);
        }
        stmt("UPDATE streams SET last_seq=last_seq+1 WHERE id=?").run(s.id);
        // Include metadata on the first write: an UPDATE of a large payload would leave
        // an extra payload's worth of free pages and can double its peak disk footprint.
        return stmt("INSERT INTO records(sink,kind,body,created_ms,stream_id,stream_seq) VALUES(?,?,?,?,?,?)")
          .run(sink,kind,payload,Date.now(),s.id,s.last_seq+1).lastInsertRowid;
      });
    },
    // Wire bytes: UTF-8 JSONL, one envelope per record in seq order, with a final LF.
    // Store the exact bytes with their membership, not a recipe to reserialize on restart.
    seal(sink, maxRecords = 128) {
      argument(text(sink) && Number.isSafeInteger(maxRecords) && maxRecords > 0, "expected sink and positive batch limit");
      return tx(() => {
        const rows = stmt(`SELECT seq,sink,kind,body,created_ms FROM records WHERE sink=? AND ${legacy} AND batch_id IS NULL ORDER BY seq LIMIT ?`).all(sink, maxRecords);
        if (!rows.length) return null;
        const bytes = Buffer.from(rows.map((r) => json({ ...r, body: JSON.parse(r.body) }) + "\n").join(""));
        const id = randomUUID(), first = rows[0].seq, last = rows.at(-1).seq, sha = digest(bytes), at = Date.now();
        stmt(`INSERT INTO batches(id,sink,sealed_ms,first_seq,last_seq,sha256,state,jsonl,stream_id)
          VALUES(?,?,?,?,?,?,'sealed',?,(SELECT id FROM streams WHERE sink=? AND destination IS NULL))`)
          .run(id, sink, at, first, last, sha, bytes, sink);
        stmt(`UPDATE records SET batch_id=? WHERE sink=? AND ${legacy} AND batch_id IS NULL AND seq BETWEEN ? AND ?`).run(id, sink, first, last);
        return { id, sink, sealed_ms: at, first_seq: first, last_seq: last, sha256: sha, state: "sealed", receipt: null, bytes };
      });
    },
    // Both sealed and uploaded batches are pending until an explicit acknowledgement.
    pending: (sink) => run(() => stmt(`SELECT id,sink,sealed_ms,first_seq,last_seq,sha256,state,receipt,jsonl FROM batches WHERE sink=? AND ${legacy} AND state!='acked' ORDER BY first_seq`).all(sink).map(batch)),
    markUploaded(id, receipt) {
      argument(receipt != null, "upload receipt required");
      const value = json(receipt);
      return tx(() => {
        const r = get(id);
        if (r.state === "sealed") stmt("UPDATE batches SET state='uploaded',receipt=? WHERE id=?").run(value, id);
        else if (r.receipt !== value) throw error("JOURNAL_STATE", "conflicting upload receipt");
      });
    },
    ack: (id) => tx(() => {
      if (get(id).state === "sealed") throw error("JOURNAL_STATE", "cannot acknowledge before upload");
      stmt("UPDATE batches SET state='acked' WHERE id=? AND state='uploaded'").run(id);
    }),
    // Absolute epoch-ms cutoff, exclusive, applied to seal time. Cascades only to this batch's records.
    prune(olderThanMs) {
      argument(Number.isSafeInteger(olderThanMs), "expected epoch milliseconds");
      return tx(() => {
        const n = stmt(`DELETE FROM batches WHERE state='acked' AND ${legacy} AND sealed_ms<?`).run(olderThanMs).changes;
        // all() steps the pragma to completion. The smaller image reaches the main file at checkpoint.
        // Legacy NONE files reuse freed pages immediately; to reclaim disk there, close clients and
        // run PRAGMA auto_vacuum=INCREMENTAL; VACUUM; once, with room for SQLite's temporary copy.
        if (n) stmt("PRAGMA incremental_vacuum").all();
        return n;
      });
    },
    stats: () => run(() => ({ ...settings, version: 3, ...stmt(`SELECT
      (SELECT count(*) FROM records) AS records, (SELECT count(*) FROM records WHERE batch_id IS NULL) AS unsealed,
      count(*) AS batches, count(*) FILTER(WHERE state='sealed') AS sealed,
      count(*) FILTER(WHERE state='uploaded') AS uploaded, count(*) FILTER(WHERE state='acked') AS acked FROM batches`).get() })),
    close,
  };
}
