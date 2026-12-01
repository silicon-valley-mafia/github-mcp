import test from "node:test";
import assert from "node:assert/strict";
import { withModePreserve, executablePaths } from "../filemode.mjs";

// Base tree: run.sh executable, docs/a.md normal, bin/tool executable in a subfolder.
const FLAT = [
  { path: "run.sh", type: "blob", mode: "100755", sha: "1" },
  { path: "docs", type: "tree", mode: "040000", sha: "D" },
  { path: "docs/a.md", type: "blob", mode: "100644", sha: "2" },
  { path: "bin", type: "tree", mode: "040000", sha: "B" },
  { path: "bin/tool", type: "blob", mode: "100755", sha: "3" },
];
const LEVELS = {
  BASE: [FLAT[0], FLAT[1], FLAT[3]],
  D: [{ path: "a.md", type: "blob", mode: "100644", sha: "2" }],
  B: [{ path: "tool", type: "blob", mode: "100755", sha: "3" }],
};
function fakeGh({ truncated = false, failGet = false } = {}) {
  const calls = [];
  const gh = async (method, url, body) => {
    calls.push({ method, url, body });
    if (method === "GET") {
      if (failGet) throw new Error("boom");
      const m = /git\/trees\/([^?]+)(\?recursive=1)?$/.exec(url);
      if (!m) return { status: 200, data: {} };
      if (m[2]) return { status: 200, data: { truncated, tree: truncated ? FLAT.slice(0, 1) : FLAT } };
      return { status: 200, data: { tree: LEVELS[m[1]] } };
    }
    return { status: 201, data: { sha: "newtree" } };
  };
  return { gh, calls };
}
const post = (g, tree) => withModePreserve(g)("POST", "/repos/o/r/git/trees", { base_tree: "BASE", tree });
const sent = (calls) => calls.find((c) => c.method === "POST").body.tree;

test("editing an executable keeps 100755; normal files and deletions are untouched", async () => {
  const { gh, calls } = fakeGh();
  await post(gh, [
    { path: "run.sh", mode: "100644", type: "blob", sha: "new1" },
    { path: "docs/a.md", mode: "100644", type: "blob", sha: "new2" },
    { path: "bin/tool", mode: "100644", type: "blob", sha: null },
    { path: "new.sh", mode: "100644", type: "blob", sha: "new3" },
  ]);
  const t = sent(calls);
  assert.equal(t[0].mode, "100755");
  assert.equal(t[1].mode, "100644");
  assert.equal(t[2].mode, "100644"); // deletion entry unchanged
  assert.equal(t[3].mode, "100644"); // new file stays normal
});

test("subfolder executable found through the per-directory fallback when the tree is truncated", async () => {
  const { gh, calls } = fakeGh({ truncated: true });
  await post(gh, [{ path: "bin/tool", mode: "100644", type: "blob", sha: "x" }, { path: "docs/a.md", mode: "100644", type: "blob", sha: "y" }]);
  const t = sent(calls);
  assert.equal(t[0].mode, "100755");
  assert.equal(t[1].mode, "100644");
});

test("lookup failure never blocks the write (request passes through unchanged)", async () => {
  const { gh, calls } = fakeGh({ failGet: true });
  const r = await post(gh, [{ path: "run.sh", mode: "100644", type: "blob", sha: "x" }]);
  assert.equal(r.data.sha, "newtree");
  assert.equal(sent(calls)[0].mode, "100644");
});

test("other requests and explicit modes are passed through without extra API calls", async () => {
  const { gh, calls } = fakeGh();
  const w = withModePreserve(gh);
  await w("GET", "/repos/o/r/contents/x");
  await w("POST", "/repos/o/r/git/blobs", { content: "" });
  await w("POST", "/repos/o/r/git/trees", { tree: [{ path: "run.sh", mode: "100644", type: "blob", sha: "x" }] }); // no base_tree
  await w("POST", "/repos/o/r/git/trees", { base_tree: "BASE", tree: [{ path: "run.sh", mode: "100755", type: "blob", sha: "x" }] });
  assert.equal(calls.filter((c) => c.method === "GET" && c.url.includes("git/trees")).length, 0);
});

test("executablePaths answers only for the asked paths", async () => {
  const { gh } = fakeGh();
  assert.deepEqual([...(await executablePaths(gh, "o", "r", "BASE", ["run.sh", "docs/a.md"]))], ["run.sh"]);
});
