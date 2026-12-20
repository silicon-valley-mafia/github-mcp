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

With `extra_sources` also `sources` (read-only remotes `src1`, ...) and `sources_note` (how to fetch them).

## Limits and refusals

- Only the opening connection can use or close the session. With `PROFILES=off`, all clients sharing a key count as one connection. App token renewal within the same pool entry works automatically. Reopen after a connection or credential source change; unbound sessions cannot be adopted.
- At most 8 sessions at a time per runner (`GIT_MAX_SESSIONS`; `git_branch_transfer` uses a slot while it runs), 2000 MB each (`GIT_SESSION_MAX_MB`; a bigger session is deleted); deleted after 15 idle minutes (`GIT_SESSION_IDLE_MS`); lost when the runner stops or hands over. At the limit the error lists the open sessions and when they expire.
- The owner (and every `extra_sources` owner) must be allowed. `extra_sources`: at most 5, no repeats. A missing repository is refused (`not found (or the token cannot see it)`).
- History and file contents load on demand (partial clone); `depth` (1 to 100000) makes it shallower.
- Opening, writing and running git only touch the temporary workspace (read class); the write permission and branch rules are checked at `git_push`.

## Related

[`git_session_write`](git_session_write.md), [`git_run`](git_run.md), [`git_push`](git_push.md), [`git_session_close`](git_session_close.md), [`git_branch_transfer`](git_branch_transfer.md)
