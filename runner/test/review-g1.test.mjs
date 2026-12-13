// Security review G1 (2026-12-13): git_run / git_session_write could make git run programs (abbreviated options,
// --output into .git, writes through a symlink to .git). Each refused case passed before the fix.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkRunArgs, makeGitSessions } from "../git-sessions.mjs";

const ENV = { ALLOWED_OWNERS: "me", PATH: process.env.PATH };
const base = path.join(path.dirname(fileURLToPath(import.meta.url)), ".tmp-review-g1");
let n = 0;
const tmp = () => { const d = path.join(base, `${process.pid}-${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const fakeExec = (log) => async (args) => {
  log.push(args);
  const i = args.indexOf("clone");
  if (i >= 0) fs.mkdirSync(args[args.length - 1], { recursive: true });
  if (args.includes("lfs") && args.includes("version")) return { code: 1, stdout: "", stderr: "" };
  return { code: 0, stdout: "abc123\n", stderr: "" };
};

test("G1: abbreviated refused long options are refused too", () => {
  for (const a of [["rebase", "--exe", "id", "HEAD~1"], ["rebase", "--exe=id", "HEAD~1"], ["grep", "--open-files-in-pag=id", "x"],
    ["fetch", "--upload-p=sh", "origin"], ["diff", "--ext"], ["show", "--textc"], ["checkout", "--recurse-sub", "main"]]) {
    assert.match(String(checkRunArgs(a)), /not allowed/, a.join(" "));
  }
});

test("G1: --output (any spelling) and values naming .git are refused", () => {
  for (const a of [["log", "-1", "--format=%B", "--output=.git/config"], ["log", "--output=notes.txt"], ["diff", "--outp=x"],
    ["log", "--out", "x"]]) assert.match(String(checkRunArgs(a)), /--out/, a.join(" "));
  for (const a of [["add", ".git/config"], ["checkout", "--", "./.GIT/hooks/x"], ["blame", "--contents=.git/config", "a"],
    ["add", ":(top).git/config"]]) assert.match(String(checkRunArgs(a)), /\.git/i, a.join(" "));
});

test("G1: normal commands still pass", () => {
  for (const a of [["status"], ["diff", "--text"], ["diff", "--stat"], ["log", "--oneline", "-20"], ["show", "--name-only", "HEAD"],
    ["add", "-A"], ["add", ".gitignore"], ["commit", "-m", "fix .git/config handling"], ["checkout", "--ours", "a.txt"],
    ["rebase", "origin/main"], ["merge", "--no-ff", "dev"], ["branch", "-r"], ["fetch", "origin", "dev"]]) {
    assert.equal(checkRunArgs(a), null, a.join(" "));
  }
});

test("G1: writes and git_run paths through a symlink to .git are refused", async () => {
  const root = tmp();
  const log = [];
  const g = makeGitSessions({ token: "t0k3n-0000000", env: ENV, root, exec: fakeExec(log) });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  const w = path.join(root, session_id, "w");
  fs.mkdirSync(path.join(w, ".git"), { recursive: true });
  fs.writeFileSync(path.join(w, ".git", "config"), "[core]\n");
  fs.symlinkSync(".git", path.join(w, "link"));
  fs.symlinkSync(".git/config", path.join(w, "cfg"));
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: "link/config", text: "[diff]\nexternal=id\n" }] }), /\.git/);
  await assert.rejects(g.tools.git_session_write({ session_id, files: [{ path: "link/hooks/new", text: "x" }] }), /\.git/);
  assert.equal(fs.readFileSync(path.join(w, ".git", "config"), "utf8"), "[core]\n");
  assert.equal(fs.existsSync(path.join(w, ".git", "hooks")), false);
  const before = log.length;
  await assert.rejects(g.tools.git_run({ session_id, args: ["checkout", "--", "link/config"] }), /\.git/);
  await assert.rejects(g.tools.git_run({ session_id, args: ["add", "cfg"] }), /\.git/);
  assert.equal(log.length, before, "git never ran");
  await g.tools.git_session_write({ session_id, files: [{ path: "ok/x.txt", text: "x" }] });
  await g.tools.git_run({ session_id, args: ["add", "ok/x.txt"] });
  g.closeAll();
});
