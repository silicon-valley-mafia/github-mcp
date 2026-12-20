// Agent review 2026-12-13, low list (batch G-H): runner tool edge cases.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { gitBlobSha, isUtf8Prefix, refRefusal } from "../aggregator.mjs";
import { makeExtraTools } from "../extra-tools.mjs";
import { applyEdits } from "../text-edits.mjs";

process.env.ALLOWED_OWNERS = "me";
function fakeGh(routes) {
  const gh = async (method, url, body, opts = {}) => {
    for (const [m, re, fn] of routes) if (m === method && re.test(url)) return fn(url, body, opts);
    const e = new Error(`GitHub API 404: no route ${method} ${url}`); e.status = 404; throw e;
  };
  return gh;
}

test("is_text: a character cut at byte 65536 does not make a text file binary", async () => {
  // 65535 ASCII bytes + "é" (2 bytes) -> the 64 KiB window ends inside the é
  const buf = Buffer.concat([Buffer.alloc(65535, 0x61), Buffer.from("é and more text")]);
  assert.equal(isUtf8Prefix(buf), true);
  assert.equal(isUtf8Prefix(Buffer.concat([Buffer.alloc(65534, 0x61), Buffer.from("€€")])), true, "3-byte char cut after 1 or 2 bytes");
  assert.equal(isUtf8Prefix(Buffer.concat([Buffer.alloc(100, 0x61), Buffer.from([0xff, 0xfe])])), false, "real binary still binary");
  assert.equal(isUtf8Prefix(Buffer.concat([Buffer.alloc(65536, 0x61), Buffer.from([0])])), true, "only the first 64 KiB count");
  const sha = gitBlobSha(buf);
  const out = await makeExtraTools({ gh: fakeGh([["GET", /\/git\/blobs\//, () => buf]]) }).read_blob({ owner: "me", repo: "r", blob_sha: sha, as: "none" });
  assert.equal(out.is_text, true);
  const agg = fs.readFileSync(new URL("../aggregator.mjs", import.meta.url), "utf8");
  assert.match(agg, /is_text: isUtf8Prefix\(buf\)/, "read_file_any_size uses it too");
});

test("ref update 422: 'not a fast forward' / unexplained = retry; a protection or rule refusal stops at once", () => {
  assert.equal(refRefusal({ status: 422, data: { message: "Update is not a fast forward" } }, "main"), null);
  assert.equal(refRefusal({ status: 422, data: {} }, "main"), null);
  assert.equal(refRefusal({ status: 409, data: { message: "x" } }, "main"), null);
  for (const m of ["Protected branch update failed for refs/heads/main.", "Repository rule violations found\n\nChanges must be made through a pull request.", "Required status check \"ci\" is expected."]) {
    const e = refRefusal({ status: 422, data: { message: m } }, "main");
    assert.ok(e && e.final && /GitHub refused to move main/.test(e.message) && /nothing written/.test(e.message), m);
  }
  const fileTools = fs.readFileSync(new URL("../file-tools.mjs", import.meta.url), "utf8");
  assert.match(fileTools, /const refused = refRefusal\(u, branch\);\s*if \(refused\) throw refused;/, "copy_path checks it");
  const agg = fs.readFileSync(new URL("../aggregator.mjs", import.meta.url), "utf8");
  assert.match(agg, /const refused = refRefusal\(u, branch\);\s*if \(refused\) throw refused;\s*lastErr/, "the main commit path checks it");
});

test("patch_text lines + expect: a BOM neither fails expect nor is lost; invisible characters are shown", () => {
  const f = "\uFEFFline one\nline two\n";
  const r = applyEdits(f, [{ lines: "1", expect: "line one", new: "LINE ONE" }], "\n");
  assert.equal(r.text, "\uFEFFLINE ONE\nline two\n");
  const del = applyEdits(f, [{ lines: "1", expect: "line one", new: "" }], "\n");
  assert.equal(del.text, "\uFEFFline two\n");
  assert.throws(() => applyEdits("a\u00A0b\n", [{ lines: "1", expect: "a b", new: "x" }], "\n"), /<U\+00A0>/);
});

test("actions_cleanup: more than 3000 runs is never 'done' after one call", async () => {
  let id = 10000;
  const page = () => ({ status: 200, data: { total_count: 3100, workflow_runs: Array.from({ length: 50 }, () => ({ id: id--, status: "completed", created_at: new Date(1e12 + id * 1000).toISOString(), name: "ci" })) } });
  const gh = fakeGh([["GET", /\/actions\/runs\?/, page]]);
  const out = await makeExtraTools({ gh, sleep: async () => {} }).actions_cleanup({ owner: "me", repo: "r", confirm: "me/r", dry_run: true, keep_latest: 5 });
  // Defer the whole last second at the cap: page 61 might contain more IDs tied with row 3000.
  assert.equal(out.total_runs, 2999);
  assert.equal(out.done, false);
  assert.equal(out.not_listed, 101);
  assert.equal(out.below_run_id, 7002);
  assert.equal(Date.parse(out.below_created_at), 1e12 + 7001 * 1000);
  assert.equal(out.next, `call again with below_run_id 7002 and below_created_at ${out.below_created_at}`);
  id = 500;
  const small = await makeExtraTools({ gh: fakeGh([["GET", /\/actions\/runs\?/, () => ({ status: 200, data: { total_count: 3, workflow_runs: [0, 1, 2].map(() => ({ id: id--, status: "completed", created_at: "2026-01-01T00:00:00Z" })) } })]]), sleep: async () => {} })
    .actions_cleanup({ owner: "me", repo: "r", confirm: "me/r", dry_run: true, keep_latest: 1 });
  assert.equal(small.done, true);
  assert.equal(small.not_listed, undefined);
});

test("lists that stop at GitHub's 100 say so", async () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: "t", state: "open", html_url: "u" }));
  const gh = fakeGh([["GET", /\/sub_issues\?/, () => ({ status: 200, data: many })], ["GET", /\/dependencies\/blocked_by\?/, () => ({ status: 200, data: many.slice(0, 3) })]]);
  const t = makeExtraTools({ gh });
  const name = Object.keys(t).find((k) => /^sub_issue/.test(k));
  const dep = Object.keys(t).find((k) => /dependenc/.test(k));
  const s = await t[name]({ owner: "me", repo: "r", issue_number: 1, action: "list" });
  assert.equal(s.truncated, true);
  const d = await t[dep]({ owner: "me", repo: "r", issue_number: 1, action: "list_blocked_by" });
  assert.equal(d.truncated, undefined);
  const pr = fs.readFileSync(new URL("../pr-tools.mjs", import.meta.url), "utf8");
  assert.match(pr, /item\.reviews_truncated = true/);
  assert.match(pr, /runs\.length >= 100 \|\| statuses\.length >= 100 \? \{ truncated: true \}/);
});
