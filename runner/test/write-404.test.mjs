import test from "node:test";
import assert from "node:assert/strict";

process.env.ALLOWED_OWNERS = "me";
const A = await import("../aggregator.mjs");
const { makeExtraTools } = await import("../extra-tools.mjs");

// Live 2026-12-09: commit_files / append_text / patch_text on a misspelt branch or repository answered the bare
// "GitHub API 404: Not Found". The shared commit step now names the missing part and says nothing was written.
const notFound = () => Object.assign(new Error("GitHub API 404: Not Found"), { status: 404 });
function fakeGh({ repoExists }) {
  const calls = [];
  const gh = async (method, url, body, opts = {}) => {
    calls.push(`${method} ${url}`);
    if (/^\/repos\/me\/[^/]+$/.test(url)) {
      if (repoExists) return { status: 200, data: { full_name: "me/r" } };
      if (opts.allow && opts.allow.includes(404)) return { status: 404, data: {} };
      throw notFound();
    }
    if (url.includes("/git/ref/heads/")) throw notFound();
    throw new Error("unexpected call " + method + " " + url);
  };
  return { gh, calls };
}

const args = { owner: "me", repo: "r", branch: "nope", message: "m" };

test("commit_files on a missing branch names the branch, says nothing written, writes nothing", async () => {
  const f = fakeGh({ repoExists: true });
  const t = A.makeTools({ gh: f.gh });
  await assert.rejects(t.commit_files({ ...args, files: [{ path: "a.txt", text: "x" }] }),
    /^Error: branch nope not found in me\/r; nothing written \(check the name with list_branches, or create it with update_ref create_if_missing\)$/);
  await assert.rejects(t.append_text({ ...args, path: "a.txt", text: "x", dry_run: true }), /branch nope not found in me\/r; nothing written/);
  assert.ok(f.calls.every((c) => c.startsWith("GET ")), "only reads");
});

test("a missing repository is named as such", async () => {
  const f = fakeGh({ repoExists: false });
  const t = A.makeTools({ gh: f.gh });
  await assert.rejects(t.commit_files({ ...args, repo: "gone", files: [{ path: "a.txt", text: "x" }] }),
    /^Error: repository me\/gone not found \(or the token cannot see it\); nothing written$/);
});

test("patch_text (extra tools) gets the same message", async () => {
  const f = fakeGh({ repoExists: true });
  const t = makeExtraTools({ gh: f.gh });
  await assert.rejects(t.patch_text({ ...args, path: "a.txt", edits: [{ old: "a", new: "b" }] }), /branch nope not found in me\/r; nothing written/);
});

test("explainBranch404 leaves other errors alone and keeps status 404 for the audit", async () => {
  const other = Object.assign(new Error("GitHub API 502"), { status: 502 });
  assert.equal(await A.explainBranch404(async () => ({ status: 200 }), "me", "r", "b", other), other);
  const e = await A.explainBranch404(async () => ({ status: 200 }), "me", "r", "b", notFound());
  assert.equal(e.status, 404);
  // if the repository check itself fails, keep GitHub's own error rather than guessing
  const orig = notFound();
  assert.equal(await A.explainBranch404(async () => { throw new Error("rate limit"); }, "me", "r", "b", orig), orig);
});
