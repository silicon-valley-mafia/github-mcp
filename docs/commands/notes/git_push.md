## When to use

Publishing a session's commits (and tags) to a branch on GitHub - all commits of the session in one push.

## Example call

```json
// github
{ "tool": "git_push", "arguments": { "session_id": "3f2a9c0d1e2b3c4d5e6f7a8b", "owner": "your-name", "repo": "your-repo", "branch": "dev", "tags": ["v1.2"] } }
```

## Example reply

```json
{ "pushed": true, "owner": "your-name", "repo": "your-repo", "branch": "dev", "commit": "d4e5f6...", "tags": ["v1.2"],
  "lfs_uploaded": false, "forced": false, "report": "To github.com:your-name/your-repo.git\n   a1b2c3..d4e5f6  HEAD -> dev" }
```

## Limits and refusals

- `owner` / `repo` must be the session's repository; the branch rules of the connection apply.
- `branch` defaults to the branch checked out in the session (refused on a detached HEAD; then pass `branch`). A missing branch is created.
- `tags`: at most 50; each must exist in the session.
- Normal (fast-forward) pushes only; a rejected push (the branch moved) says to `git_run` fetch + merge/rebase and push again; `force_with_lease` needs full access AND the server variable `GIT_FORCE_PUSH=on`.
- With workflow writes off, an existing branch is checked against its verified remote target. For a new branch, workflow and guarded-code trees must match the default tip or its merge base with the proposed commit, just as for API ref creation. Other branch tips never qualify. If HEAD is absent, the runner tries the API default, then checks the full tree and history if no default can be verified. Tags also get a tree comparison, including merges.
- Git LFS objects are uploaded first.
- Nothing new to push (e.g. the commit wasn't made yet): `pushed: false`, `up_to_date: true` and a `note` - not an error. Always run `git_run commit` and `git_push` one after the other, never in the same parallel batch.

## Related

[`git_run`](git_run.md), [`git_session_close`](git_session_close.md), [`update_ref`](update_ref.md)
