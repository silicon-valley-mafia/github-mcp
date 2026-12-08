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
- No `-c` config overrides, no aliases, no hooks, no pushing here (that is `git_push`).
- Output is capped; secrets are redacted.

## Related

[`git_session_write`](git_session_write.md), [`git_push`](git_push.md), [`git_session_open`](git_session_open.md)
