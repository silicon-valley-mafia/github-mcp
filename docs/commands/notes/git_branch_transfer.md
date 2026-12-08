## When to use

Copying or moving a whole branch to another repository (or another branch name) in one call - e.g. moving work between a fork and the main repository, archiving a branch elsewhere, or publishing a private branch's files as one clean commit (`mode: "snapshot"`).

## Example call

```json
// github
{ "tool": "git_branch_transfer", "arguments": { "source_owner": "your-name", "source_repo": "private-lab", "source_branch": "feature/x",
  "owner": "your-name", "repo": "public-app", "branch": "feature/x", "mode": "history" } }
```

## Example reply

```json
{ "mode": "history",
  "source": { "owner": "your-name", "repo": "private-lab", "branch": "feature/x", "commit": "d4e5f6..." },
  "target": { "owner": "your-name", "repo": "public-app", "branch": "feature/x", "previous": null, "commit": "d4e5f6..." },
  "transferred": true, "verified": true, "commits_pushed": 3, "lfs_uploaded": 0, "source_deleted": false }
```

Nothing to do: `"transferred": false, "note": "the target branch is already at the source commit; nothing to do"`.

## Limits and refusals

- `history` (default) keeps the same SHAs, authors, dates, executable bits and merges; `snapshot` adds ONE commit with exactly the source tip's files.
- Never rewrites the target: a target with commits the source lacks is refused in history mode.
- `delete_source: true` (destructive) deletes the source branch only after the target is verified, never the source's default branch.
- Commits that change `.github/workflows` are refused. Git LFS files are carried over.

## Related

[`copy_path`](copy_path.md), [`git_session_open`](git_session_open.md), [`fork_repository`](fork_repository.md)
