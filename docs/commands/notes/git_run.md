## When to use

Running ONE git command in a session: commit, merge, rebase, cherry-pick, revert, tag, log, diff, LFS tracking, executable bits via `update-index --chmod`. Changes stay local until `git_push`.

## Example call

```json
// github
{ "tool": "git_run", "arguments": { "session_id": "3f2a9c0d1e2b3c4d5e6f7a8b", "args": ["merge", "--no-ff", "origin/feature", "-m", "Merge feature"] } }
```

## Example reply

```json
{ "session_id": "3f2a9c0d1e2b3c4d5e6f7a8b", "command": "git merge --no-ff origin/feature -m Merge feature", "exit_code": 0, "ok": true,
  "stdout": "Merge made by the ort strategy.\n 2 files changed, 10 insertions(+)", "stderr": "", "size_mb": 4.3 }
```

A failing git command is a normal reply with `ok: false` and git's message (e.g. a merge conflict) - fix with `git_session_write` and continue.

## Limits and refusals

- `args` without the leading `git`; only the allowed sub-commands (status, diff, log, show, add, rm, mv, commit, merge, rebase, cherry-pick, revert, tag, reset, restore, checkout, switch, branch, fetch, stash, ls-files, ls-tree, rev-parse, rev-list, blame, describe, shortlog, grep, apply, update-index, cat-file, merge-base, lfs, clean, notes, show-ref, for-each-ref, count-objects).
- `args`: 1 to 200 strings, each at most 4000 characters. `git lfs` only: track, untrack, ls-files, status, version, fetch. `git lfs env` and `git config` are refused. Fetch and LFS fetch accept sources only, not destination refspecs or refmaps. Nested `.git` paths, direct index entries and submodule overrides are refused.
- Refused options: `--exec`, `--upload-pack`, `--receive-pack`, `--git-dir`, `--work-tree`, `--global`, `--system`, `--file`, `--ext-diff`, `--textconv` and similar; `rebase -x`, `grep -O`. Paths outside the work tree (absolute, `~`, `..`) and URLs are refused. Hooks never run. No pushing here (that is `git_push`).
- One command runs at most 100 seconds; `stdout` / `stderr` are cut at 60,000 characters each; secrets are redacted.
- A session that grows over 2000 MB is deleted.

## Related

[`git_session_write`](git_session_write.md), [`git_push`](git_push.md), [`git_session_open`](git_session_open.md)
