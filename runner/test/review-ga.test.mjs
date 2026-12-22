// Agent review 2026-12-13 (TODO 376), medium batch G-A: G16, G18, G21, G22, G23, G24, G28, G29.
import { test } from "node:test";
process.env.ALLOWED_OWNERS = process.env.ALLOWED_OWNERS || "silicon-valley-mafia";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignoreMatch, globMatch } from "../ci-tools.mjs";
import { makeUrlTools, isPrivateIp, safeUrl } from "../url-tools.mjs";
import { searchScopes } from "../../worker/src/research-ids.js";
import { extraAdmin, newExtraNameOk, validExtraName } from "../../worker/src/extra-tokens.js";
import * as folder from "../folder-tools.mjs";

test("G18: wildcard ignore is linear - many stars on a long name return at once", () => {
  // measured on the old regex: 8 stars x 35 chars = 1 s, 6 stars x 100 chars = 118 s
  const p = "*a*a*a*a*a*a*a*a*b";
  const name = "a".repeat(45);
  const t = Date.now();
  assert.equal(ignoreMatch([p], name), false);
  assert.ok(Date.now() - t < 100, "took " + (Date.now() - t) + " ms (old regex: seconds)");
  assert.equal(ignoreMatch(["*a*b"], "a".repeat(200000)), false, "long names too");
  for (const [g, s, want] of [["*macos*", "local (macos-latest, 22)", true], ["a*c", "abc", true], ["a*c", "abd", false], ["*", "", true],
    ["a**b", "ab", true], ["*x", "yyx", true], ["x*", "yx", false], ["a*b*c", "aXbYc", true], ["a*b*c", "aXcYb", false], ["", "", true], ["", "a", false]])
    assert.equal(globMatch(g, s), want, g + " vs " + s);
});

function tarWithPax(pathValue) {
  const rec = (k, v) => { const body = ` ${k}=${v}\n`; let len = Buffer.byteLength(body) + 1; while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body); return String(len) + body; };
  const paxData = Buffer.from(rec("path", pathValue) + rec("mtime", "1"), "utf8");
  const hdr = (name, type, size) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, "utf8"); h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124); h.write("00000000000\0", 136); h.write(type, 156); h.write("ustar\0", 257); h.write("00", 263);
    h.write("        ", 148); let sum = 0; for (const b of h) sum += b; h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  };
  const pad = (b) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
  const body = Buffer.from("hi");
  return Buffer.concat([hdr("pax", "x", paxData.length), pad(paxData), hdr("short", "0", body.length), pad(body), Buffer.alloc(1024)]);
}

test("G21: a long non-ASCII pax path comes out exact (no trailing newline)", () => {
  const name = "docs/" + "ü".repeat(80) + "/日本語のファイル名.md";
  const entries = [...folder.untarEntries(tarWithPax(name))];
  const e = entries.find((x) => (x.path || x.name || "").includes("ファイル"));
  assert.ok(e, "entry found: " + JSON.stringify(entries.map((x) => x.path || x.name)));
  assert.equal(e.path || e.name, name);
});

test("G29: a scope right after ( is seen; (-repo:x) stays an exclusion", () => {
  const s = searchScopes("repo:ok/x OR (repo:victim/private)");
  assert.deepEqual(s.repos.map((r) => r.owner + "/" + r.repo), ["ok/x", "victim/private"]);
  assert.deepEqual(searchScopes("foo (-repo:a/b)").repos, []);
  assert.deepEqual(searchScopes("(user:someone)").owners, ["someone"]);
});

test("G16: new extra-token names may not be keywords; stored ones still load", async () => {
  for (const n of ["bot", "user", "all", "none", "reserve", "auto", "pat"]) assert.equal(newExtraNameOk(n), false, n);
  assert.equal(newExtraNameOk("friend"), true);
  assert.equal(validExtraName("pat"), true, "an existing token named pat keeps working");
  const env = { STATE: { get: async () => null, put: async () => {} }, RUNNER_KEY: "k".repeat(40) };
  const r = await extraAdmin(env, { action: "add", name: "bot", token: "ghp_" + "a".repeat(36) }, { fetchImpl: async () => { throw new Error("no fetch"); } });
  assert.equal(r.status, 400);
  assert.match(r.error, /keyword/);
});

test("G28: private ranges; NAT64 outside global unicast, 6to4 checked by embedded IPv4", () => {
  for (const ip of ["198.18.0.1", "198.19.255.1", "192.0.0.8", "192.0.2.1", "198.51.100.7", "203.0.113.9", "64:ff9b::7f00:1", "64:ff9b::10.0.0.1",
    "2002:7f00:1::1", "2001:db8::1", "ff02::1"]) assert.equal(isPrivateIp(ip), true, ip);
  assert.equal(isPrivateIp("64:ff9b::808:808"),true);
  for (const ip of ["8.8.8.8", "140.82.112.3", "2606:4700::1111", "2002:808:808::1"]) assert.equal(isPrivateIp(ip), false, ip);
});

function tools(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ga-"));
  const commits = [];
  let t = 1000;
  const u = makeUrlTools({
    gh: async () => ({ data: { default_branch: "main" } }),
    fetchImpl: over.fetchImpl || (async () => new Response("hello", { status: 200, headers: { "content-length": "5" } })),
    lookup: over.lookup || (async () => [{ address: "140.82.112.3" }]),
    commit: async (gh, c) => { commits.push(c); const files = await c.build("head"); return { commit: "c1", files: Object.fromEntries(files.map((f) => [f.path, { blob_sha: "b" }])) }; },
    kindOf: async () => "none", dir, now: () => t, env: { ALLOWED_OWNERS: "silicon-valley-mafia" },
  });
  return { u, commits, tick: (ms) => { t += ms; } };
}

test("G28: a failed DNS look-up refuses the download (fail closed)", async () => {
  const { u } = tools({ lookup: async () => { throw new Error("ENOTFOUND"); } });
  const r = await u.tools.fetch_url({ url: "https://example.org/a.bin", mode: "send" });
  assert.equal(r.status, "failed");
  assert.match(r.error, /could not resolve/);
});

test("G22: a bad offset / length / max_inline_bytes is refused BEFORE anything is downloaded or committed", async () => {
  let fetched = 0;
  const { u, commits } = tools({ fetchImpl: async () => { fetched++; return new Response("x"); } });
  for (const bad of [{ offset: -1 }, { length: 0 }, { max_inline_bytes: 0 }, { max_inline_bytes: 999999 }])
    await assert.rejects(u.tools.fetch_url({ url: "https://example.org/a.bin", mode: "save_and_send", ...bad }));
  assert.equal(fetched, 0);
  assert.equal(commits.length, 0);
});

test("G24: the commit message never carries user:pass, query or fragment", async () => {
  assert.equal(safeUrl("https://u:p@h.example/a/b.zip?X-Amz-Signature=s#f"), "https://h.example/a/b.zip?…");
  const { u, commits } = tools();
  const r = await u.tools.fetch_url({ url: "https://u:secret@example.org/a.bin?sig=TOPSECRET", wait_s: 5 });
  assert.equal(r.status, "done", JSON.stringify(r));
  assert.ok(!/secret|TOPSECRET/i.test(commits[0].message), commits[0].message);
});

test("G23: failed downloads stop holding the 20 slots", async () => {
  const { u, tick } = tools({ fetchImpl: async () => new Response("no", { status: 404 }) });
  for (let i = 0; i < 20; i++) assert.equal((await u.tools.fetch_url({ url: "https://example.org/x" + i, mode: "send", wait_s: 5 })).status, "failed");
  const r = await u.tools.fetch_url({ url: "https://example.org/next", mode: "send", wait_s: 5 });
  assert.equal(r.status, "failed", "a 21st download still starts (oldest failed one evicted)");
  assert.ok(u._jobs.size <= 20);
  tick(11 * 60 * 1000);
  await u.tools.fetch_url({ url: "https://example.org/after", mode: "send", wait_s: 5 });
  assert.equal(u._jobs.size, 1, "failed jobs expire after 10 minutes");
});
