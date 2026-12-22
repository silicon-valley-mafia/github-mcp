// fetch_url (runner/url-tools.mjs): download -> save (split) / send (slices) / both, as a job.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeUrlTools, URL_TOOLS, fileNameOf, splitPlan, PRIVATE_HOST_RE, isPrivateIp, isPrivateHost } from "../url-tools.mjs";

process.env.ALLOWED_OWNERS = process.env.ALLOWED_OWNERS || "me";
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

function setup({ body = Buffer.from("hello world"), headers = {}, redirects = [], status = 200, existing = new Set(), dnsMap = {} } = {}) {
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (redirects.length) return new Response(null, { status: 302, headers: { location: redirects.shift() } });
    return new Response(status === 200 ? body : null, { status, headers: { "content-length": String(body.length), ...headers } });
  };
  const commits = [];
  const commit = async (gh, o) => { const files = (await o.build('head0')).map(f=>f.loadBytes?{path:f.path,bytes:f.loadBytes()}:f); commits.push({ ...o, files }); return { commit: `c${commits.length}`, files: Object.fromEntries(files.map((f) => [f.path, { blob_sha: "b" + f.path.length }])) }; };
  const kindOf = async (gh, owner, repo, p) => (existing.has(p) ? "file" : "none");
  const gh = async () => ({ data: { default_branch: "main" } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fu-"));
  const lookup = async (h) => [{ address: dnsMap[h] || "93.184.216.34", family: 4 }];
  const inventory=async()=>({entries:[...existing].filter(p=>/\.part\d\d$/.test(p)).map(p=>({name:p.split('/').pop(),type:'file',sha:'a'.repeat(40)})),manifest:existing.has('x/big.bin.parts.sha256')?'b'.repeat(64)+'  big.bin\n'+[1,2,3,4,5].map(i=>'# part0'+i+' '+'a'.repeat(40)).join('\n'):undefined});
  const t = makeUrlTools({ gh, fetchImpl, commit, kindOf, inventory, dir, lookup, env: { ALLOWED_OWNERS: "me", FETCH_URL_REPO: "arts" } });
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
  assert.equal(commits.length, 1, 'T-01: every part and checksum publish together');
  assert.deepEqual(r.saved.commits,['c1']);
  const files = commits.flatMap((c) => c.files);
  assert.deepEqual(files.map((f) => f.path), ["x/big.bin.part01", "x/big.bin.part02", "x/big.bin.part03", "x/big.bin.parts.sha256"]);
  assert.ok(Buffer.concat(files.slice(0, 3).map((f) => f.bytes)).equals(body));
  assert.equal(files[3].bytes.toString().split('\n')[0], `${sha(body)}  big.bin`);
  assert.equal(files[3].bytes.toString().match(/^# part/gm).length,3);
  assert.ok(r.saved.rebuild.startsWith("cat './big.bin.part01' './big.bin.part02' './big.bin.part03' > './big.bin'"));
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
  // no real DNS: a slow resolver on the CI machine made this test flaky (still "running" after 5 s, 2026-12-13)
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const t = makeUrlTools({ gh: async () => ({ data: {} }), fetchImpl, dir, lookup, env: {} });
  const r1 = await t.tools.fetch_url({ url: "https://ex.com/s", mode: "send", wait_s: 0 });
  assert.equal(r1.status, "running");
  release();
  const r2 = await t.tools.fetch_url({ download_id: r1.download_id, wait_s: 5 });
  assert.equal(r2.status, "done");
  assert.equal(Buffer.from(r2.content_base64, "base64").toString(), "late");
});

test("S6a: accept only global IPv6 unicast minus special ranges; exclude the Azure platform address", () => {
  for(const ip of ["::","::7f00:1","::127.0.0.1","::8.8.8.8","::ffff:127.0.0.1",
    "::ffff:a83f:8110","64:ff9b::a00:1","64:ff9b::c000:201","64:ff9b:1::a00:1",
    "64:ff9b:1:a00:0:100::","64:ff9b:2::808:808","64:ff9b:0:1::808:808",
    "fec0::1","feff::1","1fff:ffff::1","4000::1","2001::1","2001:0000:abcd::1",
    "2001:1::1","2001:01ff:ffff::1","2001:db8::1","2002:a83f:8110::1","168.63.129.16"]){
    assert.equal(isPrivateIp(ip),true,ip);
    assert.equal(isPrivateHost(ip.includes(":")?`[${ip}]`:ip),true,ip);
  }
  for(const ip of ["2000::1","2001:200::1","3fff:ffff::1","2606:4700::1111","168.63.129.15","168.63.129.17",
    "2606:50c0::1","2a0a:a440::1","::ffff:808:808","::ffff:8.8.8.8","64:ff9b::808:808",
    "64:ff9b:1::808:808","64:ff9b:1:808:8:800::"]){
    assert.equal(isPrivateIp(ip),false,ip);
    if(ip.includes(":"))assert.equal(isPrivateHost(new URL(`https://[${ip}]/`).hostname),false,ip);
  }
});

test("bug hunt 2026-12-13: private addresses by trailing dot, CGNAT, mapped IPv6 and DNS are refused", async () => {
  for (const h of ["localhost.", "127.0.0.1.", "0.1.2.3", "100.64.0.1", "[::ffff:127.0.0.1]", "[fd00::1]", "[fe80::1]", "224.0.0.1"]) assert.ok(isPrivateHost(h), h);
  for (const h of ["github.com", "8.8.8.8", "100.128.0.1"]) assert.ok(!isPrivateHost(h), h);
  assert.ok(isPrivateIp("::ffff:10.0.0.1"));
  assert.ok(!isPrivateIp("::ffff:8.8.8.8"), "mapped public address is fine");
  const { t, fetched } = setup({ dnsMap: { "evil.example": "127.0.0.1" } });
  const r = await t.tools.fetch_url({ url: "https://evil.example/x", mode: "send" });
  assert.equal(r.status, "failed");
  assert.match(r.error, /local or private/);
  assert.equal(fetched.length, 0, "never contacted");
  const r2 = await setup({ redirects: ["https://localhost./x"] }).t.tools.fetch_url({ url: "https://ex.com/a", mode: "send" });
  assert.match(r2.error, /local or private/, "redirect to localhost. refused");
});

test("bug hunt 2026-12-13: overwrite of a split download removes stale higher parts", async () => {
  const body = crypto.randomBytes(2500000);
  const existing = new Set(["x/big.bin.part01", "x/big.bin.part02", "x/big.bin.part03", "x/big.bin.part04", "x/big.bin.part05", "x/big.bin.parts.sha256"]);
  const { t, commits } = setup({ body, existing });
  const r = await t.tools.fetch_url({ url: "https://ex.com/big.bin", owner: "me", repo: "r", branch: "b", path: "x/big.bin", split_over: 2000000, part_bytes: 1000000, overwrite: true });
  assert.equal(r.status, "done", r.error);
  assert.equal(commits.length,1,'obsolete parts removed with all replacements');
  const last = commits[commits.length - 1].files;
  assert.deepEqual(last.filter((f) => f.delete).map((f) => f.path), ["x/big.bin.part04", "x/big.bin.part05"]);
  assert.deepEqual(r.saved.removed_stale_parts, ["x/big.bin.part04", "x/big.bin.part05"]);
  assert.equal(commits.slice(0, -1).flatMap((c) => c.files).filter((f) => f.delete).length, 0, "only the last commit deletes");
  const { t: t2, commits: c2 } = setup({ body, existing: new Set(["x/big.bin.part04"]) });
  await t2.tools.fetch_url({ url: "https://ex.com/big.bin", owner: "me", repo: "r", branch: "b", path: "x/big.bin", split_over: 2000000, part_bytes: 1000000 });
  assert.equal(c2.flatMap((c) => c.files).filter((f) => f.delete).length, 0, "without overwrite nothing is deleted");
});

test("bug hunt 2026-12-13: saved / failed downloads leave nothing on disk; send keeps its copy", async () => {
  const { t } = setup();
  const r = await t.tools.fetch_url({ url: "https://ex.com/a.txt" });
  assert.equal(r.status, "done", r.error);
  assert.equal(fs.existsSync(t._jobs.get(r.download_id).dir), false);
  const f = await t.tools.fetch_url({ url: "https://ex.com/b.txt", expected_sha256: "0".repeat(64) });
  assert.equal(f.status, "failed");
  assert.equal(fs.existsSync(t._jobs.get(f.download_id).dir), false);
  const s = await t.tools.fetch_url({ url: "https://ex.com/c.txt", mode: "send" });
  assert.equal(Buffer.from(s.content_base64, "base64").toString(), "hello world");
  const again = await t.tools.fetch_url({ download_id: s.download_id, offset: 6 });
  assert.equal(Buffer.from(again.content_base64, "base64").toString(), "world");
});

test("bug hunt 2026-12-13: max_inline_bytes / length 0 refused (empty slices never advanced)", async () => {
  const { t } = setup();
  const s = await t.tools.fetch_url({ url: "https://ex.com/c.txt", mode: "send" });
  await assert.rejects(t.tools.fetch_url({ download_id: s.download_id, max_inline_bytes: 0 }), /max_inline_bytes/);
  await assert.rejects(t.tools.fetch_url({ download_id: s.download_id, length: 0 }), /length/);
  const one = await t.tools.fetch_url({ download_id: s.download_id, length: 1 });
  assert.equal(one.next_offset, 1);
});

test("bug hunt 2026-12-13: path ending in / = that folder + the file name", async () => {
  const { t, commits } = setup();
  const r = await t.tools.fetch_url({ url: "https://ex.com/f/hello.txt", path: "keep/here/" });
  assert.equal(r.status, "done", r.error);
  assert.equal(commits[0].files[0].path, "keep/here/hello.txt");
  assert.equal(r.file_name, "hello.txt");
  await assert.rejects(t.tools.fetch_url({ url: "https://ex.com/f/hello.txt", path: "a//" }), /refused path/);
});
