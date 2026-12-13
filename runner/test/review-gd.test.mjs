// Agent review 2026-12-13 (TODO 376), batch G-D (runner part): G19 wait_for_checks waits for workflow runs that
// have no check runs yet; G20 download_folder cache drops expired entries and never keeps the whole archive.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import zlib from "node:zlib";
import { makeCiTools } from "../ci-tools.mjs";
import { makeFolderTools } from "../folder-tools.mjs";

process.env.ALLOWED_OWNERS = "me";
const SHA = "b".repeat(40);
const ok = (data) => ({ status: 200, data });
const cr = (name, status, conclusion) => ({ name, status, conclusion, html_url: "u", id: 1 });

function ciRig(frames, runFrames) {
  let i = 0, j = 0, t = 0;
  const gh = async (m, url) => {
    if (url.includes("/check-runs")) return ok({ check_runs: frames[Math.min(i++, frames.length - 1)] });
    if (url.endsWith("/status?per_page=100")) return ok({ statuses: [] });
    if (url.includes("/actions/runs?head_sha=")) {
      if (!runFrames) { const e = new Error("GitHub API 403: Resource not accessible"); e.status = 403; throw e; }
      return ok({ workflow_runs: runFrames[Math.min(j++, runFrames.length - 1)] });
    }
    throw new Error("unexpected " + url);
  };
  return makeCiTools({ gh, now: () => t, sleep: async (ms) => { t += ms; } }).tools;
}

test("G19: all check runs green but a workflow run is still queued -> keep waiting; then success", async () => {
  const green = [cr("test", "completed", "success")];
  const tools = ciRig([green], [
    [{ id: 1, workflow_id: 10, name: "ci", status: "completed" }, { id: 2, workflow_id: 20, name: "deploy", status: "queued", html_url: "d" }],
    [{ id: 1, workflow_id: 10, name: "ci", status: "completed" }, { id: 2, workflow_id: 20, name: "deploy", status: "completed" }],
  ]);
  const r = await tools.wait_for_checks({ owner: "me", repo: "r", ref: SHA, poll_s: 5 });
  assert.equal(r.state, "success");
  assert.equal(r.polls, 2, "the queued deploy run kept it waiting one more poll");
  const one = await ciRig([green], [[{ id: 2, workflow_id: 20, name: "deploy", status: "queued" }]]).wait_for_checks({ owner: "me", repo: "r", ref: SHA, timeout_s: 0 });
  assert.equal(one.state, "pending");
  assert.equal(one.finished, false);
  assert.ok(one.checks.some((c) => c.kind === "workflow_run" && c.name === "deploy" && c.run_status === "queued"));
});

test("G19: ignore / names filters apply to workflow runs; newest run per workflow counts; no Actions access = unchanged", async () => {
  const green = [cr("test", "completed", "success")];
  const q = [{ id: 2, workflow_id: 20, name: "deploy", status: "queued" }];
  assert.equal((await ciRig([green], [q]).wait_for_checks({ owner: "me", repo: "r", ref: SHA, timeout_s: 0, ignore: ["deploy"] })).state, "success");
  assert.equal((await ciRig([green], [q]).wait_for_checks({ owner: "me", repo: "r", ref: SHA, timeout_s: 0, names: ["test"] })).state, "success");
  const rerun = [{ id: 2, workflow_id: 20, name: "deploy", status: "in_progress", run_attempt: 1 }, { id: 3, workflow_id: 20, name: "deploy", status: "completed", run_attempt: 2 }];
  assert.equal((await ciRig([green], [rerun]).wait_for_checks({ owner: "me", repo: "r", ref: SHA, timeout_s: 0 })).state, "success", "old attempt ignored");
  assert.equal((await ciRig([green], null).wait_for_checks({ owner: "me", repo: "r", ref: SHA, timeout_s: 0 })).state, "success", "403 on runs");
});

// ---- minimal tarball like GitHub's (top folder me-r-<sha>/) ----
function header(name, size, type) {
  const h = Buffer.alloc(512);
  h.write(name, 0, "utf8");
  h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136); h.write("        ", 148); h.write(type, 156); h.write("ustar\0" + "00", 257);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}
function tarball(files) {
  const parts = [];
  for (const [p, c] of Object.entries(files)) {
    const d = Buffer.from(c);
    parts.push(header(`me-r-aaaaaaa/${p}`, d.length, "0"), Buffer.concat([d, Buffer.alloc((512 - (d.length % 512)) % 512)]));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

test("G20: expired cache entries are dropped on the next call; files are copies, not views into the archive", async () => {
  let t = 0, archives = 0;
  const tgz = tarball({ "a/x.txt": "hello", "b/y.txt": "world" });
  const gh = async (m, url) => {
    if (url === "/repos/me/r") return ok({ size: 1, default_branch: "main" });
    if (/\/tarball\//.test(url)) { archives++; return tgz; }
    throw new Error("unexpected " + url);
  };
  const ft = makeFolderTools({ gh, now: () => t });
  const C = "c".repeat(40);
  await ft.tools.download_folder({ owner: "me", repo: "r", path: "a", ref: C, format: "files" });
  await ft.tools.download_folder({ owner: "me", repo: "r", path: "a", ref: C, format: "files" });
  assert.equal(archives, 1, "second call served from the cache");
  assert.equal(ft.stats().cached, 1);
  t += 16 * 60 * 1000; // past the 15-minute expiry
  await ft.tools.download_folder({ owner: "me", repo: "r", path: "b", ref: C, format: "files" });
  assert.equal(ft.stats().cached, 1, "the expired 'a' entry was dropped when 'b' was read (old code: 2 kept)");
  const src = fs.readFileSync(new URL("../folder-tools.mjs", import.meta.url), "utf8");
  assert.match(src, /data: Buffer\.from\(e\.data\)/, "each file is copied out of the unpacked archive");
  assert.match(src, /bytes\(\) > CACHE_MAX_BYTES/);
});
