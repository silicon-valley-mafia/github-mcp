// Bug hunt 2026-12-10 (live): read_file_padded on a missing file said only "GitHub API 404: Not Found"; repo_overview with a
// ref that does not exist answered ok with errors {tree: 404, last_commit: 404}.
import test from "node:test";
import assert from "node:assert/strict";
import { makeFileTools } from "../file-tools.mjs";
import { makeOverviewTools } from "../overview-tools.mjs";

process.env.ALLOWED_OWNERS = "me";
const e404 = () => { const e = new Error("GitHub API 404: Not Found"); e.status = 404; return e; };

test("read_file_padded: a missing file is named", async () => {
  // lookups that allow 404 (the explainer) find the repo and branch; the file read itself is a 404
  const gh = async (m, u, b, opts = {}) => {
    if ((opts.allow || []).includes(404)) return { status: 200, data: { default_branch: "main", object: { sha: "a".repeat(40) } } };
    throw e404();
  };
  const t = makeFileTools({ gh });
  const e = await t.read_file_padded({ owner: "me", repo: "r", path: "t/nope.txt" }).catch((x) => x);
  assert.match(e.message, /t\/nope\.txt not found/);
  assert.doesNotMatch(e.message, /^GitHub API 404: Not Found$/);
});

function overviewRig({ failRef }) {
  const gh = async (m, url) => {
    if (url === "/repos/me/r") return { data: { full_name: "me/r", default_branch: "main", private: true } };
    if (url.endsWith("/languages")) return { data: {} };
    if (url.endsWith("/releases/latest")) return { status: 404, data: {} };
    if (failRef && (url.includes("/commits?") || url.includes("/git/trees/"))) throw e404();
    if (url.includes("/commits?")) return { data: [] };
    if (url.includes("/git/trees/")) return { data: { tree: [], truncated: false } };
    throw e404(); // readme / package.json: absent
  };
  return makeOverviewTools({ gh }).tools.repo_overview;
}

test("repo_overview: a ref that does not exist is refused, named, with the default branch", async () => {
  await assert.rejects(overviewRig({ failRef: true })({ owner: "me", repo: "r", ref: "nope-branch" }),
    /^Error: branch, tag or commit "nope-branch" not found in me\/r \(default branch: main\); nothing read$/);
});

test("repo_overview: no ref given -> still best effort (no refusal)", async () => {
  const o = await overviewRig({ failRef: true })({ owner: "me", repo: "r" });
  assert.equal(o.repository.full_name, "me/r");
  assert.ok(o.errors && o.errors.tree);
});

test("repo_overview: an existing ref works as before", async () => {
  const o = await overviewRig({ failRef: false })({ owner: "me", repo: "r", ref: "main" });
  assert.equal(o.repository.ref, "main");
});
