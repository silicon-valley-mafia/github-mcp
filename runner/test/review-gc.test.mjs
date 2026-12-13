// Agent review 2026-12-13 (TODO 376), batch G-C: G26 - copy_path across repositories sends big files with git (like
// every other writer) instead of the REST blob API only, and never leaves a throwaway carrier ref behind.
import test from "node:test";
import assert from "node:assert/strict";
import { gitBlobSha } from "../aggregator.mjs";
import { makeFileTools } from "../file-tools.mjs";
import { setBigBlobPusher, GIT_BLOB_MIN_BYTES } from "../big-blobs.mjs";

process.env.ALLOWED_OWNERS = "me";
const ok = (data, status = 200) => ({ status, data });

/** Two flat repos: me/r (destination, empty but a.txt) and me/s (source with the given files). */
function world(srcFiles, { restTooLarge = false } = {}) {
  const blobs = new Map(), trees = new Map();
  const tree = (files) => {
    const id = `t${trees.size + 1}`.padEnd(40, "0");
    trees.set(id, Object.entries(files).map(([path, buf]) => { const sha = gitBlobSha(buf); blobs.set(sha, buf); return { path, type: "blob", mode: "100644", sha, size: buf.length }; }));
    return id;
  };
  const roots = { "me/r": tree({ "a.txt": Buffer.from("1") }), "me/s": tree(srcFiles) };
  const restPosts = [];
  let patches = 0;
  const gh = async (method, url, body) => {
    const m = /^\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(url);
    const root = roots[`${m[1]}/${m[2]}`], rest = m[3];
    if (method === "GET" && rest === "") return ok({ default_branch: "main" });
    if (method === "GET" && rest.startsWith("/git/ref/heads/")) return ok({ object: { sha: "h".repeat(40) } });
    if (method === "GET" && rest.startsWith("/git/commits/")) return ok({ tree: { sha: root } });
    if (method === "GET" && rest.startsWith("/git/trees/")) return ok({ tree: trees.get(rest.split("/").pop()) || [] });
    if (method === "GET" && rest.startsWith("/git/blobs/")) return blobs.get(rest.split("/").pop());
    if (method === "POST" && rest === "/git/blobs") {
      const buf = Buffer.from(body.content, "base64");
      restPosts.push(buf.length);
      if (restTooLarge) { const e = new Error("GitHub API 422: Sorry, your input was too large to process"); e.status = 422; throw e; }
      return ok({ sha: gitBlobSha(buf) });
    }
    if (method === "POST" && rest === "/git/trees") return ok({ sha: "n".repeat(40) });
    if (method === "POST" && rest === "/git/commits") return ok({ sha: "c".repeat(40) });
    if (method === "PATCH") { patches++; return patches === 1 && world.failFirst ? { status: 422, data: {} } : ok({}); }
    throw new Error(`no route ${method} ${url}`);
  };
  return { gh, restPosts };
}
function pusher() {
  const p = { pushed: [], cleaned: 0 };
  p.fn = async ({ owner, repo, blobs }) => { p.pushed.push({ owner, repo, sizes: blobs.map((b) => b.length) }); return { ref: "refs/mcp-tmp/x", cleanup: async () => { p.cleaned++; return true; } }; };
  return p;
}
const call = (gh, extra = {}) => makeFileTools({ gh }).copy_path({ owner: "me", repo: "r", branch: "main", message: "m", source_repo: "s", items: [{ from: "big.bin", to: "big.bin" }], ...extra });

test("G26: a big file (>= GIT_BLOB_MIN_BYTES) goes through git, not REST; the carrier ref is deleted", async () => {
  const big = Buffer.alloc(GIT_BLOB_MIN_BYTES, 7);
  const w = world({ "big.bin": big });
  const p = pusher(); setBigBlobPusher(p.fn);
  try {
    const r = await call(w.gh);
    assert.equal(r.written, true);
    assert.equal(r.files[0].blob_sha, gitBlobSha(big));
    assert.deepEqual(w.restPosts, [], "REST blob API not used for the big file");
    assert.deepEqual(p.pushed, [{ owner: "me", repo: "r", sizes: [big.length] }], "pushed to the DESTINATION repo");
    assert.equal(p.cleaned, 1);
  } finally { setBigBlobPusher(null); }
});

test("G26: REST 'too large' on a smaller file falls back to git; without a pusher the error says so", async () => {
  const mid = Buffer.alloc(1024, 3);
  const w = world({ "big.bin": mid }, { restTooLarge: true });
  const p = pusher(); setBigBlobPusher(p.fn);
  try {
    const r = await call(w.gh);
    assert.equal(r.written, true);
    assert.deepEqual(w.restPosts, [1024], "REST tried first");
    assert.equal(p.pushed.length, 1);
    assert.equal(p.cleaned, 1);
  } finally { setBigBlobPusher(null); }
  const w2 = world({ "big.bin": mid }, { restTooLarge: true });
  await assert.rejects(call(w2.gh), /too large/);
});

test("G26: the carrier is cleaned up when the copy fails later, and a blob is uploaded once across retries", async () => {
  const big = Buffer.alloc(GIT_BLOB_MIN_BYTES, 9);
  const w = world({ "big.bin": big });
  const p = pusher(); setBigBlobPusher(p.fn);
  try {
    await assert.rejects(call(w.gh, { items: [{ from: "big.bin", to: "big.bin" }, { from: "nope.bin", to: "nope.bin" }] }), /not a file/);
    assert.equal(p.cleaned, p.pushed.length, "every carrier ref deleted even on failure");
    world.failFirst = true;
    const p2 = pusher(); setBigBlobPusher(p2.fn);
    const w2 = world({ "big.bin": big });
    const r = await call(w2.gh);
    assert.equal(r.attempts, 2, "branch moved once -> retried");
    assert.equal(p2.pushed.length, 1, "the big blob is pushed once, not per attempt");
    assert.equal(p2.cleaned, 1);
  } finally { world.failFirst = false; setBigBlobPusher(null); }
});
