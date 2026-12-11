// fetch_url (runner/url-tools.mjs): download -> save (split) / send (slices) / both, as a job.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeUrlTools, URL_TOOLS, fileNameOf, splitPlan, PRIVATE_HOST_RE } from "../url-tools.mjs";

process.env.ALLOWED_OWNERS = process.env.ALLOWED_OWNERS || "me";
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

function setup({ body = Buffer.from("hello world"), headers = {}, redirects = [], status = 200, existing = new Set() } = {}) {
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (redirects.length) return new Response(null, { status: 302, headers: { location: redirects.shift() } });
    return new Response(status === 200 ? body : null, { status, headers: { "content-length": String(body.length), ...headers } });
  };
  const commits = [];
  const commit = async (gh, o) => { const files = await o.build("head0"); commits.push({ ...o, files }); return { commit: `c${commits.length}`, files: Object.fromEntries(files.map((f) => [f.path, { blob_sha: "b" + f.path.length }])) }; };
  const kindOf = async (gh, owner, repo, p) => (existing.has(p) ? "file" : "none");
  const gh = async () => ({ data: { default_branch: "main" } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fu-"));
  const t = makeUrlTools({ gh, fetchImpl, commit, kindOf, dir, env: { ALLOWED_OWNERS: "me", FETCH_URL_REPO: "arts" } });
  return { t, fetched, commits };
}

test("tool definition", () => {
  assert.equal(URL_TOOLS[0].name, "fetch_url");
  assert.deepEqual(URL_TOOLS[0].inputSchema.properties.mode.enum, ["save", "send", "save_and_send"]);
});

test("file names", () => {
  assert.equal(fileNameOf("https://x.org/a/Some%20File.tar.gz?x=1"), "Some_File.tar.gz");
  assert.equal(fileNameOf("https://x.org/", 'attachment; filename="r.pdf"'), "r.pdf");
  assert.equal(fileNameOf("https://x.org/"), "download.bin");
  assert.equal(fileNameOf("https://x.org/..%2F..%2Fetc"), "etc");
});

test("split plan follows size_guard layout", () => {
  assert.equal(splitPlan("d/a.bin", 99, 100, 40).split, false);
  const p = splitPlan("d/a.bin", 100, 100, 40);
  assert.deepEqual(p.files.map((f) => [f.path, f.offset, f.length]), [["d/a.bin.part01", 0, 40], ["d/a.bin.part02", 40, 40], ["d/a.bin.part03", 80, 20]]);
  assert.equal(p.sha_file, "d/a.bin.parts.sha256");
  assert.throws(() => splitPlan("a", 1000, 1, 1), /max 99/);
});

test("private hosts refused", () => {
  for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "192.168.0.1", "172.20.0.1", "[::1]", "x.internal"]) assert.ok(PRIVATE_HOST_RE.test(h), h);
  assert.ok(!PRIVATE_HOST_RE.test("github.com"));
});

test("save (default): default repo + path, one commit", async () => {
  const { t, commits } = setup();
  const r = await t.tools.fetch_url({ url: "https://ex.com/f/hello.txt" });
  assert.equal(r.status, "done", r.error);
  assert.equal(r.sha256, sha(Buffer.from("hello world")));
  assert.equal(commits.length, 1);
  assert.equal(commits[0].owner, "me"); assert.equal(commits[0].repo, "arts"); assert.equal(commits[0].branch, "main");
  assert.match(commits[0].files[0].path, /^downloads\/\d{4}-\d\d-\d\d\/hello\.txt$/);
  assert.equal(r.saved.split, false);
  assert.equal(r.content_base64, undefined);
});

test("save split: parts + .parts.sha256, joined bytes match", async () => {
  const body = crypto.randomBytes(2500000);
  const { t, commits } = setup({ body });
  const r = await t.tools.fetch_url({ url: "https://ex.com/big.bin", owner: "me", repo: "r", branch: "b", path: "x/big.bin", split_over: 2000000, part_bytes: 1000000 });
  assert.equal(r.status, "done", r.error);
  assert.equal(commits.length, 3);
  const files = commits.flatMap((c) => c.files);
  assert.deepEqual(files.map((f) => f.path), ["x/big.bin.part01", "x/big.bin.part02", "x/big.bin.part03", "x/big.bin.parts.sha256"]);
  assert.ok(Buffer.concat(files.slice(0, 3).map((f) => f.bytes)).equals(body));
  assert.equal(files[3].bytes.toString(), `${sha(body)}  big.bin\n`);
  assert.match(r.saved.rebuild, /cat big\.bin\.part\?\? > big\.bin/);
});

test("send: slices join to the file; follow-ups by download_id", async () => {
  const body = crypto.randomBytes(60001);
  const { t, commits } = setup({ body });
  let r = await t.tools.fetch_url({ url: "https://ex.com/a.bin", mode: "send" });
  const parts = [Buffer.from(r.content_base64, "base64")];
  while (r.next_offset !== null) {
    r = await t.tools.fetch_url({ download_id: r.download_id, offset: r.next_offset });
    parts.push(Buffer.from(r.content_base64, "base64"));
  }
  assert.ok(Buffer.concat(parts).equals(body));
  assert.equal(parts.length, 3);
  assert.equal(commits.length, 0);
});

test("save_and_send does both", async () => {
  const { t, commits } = setup();
  const r = await t.tools.fetch_url({ url: "https://ex.com/h.txt", mode: "save_and_send", max_inline_bytes: 100 });
  assert.equal(commits.length, 1);
  assert.equal(Buffer.from(r.content_base64, "base64").toString(), "hello world");
  assert.equal(r.next_offset, null);
});

test("refusals: http, private redirect, too big, sha mismatch, existing file, send with target", async () => {
  let { t } = setup();
  await assert.rejects(t.tools.fetch_url({ url: "http://ex.com/a" }), /https/);
  await assert.rejects(t.tools.fetch_url({ url: "https://ex.com/a", mode: "send", repo: "x" }), /writes nothing/);
  ({ t } = setup({ redirects: ["https://127.0.0.1/x"] }));
  assert.match((await t.tools.fetch_url({ url: "https://ex.com/a" })).error, /private/);
  ({ t } = setup({ body: Buffer.alloc(50) }));
  assert.match((await t.tools.fetch_url({ url: "https://ex.com/a", max_bytes: 10 })).error, /max_bytes/);
  ({ t } = setup());
  const r = await t.tools.fetch_url({ url: "https://ex.com/a", expected_sha256: "0".repeat(64) });
  assert.match(r.error, /nothing saved/);
  ({ t } = setup({ existing: new Set(["p/a"]) }));
  assert.match((await t.tools.fetch_url({ url: "https://ex.com/a", path: "p/a" })).error, /already exists/);
  ({ t } = setup({ existing: new Set(["p/a"]) }));
  assert.equal((await t.tools.fetch_url({ url: "https://ex.com/a", path: "p/a", overwrite: true })).status, "done");
  await assert.rejects(t.tools.fetch_url({ download_id: "f".repeat(24) }), /unknown/);
});

test("slow download answers running, follow-up finishes", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fu-"));
  const fetchImpl = async () => { await gate; return new Response(Buffer.from("late"), { status: 200 }); };
  const t = makeUrlTools({ gh: async () => ({ data: {} }), fetchImpl, dir, env: {} });
  const r1 = await t.tools.fetch_url({ url: "https://ex.com/s", mode: "send", wait_s: 0 });
  assert.equal(r1.status, "running");
  release();
  const r2 = await t.tools.fetch_url({ download_id: r1.download_id, wait_s: 5 });
  assert.equal(r2.status, "done");
  assert.equal(Buffer.from(r2.content_base64, "base64").toString(), "late");
});
