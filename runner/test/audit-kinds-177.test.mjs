import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { errKindOf, ERR_KINDS } from "../audit.mjs";
import { makeGitSessions } from "../git-sessions.mjs";

// #177 (2026-12-12): real error texts from the audit log 2026-12-10..12 that were counted as "other". Each is a caller
// mistake or a known state the reply already explains, so the Usage page's "unexplained errors" stayed inflated.
const tool = (text) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text }] } });

test("#177: audit texts get a kind (not 'other')", () => {
  const cases = [
    ["patch_text failed: docs/a.md: edit 1: lines 109-134 do not hold the expected text; they are now: ...", "stale_head"],
    ["patch_text failed: edit 2: lines 999-999 outside the file (it has 10 lines); nothing written", "bad_args"],
    ["patch_text failed: docs/TODO.md: edit 1: regex matched 0 time(s), expected 1; nothing written", "no_match"],
    ["copy_path failed: from and to are the same (README.md); nothing written", "bad_args"],
    ["copy_path failed: delete_source works only inside one branch: the files are read from x", "bad_args"],
    ["commit_files failed: t/x.txt: delete cannot have content", "bad_args"],
    ["read_file_any_size failed: give lines or offset/length, not both", "bad_args"],
    ["read_file_any_size failed: lines 5-3: give 1-based lines with start <= end", "bad_args"],
    ["read_file_any_size failed: numbered only with lines", "bad_args"],
    ["upload_chunk failed: data_base64 is not valid base64", "bad_args"],
    ["append_text failed: text is empty; nothing written", "bad_args"],
    ["github_api failed: fields works with REST paths only; a GraphQL query already picks its fields.", "bad_args"],
    ["update_repository failed: bad topic(s) x: a topic is lowercase letters", "bad_args"],
    ["git_push failed: give owner and repo too (this session is owner a, repo b). Nothing was changed.", "bad_args"],
    ["append_text failed: t is a folder on main; writing a file there would replace the whole folder; nothing written", "conflict"],
    ["failed to create pull request: Validation Failed PullRequest (custom): No commits between main and main", "conflict"],
    ["gh run exit 1: run 48812154172 is still in progress; logs will be available when it is complete", "not_ready"],
    ["search_job_log failed: job 150081112406 is still in_progress: GitHub publishes a job's log only when the job finishes.", "not_ready"],
    ["search_job_log failed: job 149637556293 finished (failure) but GitHub has no log for it: logs expire", "not_found"],
    ["upload_release_asset failed: no release with tag v1 in o/r (create it first)", "not_found"],
    ["failed to merge pull request: PUT https://api.github.com/repos/o/r/pulls/1/merge: 500 []", "upstream"],
    ["commit_files failed: GitHub API 422: GitRPC::BadObjectState", "upstream"],
    ["git session abc is gone: its folder on the runner was removed; open a new one with git_session_open", "gone_session"],
  ];
  for (const [text, kind] of cases) assert.equal(errKindOf(tool(text)), kind, text);
  assert.ok(ERR_KINDS.some(([k]) => k === "not_ready"));
});

test("#177: a git session whose folder vanished says it is gone (was: spawn git ENOENT)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gs177-"));
  const ran = [];
  const exec = async (args, { cwd }) => {
    ran.push(args.join(" "));
    if (args.includes("clone")) { fs.mkdirSync(path.join(args[args.length - 1]), { recursive: true }); return { code: 0, stdout: "", stderr: "" }; }
    if (!fs.existsSync(cwd)) return { code: 127, stdout: "", stderr: "spawn git ENOENT" };
    return { code: 0, stdout: "main\n", stderr: "" };
  };
  const g = makeGitSessions({ token: "t0k3n-0000000", env: { ALLOWED_OWNERS: "me", PATH: process.env.PATH }, root, exec });
  const { session_id } = await g.tools.git_session_open({ owner: "me", repo: "r" });
  const dirs = fs.readdirSync(path.join(root)).filter((d) => !d.startsWith("."));
  for (const d of dirs) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  await assert.rejects(g.tools.git_push({ session_id, owner: "me", repo: "r", branch: "main" }), (e) => {
    assert.match(e.message, /is gone: its folder on the runner was removed/);
    assert.doesNotMatch(e.message, /ENOENT/);
    return true;
  });
  await assert.rejects(g.tools.git_run({ session_id, args: ["status"] }), /was deleted \(its folder on the runner was removed\)/, "second call: the session is dropped");
  g.closeAll();
  fs.rmSync(root, { recursive: true, force: true });
});
