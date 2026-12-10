import test from "node:test";
import assert from "node:assert/strict";
import { lev, nearPaths, nearPathsHint } from "../near-paths.mjs";
import { explain404 } from "../aggregator.mjs";

const FILES = ["AGENTS.md", "README.md", "docs/PROTOCOL.md", "docs/TOOLS.md", "docs/commands/read_blob.md", "worker/src/index.js",
  "worker/src/files.js", "runner/files.mjs", "03-doubts-and-solutions/README.md", "notes/upf/01-upf-basics.md"];
const DIRS = ["docs", "docs/commands", "worker", "worker/src", "runner", "03-doubts-and-solutions", "notes", "notes/upf"];

test("lev: distance with early stop", () => {
  assert.equal(lev("kitten", "sitting"), 3);
  assert.equal(lev("abc", "abc"), 0);
  assert.equal(lev("a", "abcdefgh", 2), 3);
});

test("nearPaths: other letter case first, then same name elsewhere, then similar names in the folder", () => {
  assert.deepEqual(nearPaths(FILES, DIRS, "agents.md").near, ["AGENTS.md"]);
  assert.deepEqual(nearPaths(FILES, DIRS, "docs/protocol.md").near[0], "docs/PROTOCOL.md");
  assert.deepEqual(nearPaths(FILES, DIRS, "src/files.js").near, ["worker/src/files.js"]);
  assert.deepEqual(nearPaths(FILES, DIRS, "worker/src/file.js").near, ["worker/src/files.js"]);
  assert.deepEqual(nearPaths(FILES, DIRS, "worker/src/indx.js").near, ["worker/src/index.js"]);
  assert.deepEqual(nearPaths(FILES, DIRS, "zzz/nothing-like-it.bin").near, []);
  assert.ok(nearPaths(FILES, DIRS, "README.md").near.length <= 3);
});

test("nearPaths: names the nearest existing folder when the folder is missing", () => {
  assert.equal(nearPaths(FILES, DIRS, "03-doubts/scl.md").folder, "");
  assert.equal(nearPaths(FILES, DIRS, "notes/upf/b1/01.md").folder, "notes/upf");
  assert.equal(nearPaths(FILES, DIRS, "docs/x.md").folder, null);
  assert.equal(nearPaths(FILES, DIRS, "x.md").folder, null);
});

const ghTree = (calls = []) => async (m, p) => {
  calls.push(p);
  if (p.includes("/git/trees/")) return { status: 200, data: { tree: [...FILES.map((path) => ({ path, type: "blob" })), ...DIRS.map((path) => ({ path, type: "tree" }))] } };
  return { status: 200, data: {} };
};

test("nearPathsHint: one tree read at the ref; empty when nothing is close or the read fails", async () => {
  const calls = [];
  assert.equal(await nearPathsHint(ghTree(calls), "o", "r", "main", "agents.md"), "; did you mean AGENTS.md?");
  assert.deepEqual(calls, ["/repos/o/r/git/trees/main?recursive=1"]);
  assert.equal(await nearPathsHint(ghTree(), "o", "r", undefined, "zzz/q.bin"), "; folder zzz does not exist; nearest existing folder: (repository root) (list_files path \"\")");
  assert.equal(await nearPathsHint(async () => { throw new Error("boom"); }, "o", "r", "main", "a.md"), "");
  assert.equal(await nearPathsHint(ghTree(), "o", "r", "main", "zzz.qqq"), "");
});

test("explain404: a missing file names close paths (wording before the hint unchanged)", async () => {
  const e404 = Object.assign(new Error("GitHub API 404: Not Found"), { status: 404 });
  const m = (await explain404(ghTree(), "o", "r", "main", "docs/protocol.md", e404)).message;
  assert.match(m, /^docs\/protocol\.md not found at main in o\/r; did you mean docs\/PROTOCOL\.md/);
});
