## When to use

Work the file tools can't do: real merges / rebases / cherry-picks / reverts, annotated tags, executable bits, several commits in one push, Git LFS, or bringing in another repository (`extra_sources`). Opens a private temporary clone on the server; then `git_session_write` -> `git_run` -> `git_push` -> `git_session_close`.

## Example call

```json
// github
{ "tool": "git_session_open", "arguments": { "owner": "your-name", "repo": "your-repo", "ref": "dev" } }
```

## Example reply

```json
{ "session_id": "3f2a9c0d1e2b3c4d5e6f7a8b", "owner": "your-name", "repo": "your-repo", "branch": "dev", "head": "a1b2c3...", "size_mb": 4.2,
  "identity": { "name": "your-name", "email": "12345+your-name@users.noreply.github.com" }, "expires_after_idle_minutes": 15,
  "next": "git_session_write (edit files) -> git_run [\"add\",\"-A\"] / [\"commit\",\"-m\",\"...\"] -> git_push -> git_session_close" }
```

With `extra_sources` also `sources` (read-only remotes `src1`, ...) and how to fetch them.

## Limits and refusals

- At most 4 sessions at a time per runner, 2000 MB each; deleted after 15 idle minutes; lost when the runner stops or hands over.
- History and file contents load on demand (partial clone); `depth` makes it shallower.
- Opening, writing and running git only touch the temporary workspace (read class); the write permission and branch rules are checked at `git_push`.

## Related

[`git_session_write`](git_session_write.md), [`git_run`](git_run.md), [`git_push`](git_push.md), [`git_session_close`](git_session_close.md), [`git_branch_transfer`](git_branch_transfer.md)
