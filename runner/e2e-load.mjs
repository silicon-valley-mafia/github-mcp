#!/usr/bin/env node
// custom GitHub MCP - upload load test (#79 part 7), as an MCP client through this deployment's Worker.
// 1. BIG: one file of LOAD_BIG_MB sent by files PUT, or 1 MB pieces if unavailable, committed
//    with write_binary + expected_sha256, then read back (sha256 only).
// 2. PARALLEL: LOAD_PARALLEL uploads at once, each LOAD_PIECES pieces of LOAD_PIECE_KB, all pieces in flight together,
//    then ONE commit_files with every upload; each file's sha256 checked.
// Measures per-piece latency (p50 / p95 / max), throughput, errors by code, retries, and server_info before / after
// (uploads, memory peak, restarts, refusals). Writes only to a temporary branch "load/<run>" of the throwaway
// repository E2E_REPO (name must contain "sandbox") and deletes it. Needs WORKER_URL, MCP_KEY, GITHUB_REPOSITORY_OWNER.
// Cleanup (2026-12-03): the delete is retried on 429 / busy (run 46874307620 left a 90 MB load/74307620 behind after
// one HTTP 429), and each run first removes load/<digits> branches left by earlier runs - safe because load tests never
// overlap (concurrency group custom-github-mcp-load). LOAD_CLEAN_WAIT_MS = first retry wait (default 20000).
import fs from "node:fs";
import crypto from "node:crypto";
import {streamUpload} from './load-stream.mjs';

const W = String(process.env.WORKER_URL || "").replace(/\/+$/, "");
const KEY = String(process.env.MCP_KEY || "").split(/[\s,]+/).filter(Boolean)[0];
const O = process.env.E2E_OWNER || process.env.GITHUB_REPOSITORY_OWNER;
const R = process.env.E2E_REPO || "mcp-tool-sandbox";
if (!/sandbox/i.test(R) || R === String(process.env.GITHUB_REPOSITORY || "").split("/")[1]) {
  console.error("E2E_REPO must be a throwaway repository whose name contains \"sandbox\""); process.exit(2);
}
if (!W || !KEY || !O) { console.error("WORKER_URL, MCP_KEY and GITHUB_REPOSITORY_OWNER are required"); process.exit(2); }
const int = (v, d, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : d; };
const BIG_MB = int(process.env.LOAD_BIG_MB, 24, 0, 95);
const BIG_PAR = int(process.env.LOAD_BIG_PARALLEL, 4, 1, 16);
const PAR = int(process.env.LOAD_PARALLEL, 8, 0, 48);
const PIECES = int(process.env.LOAD_PIECES, 4, 1, 50);
const PIECE_KB = int(process.env.LOAD_PIECE_KB, 768, 1, 1400); // 1400 KB raw = ~1.87 MB base64, under the 2 MB cap
const CLEAN_WAIT_MS = int(process.env.LOAD_CLEAN_WAIT_MS, 20000, 0, 120000);
const RUN = String(process.env.GITHUB_RUN_ID || Date.now()).slice(-8);
const B = `load/${RUN}`;
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let id = 0;
const lat = { piece: [], other: [] };
const errors = {};
let retries = 0;
async function rpc(name, args) {
  const t0 = Date.now();
  const res = await fetch(`${W}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: ["Bearer", KEY].join(" "), "x-mcp-test": "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(170000),
  });
  const text = await res.text();
  (name === "upload_chunk" ? lat.piece : lat.other).push(Date.now() - t0);
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).pop() || text;
  let j;
  try { j = JSON.parse(data); } catch { return { err: `HTTP ${res.status}: ${text.slice(0, 160)}` }; }
  if (j.error) return { err: j.error.message };
  const out = (j.result?.content || []).map((c) => c.text || "").join("\n");
  if (j.result?.isError) return { err: out };
  let parsed;
  try { parsed = JSON.parse(out); } catch { parsed = out; }
  // A tool that answers JSON must answer JSON: anything else is reported with its raw text (live 2026-12-02: some
  // seq-0 upload_chunk replies had no upload_id under 300 calls in flight).
  if (name === "upload_chunk" && (!parsed || typeof parsed !== "object" || !parsed.upload_id)) {
    return { err: `UNEXPECTED_REPLY (http ${res.status}, ${j.result?.content?.length} item(s)): ${String(out).slice(0, 300)}` };
  }
  return { ok: parsed };
}
const codeOf = (m) => (/^([A-Z_]{6,})/.exec(String(m)) || [, String(m).slice(0, 60)])[1];
const RETRYABLE = /^(RUNNER_BUSY|RUNNER_STARTING|RUNNER_LOW_MEMORY|RUNNER_RESTARTING|TIMEOUT|RATE_LIMITED)|HTTP 5\d\d|fetch failed/;
async function call(name, args, tries = 3) {
  for (let i = 1; ; i++) {
    let r;
    try { r = await rpc(name, args); } catch (e) { r = { err: `fetch failed: ${e.message}` }; }
    if (!r.err) return r.ok;
    const c = codeOf(r.err);
    errors[c] = (errors[c] || 0) + 1;
    if (i >= tries || !RETRYABLE.test(r.err)) throw new Error(`${name}: ${r.err.slice(0, 300)}`);
    retries++;
    await sleep(/RUNNER_STARTING/.test(r.err) ? 20000 : /RATE_LIMITED/.test(r.err) ? 61000 : 3000 * i);
  }
}
async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } }));
}
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
async function sendUpload(buf, pieceBytes, parallel) {
  const parts = [];
  for (let o = 0; o < buf.length; o += pieceBytes) parts.push(buf.subarray(o, o + pieceBytes));
  const first = await call("upload_chunk", { seq: 0, data_base64: parts[0].toString("base64"), chunk_sha256: sha256(parts[0]) });
  const uid = first.upload_id;
  let last = first;
  await pool(parts.slice(1), parallel, async (p, i) => {
    const r = await call("upload_chunk", { seq: i + 1, upload_id: uid, data_base64: p.toString("base64"), chunk_sha256: sha256(p) });
    if (!r.stored) throw new Error(`piece ${i + 1} not stored: ${r.reason}`);
    if (r.pieces >= (last.pieces || 0)) last = r;
  });
  return { uid, pieces: parts.length };
}

// Delete a scratch branch, retrying when the Worker / GitHub is only busy. Uses rpc() directly so cleanup errors don't
// count in the load metrics. Returns true when deleted.
const CLEAN_RETRY = /HTTP 429|RATE_LIMITED|RUNNER_BUSY|RUNNER_STARTING|RUNNER_RESTARTING|RUNNER_LOW_MEMORY|TIMEOUT|HTTP 5\d\d|fetch failed/;
async function removeBranch(name, sha) {
  const args = sha ? { owner: O, repo: R, branch: name, expected_sha: sha } : { owner: O, repo: R, branch: name };
  for (let i = 1; ; i++) {
    let r;
    try { r = await rpc("delete_branch", args); } catch (e) { r = { err: `fetch failed: ${e.message}` }; }
    if (!r.err) { console.log(`cleanup: ${name} deleted`); return true; }
    if (i >= 4 || !CLEAN_RETRY.test(r.err)) { console.log(`cleanup: ${name} NOT deleted - ${String(r.err).slice(0, 120)}`); return false; }
    await sleep(CLEAN_WAIT_MS * i);
  }
}

const rows = [];
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  rows.push(`| ${ok ? "PASS" : "**FAIL**"} | ${name} | ${String(detail).replace(/\|/g, "/").slice(0, 200)} |`);
};
const metrics = {};
const info = async () => (await call("server_info", {})); // server_info takes no arguments (refused since runner 0.37.1)

try {
  await call("wake_runner", {});
  const before = await info();
  metrics.runner = `${before.runner_version} run ${before.run_id}`;
  const main = await call("github_api", { path: `/repos/${O}/${R}/git/ref/heads/main` });
  // Housekeeping uses rpc() (not call()) so its errors never count in the load metrics / 5xx check.
  let old;
  try { old = await rpc("github_api", { path: `/repos/${O}/${R}/git/matching-refs/heads/load/` }); } catch (e) { old = { err: `fetch failed: ${e.message}` }; }
  if (old.err) console.log(`cleanup: could not list old load/ branches - ${String(old.err).slice(0, 120)}`);
  for (const ref of Array.isArray(old.ok && old.ok.data) ? old.ok.data : []) {
    const name = String(ref.ref || "").replace(/^refs\/heads\//, "");
    if (/^load\/\d+$/.test(name) && name !== B) await removeBranch(name, ref.object && ref.object.sha);
  }
  await call("github_api", { method: "POST", path: `/repos/${O}/${R}/git/refs`, body: { ref: `refs/heads/${B}`, sha: main.data.object.sha } });

  if (BIG_MB > 0) {
    const big = crypto.randomBytes(BIG_MB * 1048576);
    const t0 = Date.now();
    const args = { owner: O, repo: R, branch: B, path: `load/${RUN}/big.bin`, message: `load: ${BIG_MB} MB`, expected_sha256: sha256(big) };
    const commit = await streamUpload(`${W}/mcp`,KEY,()=>++id,args,big);
    const u = commit ? {pieces:0} : await sendUpload(big, 1048576, BIG_PAR);
    const tUp = Date.now() - t0;
    const t1 = Date.now();
    const w = commit ? await commit() : await call("write_binary", {...args,upload_id:u.uid});
    const tCommit = Date.now() - t1;
    check(`big: ${BIG_MB} MB via ${commit?'files PUT':`${u.pieces} x 1 MB chunks`} committed byte-exact`, w.sha256_match === true || w.sha256 === sha256(big),
      `upload ${(tUp / 1000).toFixed(1)} s (${(BIG_MB / (tUp / 1000)).toFixed(2)} MB/s), commit ${(tCommit / 1000).toFixed(1)} s`);
    const back = await call("read_file_any_size", { owner: O, repo: R, path: `load/${RUN}/big.bin`, ref: B, as: "none" });
    check("big: read back from GitHub = same sha256", back.sha256 === sha256(big), `${back.size} bytes`);
    metrics.big = { mb: BIG_MB, transport:commit?'files':'chunks', pieces: u.pieces, upload_s: tUp / 1000, commit_s: tCommit / 1000 };
  }

  if (PAR > 0) {
    const files = Array.from({ length: PAR }, () => crypto.randomBytes(PIECES * PIECE_KB * 1024));
    const t0 = Date.now();
    const ups = await Promise.all(files.map((f) => sendUpload(f, PIECE_KB * 1024, PIECES)));
    const tUp = Date.now() - t0;
    const mb = (PAR * PIECES * PIECE_KB) / 1024;
    const mid = await info();
    check(`parallel: ${PAR} uploads x ${PIECES} pieces x ${PIECE_KB} KB all in flight`, ups.every((u) => u.pieces === PIECES),
      `${mb.toFixed(1)} MB in ${(tUp / 1000).toFixed(1)} s (${(mb / (tUp / 1000)).toFixed(2)} MB/s); runner holds ${mid.uploads.open} uploads / ${(mid.uploads.bytes / 1048576).toFixed(1)} MB`);
    const t1 = Date.now();
    const c = await call("commit_files", { owner: O, repo: R, branch: B, message: `load: ${PAR} parallel uploads`, files: ups.map((u, i) => ({ path: `load/${RUN}/p${i}.bin`, upload_id: u.uid })) });
    const bad = files.filter((f, i) => !c.files || !c.files[`load/${RUN}/p${i}.bin`] || c.files[`load/${RUN}/p${i}.bin`].sha256 !== sha256(f)).length;
    check(`parallel: one commit_files with all ${PAR} uploads, every file byte-exact`, bad === 0, `${bad} mismatched, commit ${((Date.now() - t1) / 1000).toFixed(1)} s`);
    metrics.parallel = { uploads: PAR, pieces: PIECES, piece_kb: PIECE_KB, mb, upload_s: tUp / 1000 };
  }

  const after = await info();
  metrics.after = { uploads_open: after.uploads.open, upload_refused: after.uploads.refused, mem_peak_pct: after.memory.peak_pct,
    mem_refused: after.memory.refused, restarts: after.memory.restarts, same_runner: after.run_id === before.run_id };
  check("runner stayed healthy (no memory refusals / restarts, no upload refusals, same run)",
    after.memory.restarts === before.memory.restarts && after.memory.refused === before.memory.refused && after.uploads.refused === before.uploads.refused && after.run_id === before.run_id,
    `peak memory ${after.memory.peak_pct}%, restarts ${after.memory.restarts}, refused ${after.memory.refused}/${after.uploads.refused}`);
  check("Worker CPU: no Cloudflare 1102 / 5xx on any call", !Object.keys(errors).some((k) => /1102|HTTP 5/.test(k)), JSON.stringify(errors));
} catch (e) {
  check("run", false, e.message);
}
if (!(await removeBranch(B))) rows.push(`| WARN | cleanup | ${B} was not deleted; the next load run removes it |`);

metrics.latency_ms = { pieces: lat.piece.length, p50: pct(lat.piece, 0.5), p95: pct(lat.piece, 0.95), max: pct(lat.piece, 1) };
metrics.errors = errors;
metrics.retries = retries;
console.log(JSON.stringify(metrics));
fs.mkdirSync("e2e", { recursive: true });
fs.writeFileSync("e2e/load-result.md", `### custom GitHub MCP - upload load test\n\n| result | check | detail |\n|---|---|---|\n${rows.join("\n")}\n\nPiece latency: ${metrics.latency_ms.pieces} pieces, p50 ${metrics.latency_ms.p50} ms, p95 ${metrics.latency_ms.p95} ms, max ${metrics.latency_ms.max} ms. Retries: ${retries}. Errors: \`${JSON.stringify(errors)}\`\n\n\`\`\`json\n${JSON.stringify(metrics, null, 1)}\n\`\`\`\n\n${failed ? `**${failed} failed**` : "All passed."}\n`);
process.exit(failed ? 1 : 0);
