import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// TODO-6 #79 part 1-2: limits and expiry for upload_chunk pieces.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-us-"));
process.env.UPLOAD_DIR = ROOT;
const S = await import("../upload-store.mjs");
const A = await import("../aggregator.mjs");
const t = A.makeTools({ gh: async () => { throw new Error("no GitHub in this test"); } });
const b64 = (n, c = "a") => Buffer.alloc(n, c).toString("base64");
const ENV_KEYS = ["UPLOAD_IDLE_MS", "UPLOAD_MAX_OPEN", "UPLOAD_MAX_TOTAL_MB", "UPLOAD_MIN_FREE_MB"];
function reset(env = {}) {
  for (const k of fs.readdirSync(ROOT)) fs.rmSync(path.join(ROOT, k), { recursive: true, force: true });
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, { UPLOAD_MIN_FREE_MB: "0" }, env);
  S._resetUploadStats();
}

test("uploadConfig: defaults and bounds", () => {
  assert.deepEqual(S.uploadConfig({}), { idleMs: 3600000, maxOpen: 50, maxTotalMb: 2000, minFreeMb: 256 });
  assert.deepEqual(S.uploadConfig({ UPLOAD_IDLE_MS: "5", UPLOAD_MAX_OPEN: "x", UPLOAD_MAX_TOTAL_MB: "300", UPLOAD_MIN_FREE_MB: "0" }),
    { idleMs: 3600000, maxOpen: 50, maxTotalMb: 300, minFreeMb: 0 });
});

test("idle uploads are deleted; a read keeps an upload alive", async () => {
  reset();
  const a = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  const b = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  const old = Date.now() - 2 * 3600000;
  fs.utimesSync(path.join(ROOT, a.upload_id), new Date(old), new Date(old));
  // T-02: reading a still-live session extends its life; expired IDs are never revived.
  const live = Date.now() - 1800000;
  fs.utimesSync(path.join(ROOT, b.upload_id), new Date(live), new Date(live));
  A.readUpload(b.upload_id); // reading refreshes b
  assert.equal(S.sweepUploads(ROOT), 1);
  assert.equal(fs.existsSync(path.join(ROOT, a.upload_id)), false);
  assert.equal(fs.existsSync(path.join(ROOT, b.upload_id)), true);
  assert.throws(() => A.readUpload(a.upload_id), /not found.*UPLOAD_IDLE_MS/);
  await assert.rejects(t.upload_chunk({ upload_id: a.upload_id, seq: 1, data_base64: b64(5) }), /not found.*start again with seq 0/);
  assert.equal(S.uploadStats(ROOT).expired, 1);
});

test("UPLOAD_MAX_OPEN: a new upload over the count is refused; existing ones still take pieces", async () => {
  reset({ UPLOAD_MAX_OPEN: "2" });
  const a = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  await assert.rejects(t.upload_chunk({ seq: 0, data_base64: b64(10) }), /refused, piece not stored: 2 uploads.*UPLOAD_MAX_OPEN = 2/);
  assert.equal(fs.readdirSync(ROOT).length, 2, "nothing created");
  const more = await t.upload_chunk({ upload_id: a.upload_id, seq: 1, data_base64: b64(10) });
  assert.equal(more.stored, true);
  assert.equal(S.uploadStats(ROOT).refused, 1);
});

test("UPLOAD_MAX_TOTAL_MB: bytes over all uploads; re-sending a piece counts only once", async () => {
  reset({ UPLOAD_MAX_TOTAL_MB: "50" });
  const MB = 1048576;
  const a = await t.upload_chunk({ seq: 0, data_base64: b64(30 * MB) });
  await assert.rejects(t.upload_chunk({ seq: 0, data_base64: b64(25 * MB) }), /would be 55 MB.*UPLOAD_MAX_TOTAL_MB = 50/);
  const again = await t.upload_chunk({ upload_id: a.upload_id, seq: 0, data_base64: b64(30 * MB, "b") });
  assert.equal(again.stored, true, "replacing a piece does not double count");
  const ok = await t.upload_chunk({ seq: 0, data_base64: b64(19 * MB) });
  assert.equal(ok.stored, true);
  assert.equal(A.readUpload(a.upload_id).length, 30 * MB);
});

test("UPLOAD_MIN_FREE_MB: refuse when the disk would get too full", () => {
  reset({ UPLOAD_MIN_FREE_MB: "1000" });
  const statfs = () => ({ bavail: 1500, bsize: 1048576 }); // 1500 MB free
  assert.doesNotThrow(() => S.checkUploadPiece(ROOT, { isNew: true, addBytes: 100 * 1048576, statfs }));
  assert.throws(() => S.checkUploadPiece(ROOT, { isNew: true, addBytes: 600 * 1048576, statfs }), /under 1000 MB free \(now 1500 MB/);
});

test("uploadStats reports the pool", async () => {
  reset();
  await t.upload_chunk({ seq: 0, data_base64: b64(100) });
  const st = S.uploadStats(ROOT);
  assert.equal(st.open, 1);
  assert.equal(st.bytes, 100);
  assert.equal(st.max_open, 50);
  assert.ok(st.free_mb === null || st.free_mb > 0);
});

// ---- #79 part 7 (live 2026-12-02): committed uploads no longer block new ones ----
test('T-02: sweep precedes continuation checks for replacement and append, including quota accounting',async()=>{
  for(const seq of [0,2]) {
    reset({UPLOAD_MAX_OPEN:'1'});
    const {upload_id}=await t.upload_chunk({seq:0,data_base64:b64(5)});
    await t.upload_chunk({upload_id,seq:1,data_base64:b64(7)});
    const dir=path.join(ROOT,upload_id), old=new Date(Date.now()-7200000);
    fs.utimesSync(dir,old,old);
    await assert.rejects(t.upload_chunk({upload_id,seq,data_base64:b64(2)}),/not found|expired/);
    assert.equal(fs.existsSync(dir),false);
    const fresh=await t.upload_chunk({seq:0,data_base64:b64(4)});
    assert.equal(fresh.total_bytes,4);assert.equal(S.uploadStats(ROOT).bytes,4);
    fs.mkdirSync(dir);assert.throws(()=>A.readUpload(upload_id),/not found/);
  }
});

test('T-07: late write_binary and commit_files completions cannot spend a replacement generation',async()=>{
  const prev=process.env.ALLOWED_OWNERS;process.env.ALLOWED_OWNERS='o';
  try {
    for(const tool of ['write_binary','commit_files']) {
      reset();
      let resume,entered;
      const gate=new Promise(r=>{resume=r;}), started=new Promise(r=>{entered=r;});
      const backend=commitGh();
      const tc=A.makeTools({gh:async(...args)=>{if(args[0]==='PATCH'){entered();await gate;}return backend(...args);}});
      const {upload_id}=await tc.upload_chunk({seq:0,data_base64:b64(6)});
      const file={path:'x.bin',upload_id};
      const pending=tc[tool]({owner:'o',repo:'r',branch:'late-'+tool,message:'fixture',...(tool==='commit_files'?{files:[file]}:file)});
      await Promise.race([started,pending]);
      try {await tc.upload_chunk({upload_id,seq:0,data_base64:b64(6,'b')});} finally {resume();}
      assert.equal((await pending).written,true);
      assert.equal(S.uploadStats(ROOT).spent,0);
      assert.equal(A.readUpload(upload_id).toString(),'bbbbbb');
    }
  } finally {if(prev===undefined)delete process.env.ALLOWED_OWNERS;else process.env.ALLOWED_OWNERS=prev;}
});

function commitGh() {
  return async (method, url, body) => {
    if (url.includes("/git/ref/heads/")) return { status: 200, data: { object: { sha: "h" } } };
    if (url.includes("/git/commits/") && method === "GET") return { status: 200, data: { tree: { sha: "t" } } };
    if (url.endsWith("/git/blobs")) { const b = Buffer.from(body.content, "base64"); return { status: 201, data: { sha: (await import("node:crypto")).createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest("hex") } }; }
    if (url.endsWith("/git/trees")) return { status: 201, data: { sha: "t2" } };
    if (method === "GET" && url.includes("/contents")) return { status: 404, data: { message: "Not Found" } }; // folder check: new path
    if (url.endsWith("/git/commits")) return { status: 201, data: { sha: "c" } };
    if (method === "PATCH") return { status: 200, data: {} };
    throw new Error(`unexpected ${method} ${url}`);
  };
}

test("commit_files marks its uploads spent; they stay readable", async () => {
  reset();
  const tc = A.makeTools({ gh: commitGh() });
  const u = await tc.upload_chunk({ seq: 0, data_base64: b64(10) });
  const prev = process.env.ALLOWED_OWNERS;
  process.env.ALLOWED_OWNERS = "o";
  try { await tc.commit_files({ owner: "o", repo: "r", branch: "main", message: "m", files: [{ path: "x.bin", upload_id: u.upload_id }] }); }
  finally { if (prev === undefined) delete process.env.ALLOWED_OWNERS; else process.env.ALLOWED_OWNERS = prev; }
  assert.equal(fs.existsSync(path.join(ROOT, `${u.upload_id}.spent`)), true);
  assert.equal(A.readUpload(u.upload_id).length, 10, "still usable for a repeated commit");
  assert.equal(S.uploadStats(ROOT).spent, 1);
});

test("at UPLOAD_MAX_OPEN a new upload deletes the OLDEST spent upload instead of being refused", async () => {
  reset({ UPLOAD_MAX_OPEN: "3" });
  const a = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  const b = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  const c = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  S.markSpent(path.join(ROOT, b.upload_id));
  S.markSpent(path.join(ROOT, c.upload_id));
  const old = Date.now() - 60000;
  fs.utimesSync(path.join(ROOT, c.upload_id), new Date(old), new Date(old)); // c is the older spent one
  const d = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  assert.equal(d.stored, true);
  assert.equal(fs.existsSync(path.join(ROOT, c.upload_id)), false, "oldest spent deleted");
  assert.equal(fs.existsSync(path.join(ROOT, `${c.upload_id}.spent`)), false, "its marker too");
  assert.equal(fs.existsSync(path.join(ROOT, b.upload_id)), true, "only as many as needed");
  assert.equal(fs.existsSync(path.join(ROOT, a.upload_id)), true, "unfinished upload never deleted");
  assert.equal(S.uploadStats(ROOT).evicted_spent, 1);
});

test("no spent uploads -> still refused as before; unfinished uploads are never evicted", async () => {
  reset({ UPLOAD_MAX_OPEN: "2" });
  await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  await assert.rejects(t.upload_chunk({ seq: 0, data_base64: b64(10) }), /UPLOAD_MAX_OPEN = 2/);
});

test("UPLOAD_MAX_TOTAL_MB: spent uploads are deleted to make room for bytes too", async () => {
  reset({ UPLOAD_MAX_TOTAL_MB: "50" });
  const big = await t.upload_chunk({ seq: 0, data_base64: Buffer.alloc(30 * 1048576, 1).toString("base64") });
  S.markSpent(path.join(ROOT, big.upload_id));
  const n = await t.upload_chunk({ seq: 0, data_base64: Buffer.alloc(30 * 1048576, 2).toString("base64") });
  assert.equal(n.stored, true);
  assert.equal(fs.existsSync(path.join(ROOT, big.upload_id)), false);
});

test("writing a new piece to a spent upload makes it unspent (and it is never evicted for itself)", async () => {
  reset({ UPLOAD_MAX_OPEN: "1" });
  const u = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  S.markSpent(path.join(ROOT, u.upload_id));
  await t.upload_chunk({ upload_id: u.upload_id, seq: 1, data_base64: b64(10) });
  assert.equal(fs.existsSync(path.join(ROOT, `${u.upload_id}.spent`)), false);
  assert.equal(A.readUpload(u.upload_id).length, 20);
  await assert.rejects(t.upload_chunk({ seq: 0, data_base64: b64(10) }), /UPLOAD_MAX_OPEN = 1/, "no longer spent -> protected");
});

test("sweep removes markers whose upload is gone", () => {
  reset();
  fs.writeFileSync(path.join(ROOT, `${"ab".repeat(16)}.spent`), "");
  S.sweepUploads(ROOT);
  assert.equal(fs.readdirSync(ROOT).length, 0);
});

// delete_upload (runner 0.22.0): clear abandoned uploads without waiting for expiry or restarting the runner.
test("delete_upload by id: unfinished upload removed at once, frees the UPLOAD_MAX_OPEN slot; unknown id -> not_found", async () => {
  reset({ UPLOAD_MAX_OPEN: "2" });
  const a = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  await t.upload_chunk({ upload_id: a.upload_id, seq: 2, data_base64: b64(7) }); // gap at seq 1 = unfinished
  const b = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  await assert.rejects(t.upload_chunk({ seq: 0, data_base64: b64(10) }), /UPLOAD_MAX_OPEN/);
  const ghost = "ab".repeat(16);
  const r = await t.delete_upload({ upload_ids: [a.upload_id, ghost] });
  assert.deepEqual(r.deleted.map((d) => [d.upload_id, d.bytes, d.pieces, d.spent]), [[a.upload_id, 17, 2, false]]);
  assert.deepEqual(r.not_found, [ghost]);
  assert.equal(r.freed_bytes, 17);
  assert.equal(r.uploads_now.open, 1);
  assert.equal(fs.existsSync(path.join(ROOT, a.upload_id)), false);
  assert.equal(fs.existsSync(path.join(ROOT, b.upload_id)), true, "other uploads untouched");
  await t.upload_chunk({ seq: 0, data_base64: b64(10) }); // the slot is free again
  const again = await t.delete_upload({ upload_id: a.upload_id });
  assert.deepEqual([again.deleted.length, again.not_found], [0, [a.upload_id]], "repeat is safe");
  assert.equal(S.uploadStats(ROOT).deleted, 1);
});

test("delete_upload idle_minutes: only uploads idle at least that long; spent marker removed too", async () => {
  reset();
  const a = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  const b = await t.upload_chunk({ seq: 0, data_base64: b64(10) });
  const old = Date.now() - 30 * 60000;
  fs.utimesSync(path.join(ROOT, a.upload_id), new Date(old), new Date(old));
  S.markSpent(path.join(ROOT, a.upload_id));
  const r = await t.delete_upload({ idle_minutes: 20 });
  assert.deepEqual(r.deleted.map((d) => d.upload_id), [a.upload_id]);
  assert.equal(r.deleted[0].spent, true);
  assert.ok(r.deleted[0].idle_minutes >= 29);
  assert.equal(fs.existsSync(path.join(ROOT, `${a.upload_id}.spent`)), false);
  assert.equal(fs.existsSync(path.join(ROOT, b.upload_id)), true, "recent upload kept");
});

test("delete_upload: argument checks", async () => {
  reset();
  await assert.rejects(t.delete_upload({}), /upload_id, upload_ids or idle_minutes/);
  await assert.rejects(t.delete_upload({ upload_id: "ab".repeat(16), idle_minutes: 5 }), /not both/);
  await assert.rejects(t.delete_upload({ idle_minutes: 0 }), /at least 1/);
  await assert.rejects(t.delete_upload({ upload_id: "../etc" }), /bad upload_id/);
  await assert.rejects(t.delete_upload({ upload_ids: Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(32, "0")) }), /at most 100/);
});
