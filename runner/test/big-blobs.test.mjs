// Big files through git (#79 part 7 finding: GitHub's REST blob API refused 48 MB live, 24 MB worked).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { commitChanges } from "../aggregator.mjs";
import { setBigBlobPusher, makeGitBlobPusher, GIT_BLOB_MIN_BYTES, isTooLarge } from "../big-blobs.mjs";

const gitSha = (b) => crypto.createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest("hex");
const tooLarge = () => { const e = new Error("GitHub API 422: Sorry, your input was too large to process."); e.status = 422; return e; };

function fakeGh({ restMax = Infinity, moveOnce = false, otherError = null } = {}) {
  const calls = [];
  let moved = !moveOnce;
  const gh = async (method, url, body, opts = {}) => {
    calls.push({ method, url, size: body && body.content ? body.content.length : 0, tree: body && body.tree });
    if (url.includes("/git/ref/heads/")) return { status: 200, data: { object: { sha: "h1" } } };
    if (url.includes("/git/commits/") && method === "GET") return { status: 200, data: { tree: { sha: "t0" } } };
    if (url.endsWith("/git/blobs")) {
      if (otherError) throw otherError;
      const b = Buffer.from(body.content, "base64");
      if (b.length > restMax) throw tooLarge();
      return { status: 201, data: { sha: gitSha(b) } };
    }
    if (url.endsWith("/git/trees")) return { status: 201, data: { sha: "t1" } };
    if (method === "GET" && url.includes("/contents")) return { status: 404, data: { message: "Not Found" } }; // folder check: new path
    if (url.endsWith("/git/commits")) return { status: 201, data: { sha: "c1" } };
    if (method === "PATCH") { if (!moved) { moved = true; return { status: 422, data: {} }; } return { status: 200, data: {} }; }
    throw new Error(`unexpected ${method} ${url}`);
  };
  return { gh, calls };
}
function fakePusher({ fail = null } = {}) {
  const st = { pushes: [], cleanups: 0 };
  const fn = async ({ blobs }) => { if (fail) throw fail; st.pushes.push(blobs.map((b) => b.length)); return { ref: "refs/mcp-tmp/blobs-x", cleanup: async () => { st.cleanups++; return true; } }; };
  return { fn, st };
}
const commit = (gh, files) => commitChanges(gh, { owner: "o", repo: "r", branch: "main", message: "m", build: async () => files });

test("a file >= GIT_BLOB_MIN_BYTES goes through git, small ones through REST, one commit, carrier deleted", async () => {
  const p = fakePusher(); setBigBlobPusher(p.fn);
  const big = Buffer.alloc(GIT_BLOB_MIN_BYTES, 7), small = Buffer.from("hi");
  const { gh, calls } = fakeGh();
  const r = await commit(gh, [{ path: "big.bin", bytes: big }, { path: "a.txt", bytes: small }]);
  assert.deepEqual(p.st.pushes, [[big.length]]);
  assert.equal(calls.filter((c) => c.url.endsWith("/git/blobs")).length, 1, "only the small file via REST");
  const tree = calls.find((c) => c.url.endsWith("/git/trees")).tree;
  assert.equal(tree.find((t) => t.path === "big.bin").sha, gitSha(big));
  assert.equal(r.files["big.bin"].via, "git");
  assert.equal(r.files["a.txt"].via, undefined);
  assert.equal(p.st.cleanups, 1);
  setBigBlobPusher(null);
});

test("a smaller file GitHub calls too large falls back to git", async () => {
  const p = fakePusher(); setBigBlobPusher(p.fn);
  const f = Buffer.alloc(1000, 1);
  const { gh } = fakeGh({ restMax: 500 });
  const r = await commit(gh, [{ path: "f.bin", bytes: f }]);
  assert.deepEqual(p.st.pushes, [[1000]]);
  assert.equal(r.files["f.bin"].blob_sha, gitSha(f));
  assert.equal(p.st.cleanups, 1);
  setBigBlobPusher(null);
});

test("no pusher: the original 422 comes back; other errors never trigger git", async () => {
  setBigBlobPusher(null);
  await assert.rejects(commit(fakeGh({ restMax: 10 }).gh, [{ path: "f", bytes: Buffer.alloc(20) }]), /too large/);
  const p = fakePusher(); setBigBlobPusher(p.fn);
  const other = new Error("GitHub API 422: Invalid request"); other.status = 422;
  await assert.rejects(commit(fakeGh({ otherError: other }).gh, [{ path: "f", bytes: Buffer.alloc(20) }]), /Invalid request/);
  assert.equal(p.st.pushes.length, 0);
  setBigBlobPusher(null);
});

test("branch moved -> retry reuses the pushed blob (pushed once), carrier deleted once", async () => {
  const p = fakePusher(); setBigBlobPusher(p.fn);
  const big = Buffer.alloc(GIT_BLOB_MIN_BYTES + 5, 3);
  const r = await commit(fakeGh({ moveOnce: true }).gh, [{ path: "b", bytes: big }]);
  assert.equal(r.attempts, 2);
  assert.equal(p.st.pushes.length, 1);
  assert.equal(p.st.cleanups, 1);
  setBigBlobPusher(null);
});

test("git push failure: error comes back, nothing committed", async () => {
  const p = fakePusher({ fail: new Error("git push: remote rejected") }); setBigBlobPusher(p.fn);
  const { gh, calls } = fakeGh();
  await assert.rejects(commit(gh, [{ path: "b", bytes: Buffer.alloc(GIT_BLOB_MIN_BYTES) }]), /remote rejected/);
  assert.equal(calls.filter((c) => c.method === "PATCH").length, 0);
  setBigBlobPusher(null);
});

test("isTooLarge only matches GitHub's 422 too-large answer", () => {
  assert.equal(isTooLarge(tooLarge()), true);
  const e = new Error("GitHub API 422: too large"); e.status = 500;
  assert.equal(isTooLarge(e), false);
  assert.equal(isTooLarge(null), false);
});

test("pusher: git commands, token absent from env and args, throwaway ref, tag fallback when the namespace is refused, token scrubbed", async () => {
  const TOKEN = "ghp_secret_token_value_123";
  const runs = [];
  let denyCustom = true;
  const exec = async (args, { env }) => {
    runs.push({ args, env });
    const snapshot=JSON.stringify([args,env]);
    assert.doesNotMatch(snapshot,/extraheader|authorization:/i);
    assert.ok(!snapshot.includes(TOKEN) && !snapshot.includes(Buffer.from(`x-access-token:${TOKEN}`).toString('base64')));
    if(args.includes('push')) {
      assert.ok(fs.existsSync(env.MCP_GIT_STORE));
      assert.notEqual(path.dirname(path.resolve(env.MCP_GIT_STORE)),path.resolve(env.HOME));
    } else assert.equal(env.MCP_GIT_STORE,undefined);
    assert.ok(!args.join(" ").includes(TOKEN), "token in args");
    if (args.includes("push") && args.some((a) => a.startsWith("HEAD:refs/mcp-tmp/")) && denyCustom) return { code: 1, stdout: "", stderr: "! [remote rejected] HEAD -> refs/mcp-tmp/x (deny updating a hidden ref)" };
    if (args.includes("push") && args.some((a) => a.startsWith("HEAD:refs/tags/")) && process.env.__FAIL_TAG) return { code: 1, stdout: "", stderr: `fatal: ${TOKEN}` };
    return { code: 0, stdout: "", stderr: "" };
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbt-"));
  const push = makeGitBlobPusher({ token: () => TOKEN, exec, root });
  const c = await push({ owner: "o", repo: "r", blobs: [Buffer.from("x")] });
  assert.match(c.ref, /^refs\/tags\/mcp-tmp-blobs-[0-9a-f]{16}$/, "fell back to a tag");
  const pushes = runs.filter((r) => r.args.includes("push")).map((r) => r.args[r.args.length - 1]);
  assert.match(pushes[0], /^HEAD:refs\/mcp-tmp\/blobs-/);
  for(const {env} of runs) if(env.MCP_GIT_STORE)assert.equal(fs.existsSync(env.MCP_GIT_STORE),false);
  assert.equal(await c.cleanup(), true);
  assert.equal(runs[runs.length - 1].args[runs[runs.length - 1].args.length - 1], `:${c.ref}`);
  assert.equal(fs.readdirSync(root).length, 0, "work folder removed");
  // custom namespace accepted -> used; a failure message never shows the token
  denyCustom = false;
  const c2 = await push({ owner: "o", repo: "r", blobs: [Buffer.from("y")] });
  assert.match(c2.ref, /^refs\/mcp-tmp\/blobs-/);
  await c2.cleanup();
  denyCustom = true; process.env.__FAIL_TAG = "1";
  await assert.rejects(push({ owner: "o", repo: "r", blobs: [Buffer.from("z")] }), (e) => !e.message.includes(TOKEN) && /\*\*\*/.test(e.message));
  delete process.env.__FAIL_TAG;
  assert.equal(fs.readdirSync(root).length, 0);
});

const hasGit = spawnSync("git", ["--version"]).status === 0;
test("pusher with real git into a local bare repository: blob present, carrier ref gone after cleanup", { skip: !hasGit && "git not installed" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbr-"));
  const bare = path.join(root, "remote.git");
  spawnSync("git", ["init", "-q", "--bare", bare]);
  const push = makeGitBlobPusher({ token: "t", root: path.join(root, "w"), remoteUrl: () => `file://${bare}`, env: { ...process.env, GIT_ALLOW_PROTOCOL_TEST: "file" } });
  const data = crypto.randomBytes(4096);
  const c = await push({ owner: "o", repo: "r", blobs: [data] });
  const has = spawnSync("git", ["-C", bare, "cat-file", "-t", gitSha(data)], { encoding: "utf8" });
  assert.equal(has.stdout.trim(), "blob");
  assert.match(spawnSync("git", ["-C", bare, "for-each-ref"], { encoding: "utf8" }).stdout, /mcp-tmp/);
  assert.equal(await c.cleanup(), true);
  assert.doesNotMatch(spawnSync("git", ["-C", bare, "for-each-ref"], { encoding: "utf8" }).stdout, /mcp-tmp/);
});

test("many medium files totalling >= GIT_BATCH_MIN_BYTES go through ONE git push, no REST blob calls", async () => {
  const { GIT_BATCH_MIN_BYTES } = await import("../big-blobs.mjs");
  const p = fakePusher(); setBigBlobPusher(p.fn);
  const each = Math.ceil(GIT_BATCH_MIN_BYTES / 5) + 1; // 5 files, each under GIT_BLOB_MIN_BYTES
  assert.ok(each < GIT_BLOB_MIN_BYTES);
  const files = Array.from({ length: 5 }, (_, i) => ({ path: `m${i}.bin`, bytes: Buffer.alloc(each, i + 1) }));
  const { gh, calls } = fakeGh();
  const r = await commit(gh, files);
  assert.equal(p.st.pushes.length, 1);
  assert.equal(p.st.pushes[0].length, 5);
  assert.equal(calls.filter((c) => c.url.endsWith("/git/blobs")).length, 0);
  assert.ok(Object.values(r.files).every((f) => f.via === "git"));
  setBigBlobPusher(null);
});

test("small files below the batch threshold use REST, up to 4 at a time, tree keeps the given order", async () => {
  setBigBlobPusher(null);
  let inflight = 0, peak = 0;
  const base = fakeGh();
  const gh = async (method, url, body) => {
    if (url.endsWith("/git/blobs")) { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 15)); try { return await base.gh(method, url, body); } finally { inflight--; } }
    return base.gh(method, url, body);
  };
  const files = Array.from({ length: 10 }, (_, i) => ({ path: `s${i}.txt`, bytes: Buffer.from(`file ${i}`) }));
  await commit(gh, files);
  assert.equal(peak, 4, "4 blob uploads in flight at most, and actually in parallel");
  assert.deepEqual(base.calls.find((c) => c.url.endsWith("/git/trees")).tree.map((t) => t.path), files.map((f) => f.path));
});
