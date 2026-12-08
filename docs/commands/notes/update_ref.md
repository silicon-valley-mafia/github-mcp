## When to use

Moving a branch or tag to a commit: fast-forward a branch, restore a deleted branch (`create_if_missing`), create a lightweight tag, or (with `force`) reset a branch - the reply tells you how to undo it.

## Example call

```json
// github
{ "tool": "update_ref", "arguments": { "owner": "your-name", "repo": "your-repo", "ref": "heads/release", "sha": "<40-char sha>" } }
```

## Example reply

```json
{ "updated": true, "ref": "refs/heads/release", "old_sha": "1111...", "new_sha": "2222...", "forced": false,
  "undo": { "tool": "update_ref", "ref": "heads/release", "sha": "1111...", "force": true, "expected_sha": "2222..." } }
```

Created: `{ "created": true, "ref": "refs/tags/v1.0", "new_sha": "..." }`; no change: `{ "updated": false, "note": "already at this commit" }`.

## Limits and refusals

- Fast-forward only unless `force: true` (destructive; the old commit stays reachable by its sha).
- `expected_sha`: the ref must exist and be exactly there, else nothing moves.
- A full 40-character sha is required.
- Moving a ref onto commits that change `.github/workflows` needs the workflow-write setting.

## Related

[`delete_branch`](delete_branch.md), [`create_branch`](create_branch.md), [`git_push`](git_push.md), [`undo_commit`](undo_commit.md)
