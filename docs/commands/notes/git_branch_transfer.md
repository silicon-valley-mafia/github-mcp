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
  "transferred": true, "verified": true, "commits_pushed": 3, "lfs_uploaded": false, "source_deleted": false }
```

Nothing to do: `"transferred": false, "note": "the target branch is already at the source commit; nothing to do"` (snapshot mode: `"the target branch already has exactly these files; nothing to do"`).

If the copy worked but deleting the source failed (it moved, or is protected): `"transferred": true, "source_deleted": false` and a `warning`.

## Limits and refusals

- Both modes use the `git_push` tree checks, including merge results. Only the verified default tip or its merge base with the outgoing commit can authorize inherited guarded files on a new branch.
- `history` (default) keeps the same SHAs, authors, dates, executable bits and merges; `snapshot` adds ONE commit with exactly the source tip's files.
- `source_owner` defaults to `owner`; `branch` defaults to `source_branch`. Both owners must be allowed. Source and target being the same branch is refused; a missing source branch is refused.
- Never rewrites the target: a target with commits the source lacks is refused in history mode.
- `delete_source: true` (destructive) deletes the source branch only after the target is verified, never the source's default branch.
- Commits that change `.github/workflows` are refused unless the connection may write workflows (admin page).
- Git LFS files are carried over (`lfs` default: automatic when the source's `.gitattributes` uses `filter=lfs`).
- `message` (snapshot mode only) 1 to 5000 characters; the default names the source.
- Uses one git session slot on the runner while it runs (limit 8 in all, shared with `git_session_open`). A target that moved during the push: refused - call again.

## Related

[`copy_path`](copy_path.md), [`git_session_open`](git_session_open.md), [`fork_repository`](fork_repository.md)
