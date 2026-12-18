import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { journalAvailable, openJournal } from "../journal-store.mjs";

const moduleUrl = new URL("../journal-store.mjs", import.meta.url).href;
const [major, minor] = process.versions.node.split(".").map(Number);
const supported = major >= 24 || major === 23 && minor >= 4 || major === 22 && minor >= 13;
const storeTest = (title, fn) => test(`journal store: ${title}`, { skip: !supported && "requires unflagged node:sqlite" }, fn);
function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "journal-test-"));
  const handles = [];
  t.after(() => {
    try { for (const j of handles) j.close(); }
    finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const dir = path.join(tmp, "private");
  return { dir, open(name = "spool.sqlite3") {
    const j = openJournal({ dir, name }); handles.push(j); return j;
  } };
}
const hash = (b) => createHash("sha256").update(b).digest("hex");
const lines = (b) => b.bytes.toString("utf8").trimEnd().split("\n").map((l) => JSON.parse(l));

test("journal store: runtime capability, explicit unavailable line and no disk on fallback", (t) => {
  const { dir } = fixture(t);
  if (supported) {
    assert.deepEqual(journalAvailable(), { ok: true, reason: null });
  } else {
    const reason = `journal: unavailable (node ${process.versions.node})`;
    assert.deepEqual(journalAvailable(), { ok: false, reason });
    const messages = [], opts = { dir, log: (msg) => messages.push(msg) };
    assert.equal(openJournal(opts), null);
    assert.equal(openJournal(opts), null);
    assert.deepEqual(messages, [`${reason}; continuing in RAM (requires built-in node:sqlite DatabaseSync)`]);
  }
  assert.equal(fs.existsSync(dir), false, "probe/unsupported open creates nothing");
});

storeTest("WAL/FULL, busy timeout, schema and private permissions survive reopen", async (t) => {
  const { dir, open } = fixture(t);
  const j = open();
  assert.equal(j.append("audit", "event", {}), 1);
  assert.deepEqual(j.stats(), { version: 1, journal_mode: "wal", synchronous: 2, busy_timeout: 750,
    records: 1, unsealed: 1, batches: 0, sealed: 0, uploaded: 0, acked: 0 });
  const file = path.join(dir, "spool.sqlite3");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    for (const suffix of ["", "-wal", "-shm"]) assert.equal(fs.statSync(file + suffix).mode & 0o777, 0o600);
  }
  j.close(); j.close();
  assert.throws(() => j.stats(), { code: "JOURNAL_CLOSED" });
  const again = open();
  assert.equal(again.stats().records, 1);
  const { DatabaseSync } = await import("node:sqlite");
  const reader = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(reader.prepare("SELECT version FROM journal_schema").get().version, 1); }
  finally { reader.close(); }
});

storeTest("seal freezes exact UTF-8 bytes and membership across sinks and reopen", (t) => {
  const { open } = fixture(t);
  const j = open(), payload = { text: "snow 雪\nCR\r\n plus \u0000", n: 17 };
  assert.deepEqual([j.append("audit", "done", payload), j.append("tail", "ready", "ok"),
    j.append("audit", "done", payload), j.append("audit", "end", null)], [1, 2, 3, 4]);
  const a = j.seal("audit", 2);
  assert.deepEqual([a.first_seq, a.last_seq, a.state, a.sha256], [1, 3, "sealed", hash(a.bytes)]);
  const decoded = lines(a);
  assert.deepEqual(decoded.map((r) => [r.seq, r.sink, r.kind, r.body]), [[1, "audit", "done", payload], [3, "audit", "done", payload]]);
  const expected = Buffer.from(decoded.map((r) => JSON.stringify(r) + "\n").join(""), "utf8");
  assert.deepEqual(a.bytes, expected);
  const tail = j.seal("tail", 1), last = j.seal("audit", 2);
  assert.deepEqual(lines(tail).map((r) => r.seq), [2]);
  assert.deepEqual(lines(last).map((r) => r.seq), [4]);
  assert.equal(j.seal("audit", 1), null);
  a.bytes.fill(0); j.close();
  const [persisted, rest] = open().pending("audit");
  assert.deepEqual([persisted.id, rest.id], [a.id, last.id]);
  assert.deepEqual(persisted.bytes, expected);
  assert.equal(hash(persisted.bytes), persisted.sha256);
});

storeTest("receipt, ack and prune are ordered, replayable and never reuse a pruned sequence", (t) => {
  const { open } = fixture(t);
  const j = open();
  for (const sink of ["audit", "audit", "tail", "tail"]) j.append(sink, "record", sink);
  const a = j.seal("audit", 1), b = j.seal("audit", 1), c = j.seal("tail", 1), receipt = { commit: "fixture" };
  assert.throws(() => j.ack(a.id), { code: "JOURNAL_STATE" });
  assert.throws(() => j.markUploaded("missing", receipt), { code: "JOURNAL_STATE" });
  j.markUploaded(a.id, receipt); j.markUploaded(a.id, receipt);
  assert.throws(() => j.markUploaded(a.id, "different"), { code: "JOURNAL_STATE" });
  j.markUploaded(b.id, "b");
  j.close();
  const r = open();
  assert.equal(r.pending("audit")[0].state, "uploaded");
  assert.deepEqual(r.pending("audit")[0].receipt, receipt);
  r.ack(a.id); r.ack(a.id); r.markUploaded(a.id, receipt);
  assert.equal(r.prune(a.sealed_ms), 0);
  assert.equal(r.prune(Number.MAX_SAFE_INTEGER), 1);
  assert.deepEqual(r.pending("audit").map((x) => x.id), [b.id]);
  assert.deepEqual(r.pending("tail").map((x) => x.id), [c.id]);
  assert.deepEqual([r.stats().records, r.stats().unsealed], [3, 1]);
  r.ack(b.id); r.markUploaded(c.id, "c"); r.ack(c.id);
  const d = r.seal("tail", 1); r.markUploaded(d.id, "d"); r.ack(d.id);
  assert.equal(r.prune(Number.MAX_SAFE_INTEGER), 3);
  assert.equal(r.stats().records, 0);
  assert.equal(r.append("tail", "new", null), 5);
});

storeTest("SIGKILL at the seal commit boundary recovers committed records exactly once", (t) => {
  const { dir, open } = fixture(t);
  // Fault injection is child-only; no production test hook. Kill after the transaction
  // wrote the batch and assigned membership, immediately before SQLite commits either.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { writeSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    import { openJournal } from ${JSON.stringify(moduleUrl)};
    const j = openJournal({dir: process.argv[1]});
    for (let i=1; i<=9; i++) j.append("audit","n",{i});
    const prior=j.seal("audit",3);
    const original=DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec=function(sql) {
      if(sql==="COMMIT") {
        writeSync(1, JSON.stringify({at:"before-seal-commit",id:prior.id,sha:prior.sha256}));
        process.kill(process.pid,"SIGKILL");
        throw Error("SIGKILL returned");
      }
      return original.call(this,sql);
    };
    j.seal("audit",4);
  `, dir], { encoding: "utf8", timeout: 15000 });
  assert.ifError(child.error);
  assert.ok(child.signal === "SIGKILL" || (process.platform === "win32" && child.status === 1), `exit=${child.status}, signal=${child.signal}: ${child.stderr}`);
  const marker = JSON.parse(child.stdout); assert.equal(marker.at, "before-seal-commit");
  const j = open();
  assert.deepEqual([j.stats().records, j.stats().batches, j.stats().unsealed], [9, 1, 6]);
  const [prior] = j.pending("audit");
  assert.equal(prior.id, marker.id); assert.equal(hash(prior.bytes), marker.sha);
  const rest = j.seal("audit", 6);
  assert.equal(hash(rest.bytes), rest.sha256);
  assert.deepEqual([...lines(prior), ...lines(rest)].map((r) => [r.seq, r.body.i]),
    Array.from({ length: 9 }, (_, i) => [i + 1, i + 1]));
  assert.equal(j.seal("audit", 1), null);
});

storeTest("lock and corruption are explicit and leave a sibling journal intact", async (t) => {
  const { dir, open } = fixture(t);
  const good = open("good.db"); good.append("tail", "ok", 1);
  const busy = open("busy.db"); busy.append("audit", "first", 1);
  const { DatabaseSync } = await import("node:sqlite");
  const holder = new DatabaseSync(path.join(dir, "busy.db")); holder.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => busy.append("audit", "locked", 2), { code: "JOURNAL_LOCKED" });
    assert.throws(() => open("busy.db"), { code: "JOURNAL_LOCKED" });
  } finally { holder.exec("ROLLBACK"); holder.close(); }
  assert.equal(busy.append("audit", "next", 3), 2);
  const bad = path.join(dir, "bad.db"), before = Buffer.from("preserve this non-database".repeat(12));
  fs.writeFileSync(bad, before, { mode: 0o600 });
  assert.throws(() => open("bad.db"), { code: "JOURNAL_CORRUPT" });
  assert.deepEqual(fs.readFileSync(bad), before);
  good.close(); assert.deepEqual(lines(open("good.db").seal("tail", 5)).map((r) => r.body), [1]);
});

storeTest("refuses other schemas, unsafe names, symlinks and public POSIX directories", async (t) => {
  const { dir, open } = fixture(t);
  const j = open(); j.close();
  for (const name of ["../other", "x/y.db", "spool.sqlite3-wal", "CON.db"]) {
    assert.throws(() => open(name), { code: "JOURNAL_ARGUMENT" });
  }
  const file = path.join(dir, "spool.sqlite3");
  const { DatabaseSync } = await import("node:sqlite");
  const newer = new DatabaseSync(file); newer.exec("UPDATE journal_schema SET version=2"); newer.close();
  assert.throws(() => open(), { code: "JOURNAL_SCHEMA" });
  if (process.platform !== "win32") {
    fs.symlinkSync(file, path.join(dir, "link"));
    assert.throws(() => open("link"), { code: "JOURNAL_UNSAFE" });
    fs.chmodSync(dir, 0o755);
    try { assert.throws(() => open("new.db"), { code: "JOURNAL_UNSAFE" }); }
    finally { fs.chmodSync(dir, 0o700); }
  }
});
