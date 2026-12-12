## When to use

Reverting a bad commit safely with ONE new commit: files nobody touched since are put back, files changed since are skipped (never overwritten). History is not rewritten.

## Example call

```json
// github
{ "tool": "undo_commit", "arguments": { "owner": "your-name", "repo": "your-repo", "branch": "main", "commit": "a1b2c3d" } }
```

## Example reply

```json
{ "written": true, "commit": "<new sha>", "parent": "<old head>", "undo_of": "a1b2c3d4...", "branch": "main",
  "undone": [ { "path": "docs/a.md", "action": "restored" }, { "path": "docs/new.md", "action": "deleted" } ],
  "already_undone": [], "skipped": [ { "path": "README.md", "reason": "changed since the commit" } ], "attempts": 1,
  "note": "some files were changed since the commit and were NOT undone (see skipped)" }
```

Nothing to do: `{ "written": false, ..., "note": "nothing to undo: every file is already back as before the commit" }` (or `nothing can be undone: every changed file was changed again since (see skipped)`). Paths in `paths` that the commit did not touch are listed in `not_in_commit`.

`dry_run: true` writes nothing: the reply has `dry_run: true`, `written: false`, `head`, `summary`, `files` (per file: create / modify / delete with a diff for text) and a `plan` token, plus the same `undone` / `skipped` lists. Call again with the same arguments plus `plan` (and without `dry_run`) to write exactly that; if the branch moved meanwhile the call is refused - run `dry_run` again.

## Limits and refusals

- `commit`: a sha of 7-40 hex characters (`commit must be a commit sha (7-40 hex characters)`). `branch` default: the repository's default branch; the commit must be on it (`<sha7> is not on branch <b> (compare: ...); nothing written`).
- Merge commits are refused (`... is a merge commit ...; git sessions: git revert -m 1`), so is the first commit of a repository. Executable files, symlinks and submodules are skipped (use a git session and `git revert`).
- `paths` limits the undo to some files (1-300 paths). At most 300 restorable files per call; more: `pass paths or use git sessions (git revert)`. A repository tree too large for GitHub to list in one piece is refused.
- `message` default: `Undo <sha7>: <subject>`. `dry_run` and `plan` together are refused (`give dry_run (make a plan) OR plan (write it), not both`).
- Paths this server never writes (`.github/workflows`, `.git`) are listed in `skipped`; the rest is still undone.

## Related

[`git_run`](git_run.md) (`revert`), [`commit_files`](commit_files.md), [`update_ref`](update_ref.md)
