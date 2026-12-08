## When to use

Reverting a bad commit safely with ONE new commit: files nobody touched since are put back, files changed since are skipped (never overwritten). History is not rewritten.

## Example call

```json
// github
{ "tool": "undo_commit", "arguments": { "owner": "your-name", "repo": "your-repo", "branch": "main", "commit": "a1b2c3d", "dry_run": true } }
```

## Example reply

```json
{ "written": true, "commit": "<new sha>", "parent": "<old head>", "undo_of": "a1b2c3d4...", "branch": "main",
  "undone": [ { "path": "docs/a.md", "action": "restored" }, { "path": "docs/new.md", "action": "deleted" } ],
  "already_undone": [], "skipped": [ { "path": "README.md", "reason": "changed since the commit" } ], "attempts": 1,
  "note": "some files were changed since the commit and were NOT undone (see skipped)" }
```

Nothing to do: `{ "written": false, ..., "note": "nothing to undo: every file is already back as before the commit" }`. `dry_run` adds the diff and a `plan`.

## Limits and refusals

- Merge commits are refused; executable files, symlinks and submodules are skipped (use a git session and `git revert`).
- `paths` limits the undo to some files.
- Paths this server never writes (`.github/workflows`, `.git`) are listed in `skipped`; the rest is still undone.

## Related

[`git_run`](git_run.md) (`revert`), [`commit_files`](commit_files.md), [`update_ref`](update_ref.md)
