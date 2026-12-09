import test from "node:test";
import assert from "node:assert/strict";

process.env.ALLOWED_OWNERS = "me";
const A = await import("../aggregator.mjs");
const { makeFileTools } = await import("../file-tools.mjs");

// Live 2026-12-09: GitHub answers a raw contents read of a FOLDER with 200 + the JSON listing. read_file_any_size
// returned that listing as a "file" (size, sha256, made-up blob sha). Now every raw read refuses a folder.
const entry = (dir, name, type = "file") => ({
  name, path: `${dir}/${name}`, sha: "a".repeat(40), size: type === "dir" ? 0 : 10, type,
  url: `https://api.github.com/repos/me/r/contents/${dir}/${name}?ref=main`,
  _links: { self: "x", git: "y", html: "z" },
});
const listing = [entry("docs", "ADMIN.md"), entry("docs", "commands", "dir")];
const listingJson = JSON.stringify(listing);
const realJsonFile = JSON.stringify([{ name: "x", path: "elsewhere/x", type: "file", _links: {} }]);

function gh(method, url, body, opts = {}) {
  const u = new URL("https://api.github.com" + url);
  const p = decodeURIComponent(u.pathname.replace(/^\/repos\/me\/r\/contents\/?/, ""));
  if (opts.raw) {
    if (p === "docs" || p === "docs/") return Promise.resolve(Buffer.from(listingJson));
    if (p === "data/list.json") return Promise.resolve(Buffer.from(realJsonFile));
    if (p === "data/empty.json") return Promise.resolve(Buffer.from("[]"));
    if (p === "a.txt") return Promise.resolve(Buffer.from("hello"));
    return Promise.reject(Object.assign(new Error("GitHub API 404: Not Found"), { status: 404 }));
  }
  // folder listings (used for github_blob_sha facts) and anything else
  if (p === "" || p === "data") return Promise.resolve({ status: 200, data: [] });
  if (opts.allow && opts.allow.includes(404)) return Promise.resolve({ status: 404, data: {} });
  return Promise.resolve({ status: 200, data: {} });
}

test("isFolderListing: recognises GitHub's folder listing only", () => {
  assert.equal(A.isFolderListing(Buffer.from(listingJson), "docs"), true);
  assert.equal(A.isFolderListing(Buffer.from(listingJson), "docs/"), true);
  assert.equal(A.isFolderListing(Buffer.from(listingJson), "other"), false, "paths must sit under the asked folder");
  assert.equal(A.isFolderListing(Buffer.from("[]"), "data/empty.json"), false, "an empty array is a real file");
  assert.equal(A.isFolderListing(Buffer.from(realJsonFile), "data/list.json"), false);
  assert.equal(A.isFolderListing(Buffer.from("[not json"), "x"), false);
  assert.equal(A.isFolderListing(Buffer.from("hello"), "x"), false);
});

test("read_file_any_size refuses a folder with a plain message; files (incl. JSON arrays) still read", async () => {
  const t = A.makeTools({ gh });
  await assert.rejects(t.read_file_any_size({ owner: "me", repo: "r", path: "docs" }),
    /docs is a folder, not a file; use list_files \(or download_folder\)/);
  await assert.rejects(t.read_file_any_size({ owner: "me", repo: "r", path: "docs/" }), /^Error: docs is a folder/);
  const r = await t.read_file_any_size({ owner: "me", repo: "r", path: "a.txt" });
  assert.equal(r.text, "hello");
  const j = await t.read_file_any_size({ owner: "me", repo: "r", path: "data/list.json" });
  assert.equal(j.text, realJsonFile);
  const e = await t.read_file_any_size({ owner: "me", repo: "r", path: "data/empty.json" });
  assert.equal(e.text, "[]");
});

test("read_file_padded refuses a folder too", async () => {
  const t = makeFileTools({ gh });
  await assert.rejects(t.read_file_padded({ owner: "me", repo: "r", path: "docs" }), /docs is a folder, not a file/);
  const r = await t.read_file_padded({ owner: "me", repo: "r", path: "a.txt", min_output_bytes: 0 });
  assert.equal(Buffer.from(r.content_base64, "base64").toString(), "hello");
});
// The audit classification (bad_args) is checked in call-tally.test.mjs.
