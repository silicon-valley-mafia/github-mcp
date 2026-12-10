import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { RELEASE_TOOLS, makeReleaseTools } from "../release-tools.mjs";
import { baseEffect, effectOf } from "../../worker/src/profiles.js";

process.env.ALLOWED_OWNERS = "zq-owner-7731";
const O = "zq-owner-7731", R = "r";
const err = (status, msg = "x") => { const e = new Error(`GitHub API ${status}: ${msg}`); e.status = status; return e; };
const b64 = (s) => Buffer.from(s).toString("base64");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

// Fake GitHub: releases (list incl. drafts, by id, by tag), assets, raw contents, uploads.github.com.
function rig({ releases = [{ id: 11, tag_name: "v1", draft: false, html_url: "https://r/v1" }, { id: 12, tag_name: "v2-draft", draft: true, html_url: "https://r/v2" }],
  assets = { 11: [], 12: [] }, files = {}, storedSize = null, many = 0, hiddenLists = 0, tagStatus = 0, failUpload = false, failRename = false } = {}) {
  const calls = [], sleeps = [];
  let lists = 0;
  const gh = async (method, url, body, opts = {}) => {
    calls.push({ method, url, opts });
    let m;
    if (method === "POST" && url.startsWith("https://uploads.github.com/")) {
      m = url.match(/\/releases\/(\d+)\/assets\?(.*)$/);
      const q = new URLSearchParams(m[2]);
      const a = { id: 900 + calls.length, name: q.get("name"), label: q.get("label"), size: storedSize ?? opts.rawBody.length, content_type: opts.contentType, state: "uploaded", browser_download_url: `https://dl/${q.get("name")}` };
      (assets[m[1]] = assets[m[1]] || []).push(a);
      return { status: 201, data: a };
    }
    if (method === "PATCH" && (m = url.match(/\/releases\/assets\/(\d+)$/))) {
      if (failRename) throw err(500, "rename failed");
      for (const k of Object.keys(assets)) for (const x of assets[k]) if (String(x.id) === m[1]) { Object.assign(x, body, { browser_download_url: `https://dl/${body.name}` }); return { status: 200, data: x }; }
      throw err(404);
    }
    if (method === "POST" && failUpload && url.startsWith("https://uploads.github.com/")) throw err(502, "Bad Gateway");
    if (method === "DELETE" && (m = url.match(/\/releases\/assets\/(\d+)$/))) {
      for (const k of Object.keys(assets)) assets[k] = assets[k].filter((a) => String(a.id) !== m[1]);
      return { status: 204, data: null };
    }
    if ((m = url.match(/\/releases\/(\d+)\/assets\?/))) return { status: 200, data: assets[m[1]] || [] };
    if ((m = url.match(/\/releases\?per_page=100&page=(\d+)$/))) {
      const filler = Array.from({ length: many }, (_, i) => ({ id: 5000 + i, tag_name: `old-${i}` }));
      // hiddenLists: the first N list calls don't show the releases yet (a release created a moment ago)
      const all = [...filler, ...(lists++ < hiddenLists ? [] : releases)];
      const p = Number(m[1]);
      return { status: 200, data: all.slice((p - 1) * 100, p * 100) };
    }
    if ((m = url.match(/\/releases\/tags\/(.+)$/))) { if (tagStatus) throw err(tagStatus, "boom"); const r = releases.find((x) => x.tag_name === decodeURIComponent(m[1]) && !x.draft); if (!r) throw err(404); return { status: 200, data: r }; }
    if ((m = url.match(/\/releases\/(\d+)$/))) { const r = releases.find((x) => String(x.id) === m[1]); if (!r) throw err(404); return { status: 200, data: r }; }
    if ((m = url.match(/\/contents\/([^?]+)(\?ref=(.*))?$/))) {
      const key = decodeURIComponent(m[1]) + (m[3] ? `@${decodeURIComponent(m[3])}` : "");
      if (!(key in files)) throw err(404);
      return Buffer.from(files[key]);
    }
    throw new Error("unexpected " + method + " " + url);
  };
  const t = makeReleaseTools({ gh, fetchImpl: async () => { throw new Error("no network in tests"); }, sleep: async (ms) => { sleeps.push(ms); } });
  return { call: t.tools.upload_release_asset, stats: t.stats, calls, assets, sleeps };
}
const uploads = (r) => r.calls.filter((c) => c.url.startsWith("https://uploads.github.com/"));

test("schema + permission class: write, overwrite:true is destructive", () => {
  const s = RELEASE_TOOLS[0];
  assert.equal(s.name, "upload_release_asset");
  assert.deepEqual(s.inputSchema.required, ["owner", "repo"]);
  assert.equal(s.inputSchema.additionalProperties, false);
  assert.equal(baseEffect("upload_release_asset"), "write");
  assert.equal(effectOf("upload_release_asset", { overwrite: true }), "destructive");
  assert.equal(effectOf("upload_release_asset", { overwrite: false }), "write");
});

test("base64 upload by tag: raw bytes to uploads.github.com, content type guessed, size + sha256 back", async () => {
  const r = rig();
  const out = await r.call({ owner: O, repo: R, tag: "v1", name: "app.zip", content_base64: b64("PK-bytes"), label: "App" });
  assert.equal(out.uploaded, true);
  assert.equal(out.asset.name, "app.zip"); assert.equal(out.asset.size, 8); assert.equal(out.asset.label, "App");
  assert.equal(out.sha256, sha("PK-bytes")); assert.equal(out.bytes, 8);
  assert.deepEqual(out.release, { id: 11, tag: "v1", draft: false, prerelease: false, url: "https://r/v1" });
  const u = uploads(r);
  assert.equal(u.length, 1);
  assert.match(u[0].url, /^https:\/\/uploads\.github\.com\/repos\/zq-owner-7731\/r\/releases\/11\/assets\?name=app\.zip&label=App$/);
  assert.equal(u[0].opts.contentType, "application/zip");
  assert.equal(u[0].opts.rawBody.toString(), "PK-bytes");
  assert.deepEqual(r.stats(), { calls: 1, uploaded: 1, bytes: 8, replaced: 0 });
});

test("draft releases are found by tag (the /tags endpoint only knows published ones)", async () => {
  const r = rig();
  const out = await r.call({ owner: O, repo: R, tag: "v2-draft", name: "a.bin", content_base64: b64("x") });
  assert.equal(out.release.id, 12); assert.equal(out.release.draft, true);
  assert.ok(!r.calls.some((c) => c.url.includes("/releases/tags/")));
});

test("tag lookup pages through up to 3 list pages, then falls back to /releases/tags", async () => {
  let r = rig({ many: 150 });
  let out = await r.call({ owner: O, repo: R, tag: "v1", name: "a", content_base64: b64("x") });
  assert.equal(out.release.id, 11);
  assert.equal(r.calls.filter((c) => /\/releases\?per_page/.test(c.url)).length, 2);
  r = rig({ many: 400 }); // past 3 pages: only the /tags endpoint can find a published one
  out = await r.call({ owner: O, repo: R, tag: "v1", name: "a", content_base64: b64("x") });
  assert.equal(out.release.id, 11);
  assert.equal(r.calls.filter((c) => /\/releases\?per_page/.test(c.url)).length, 3);
  assert.ok(r.calls.some((c) => c.url.endsWith("/releases/tags/v1")));
});

test("missing release: clear error with the github_api call to create it; nothing uploaded", async () => {
  const r = rig();
  await assert.rejects(r.call({ owner: O, repo: R, tag: "v9", name: "a", content_base64: b64("x") }), /no release with tag "v9".*POST \/repos\/zq-owner-7731\/r\/releases/);
  // a short page is the last one: one list call per attempt; 3 attempts (2 pauses) before giving up
  assert.equal(r.calls.filter((c) => /\/releases\?per_page/.test(c.url)).length, 3);
  assert.deepEqual(r.sleeps, [1500, 3000]);
  await assert.rejects(r.call({ owner: O, repo: R, release_id: 77, name: "a", content_base64: b64("x") }), /release id 77 not found/);
  assert.equal(uploads(r).length, 0);
});

test("a release created a moment ago (missing from the first list) is found on the next look", async () => {
  const r = rig({ hiddenLists: 1 });
  const out = await r.call({ owner: O, repo: R, tag: "v2-draft", name: "a.txt", content_base64: b64("hi") });
  assert.equal(out.uploaded, true);
  assert.equal(out.release.id, 12);
  assert.deepEqual(r.sleeps, [1500], "one pause, then found");
  const r2 = rig();
  await r2.call({ owner: O, repo: R, tag: "v1", name: "a.txt", content_base64: b64("hi") });
  assert.deepEqual(r2.sleeps, [], "found at once: no pause");
  // only "not found" is retried; any other error is reported at once
  const r3 = rig({ tagStatus: 502 });
  await assert.rejects(r3.call({ owner: O, repo: R, tag: "v9", name: "a", content_base64: b64("x") }), /502/);
  assert.deepEqual(r3.sleeps, []);
});

test("release_id path; from_path copies a repo file (name defaults to its file name, from_ref used)", async () => {
  const r = rig({ files: { "dist/tool-1.0.tar.gz@v1": "TARBYTES" } });
  const out = await r.call({ owner: O, repo: R, release_id: 11, from_path: "dist/tool-1.0.tar.gz", from_ref: "v1" });
  assert.equal(out.asset.name, "tool-1.0.tar.gz"); assert.equal(out.bytes, 8);
  assert.ok(r.calls.some((c) => c.url.endsWith("/contents/dist/tool-1.0.tar.gz?ref=v1") && c.opts.raw));
  assert.equal(uploads(r)[0].opts.rawBody.toString(), "TARBYTES");
});

test("overwrite: a failed upload leaves the old asset in place; a failed rename names the new asset", async () => {
  const r = rig({ assets: { 11: [{ id: 501, name: "app.zip", size: 3 }] }, failUpload: true });
  await assert.rejects(r.call({ owner: O, repo: R, tag: "v1", name: "app.zip", content_base64: b64("new"), overwrite: true }), /502/);
  assert.deepEqual(r.assets[11].map((x) => x.id), [501], "old asset still there");
  assert.ok(!r.calls.some((c) => c.method === "DELETE"), "nothing deleted");
  const r2 = rig({ assets: { 11: [{ id: 501, name: "app.zip", size: 3 }] }, failRename: true });
  await assert.rejects(r2.call({ owner: O, repo: R, tag: "v1", name: "app.zip", content_base64: b64("new"), overwrite: true }),
    /the new file is uploaded \(asset \d+, named "upload-[0-9a-f]{8}\.tmp"\) and the old "app\.zip" was deleted, but the rename failed: .*Rename it: github_api PATCH/);
});

test("same name: refused without overwrite (nothing uploaded), replaced with overwrite", async () => {
  const r = rig({ assets: { 11: [{ id: 501, name: "app.zip", size: 3 }] } });
  let out = await r.call({ owner: O, repo: R, tag: "v1", name: "app.zip", content_base64: b64("new") });
  assert.equal(out.uploaded, false); assert.equal(out.existing_asset_id, 501); assert.match(out.reason, /overwrite: true/);
  assert.equal(uploads(r).length, 0);
  out = await r.call({ owner: O, repo: R, tag: "v1", name: "app.zip", content_base64: b64("new"), overwrite: true });
  assert.equal(out.uploaded, true); assert.deepEqual(out.replaced, { id: 501, size: 3 });
  assert.ok(r.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/releases/assets/501")));
  const del = r.calls.findIndex((c) => c.method === "DELETE"), up = r.calls.findIndex((c) => c.url.startsWith("https://uploads"));
  const ren = r.calls.findIndex((c) => c.method === "PATCH");
  assert.ok(up < del && del < ren, "upload (temp name) -> delete old -> rename (2026-12-10: was delete first)");
  assert.match(new URL(r.calls[up].url).searchParams.get("name"), /^upload-[0-9a-f]{8}\.tmp$/);
  assert.equal(out.asset.name, "app.zip");
  assert.deepEqual(r.assets[11].map((x) => x.name), ["app.zip"], "exactly one app.zip left");
  assert.equal(r.stats().replaced, 1);
});

test("expected_sha256 mismatch: nothing uploaded; match: uploaded", async () => {
  const r = rig();
  let out = await r.call({ owner: O, repo: R, tag: "v1", name: "a", content_base64: b64("abc"), expected_sha256: "0".repeat(64) });
  assert.equal(out.uploaded, false); assert.equal(out.actual_sha256, sha("abc"));
  assert.equal(uploads(r).length, 0);
  out = await r.call({ owner: O, repo: R, tag: "v1", name: "a", content_base64: b64("abc"), expected_sha256: sha("abc").toUpperCase() });
  assert.equal(out.uploaded, true);
});

test("GitHub storing a different size is an error, not a silent success", async () => {
  const r = rig({ storedSize: 2 });
  await assert.rejects(r.call({ owner: O, repo: R, tag: "v1", name: "a", content_base64: b64("abcd") }), /stored 2 bytes but 4 were sent/);
  assert.equal(r.stats().uploaded, 0);
});

test("explicit content_type wins over the guess", async () => {
  const r = rig();
  await r.call({ owner: O, repo: R, tag: "v1", name: "notes.weird", content_base64: b64("x"), content_type: "text/plain" });
  assert.equal(uploads(r)[0].opts.contentType, "text/plain");
  await r.call({ owner: O, repo: R, tag: "v1", name: "blob.weird", content_base64: b64("x") });
  assert.equal(uploads(r)[1].opts.contentType, "application/octet-stream");
});

test("validation: release choice, one source, names, label, content_type, sha, owner - no GitHub call", async () => {
  const r = rig();
  const ok = { owner: O, repo: R, tag: "v1", name: "a", content_base64: b64("x") };
  await assert.rejects(r.call({ ...ok, tag: undefined }), /exactly one of tag or release_id/);
  await assert.rejects(r.call({ ...ok, release_id: 11 }), /exactly one of tag or release_id/);
  await assert.rejects(r.call({ ...ok, tag: undefined, release_id: -1 }), /positive whole number/);
  await assert.rejects(r.call({ ...ok, content_base64: undefined }), /exactly one of content_base64, url, upload_id, from_path/);
  await assert.rejects(r.call({ ...ok, url: "https://x" }), /exactly one of/);
  await assert.rejects(r.call({ ...ok, from_ref: "main" }), /from_ref goes with from_path/);
  await assert.rejects(r.call({ ...ok, name: undefined }), /name is required/);
  await assert.rejects(r.call({ ...ok, name: "a/b.zip" }), /plain file name/);
  await assert.rejects(r.call({ ...ok, name: "a\\b" }), /plain file name/);
  await assert.rejects(r.call({ ...ok, name: ".." }), /plain file name/);
  await assert.rejects(r.call({ ...ok, name: "x".repeat(256) }), /plain file name/);
  await assert.rejects(r.call({ ...ok, label: "x".repeat(256) }), /label/);
  await assert.rejects(r.call({ ...ok, content_type: "zip" }), /content_type/);
  await assert.rejects(r.call({ ...ok, expected_sha256: "abc" }), /64 hex/);
  await assert.rejects(r.call({ ...ok, content_base64: undefined, from_path: "../etc/passwd" }));
  await assert.rejects(r.call({ ...ok, owner: "someone-else" }));
  assert.equal(r.calls.length, 0); assert.equal(r.stats().calls, 0);
});

test("makeGh rawBody: bytes sent as-is with content-type + content-length; JSON bodies unchanged", async () => {
  const { makeGh } = await import("../aggregator.mjs");
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify({ id: 1 }), { status: 201 }); };
  const gh = makeGh("tok", fetchImpl);
  const bytes = Buffer.from([0, 1, 2, 255]);
  await gh("POST", "https://uploads.github.com/x?name=a", undefined, { rawBody: bytes, contentType: "application/zip" });
  assert.equal(seen[0].url, "https://uploads.github.com/x?name=a");
  assert.equal(seen[0].init.body, bytes, "the Buffer itself, not JSON");
  assert.equal(seen[0].init.headers["content-type"], "application/zip");
  assert.equal(seen[0].init.headers["content-length"], "4");
  await gh("POST", "https://uploads.github.com/y", undefined, { rawBody: Buffer.from("z") });
  assert.equal(seen[1].init.headers["content-type"], "application/octet-stream");
  await gh("POST", "/repos/o/r/issues", { title: "t" });
  assert.equal(seen[2].init.body, JSON.stringify({ title: "t" }));
  assert.equal(seen[2].init.headers["content-type"], "application/json");
  assert.equal(seen[2].init.headers["content-length"], undefined);
});

test("bad base64 is refused before anything is uploaded", async () => {
  const r = rig();
  await assert.rejects(r.call({ owner: O, repo: R, tag: "v1", name: "a", content_base64: "not base64!" }), /not valid base64/);
  assert.equal(uploads(r).length, 0);
});
