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

- `ref`: `heads/<branch>`, `tags/<tag>` (a leading `refs/` is accepted) or a plain branch name.
- Fast-forward only unless `force: true` (destructive; the old commit stays reachable by its sha). Not a fast-forward: `moving refs/<ref> from <old> to <new> is not a fast-forward; pass force: true to rewrite history`.
- A missing ref: `refs/<ref> does not exist (pass create_if_missing: true to create it)`. `expected_sha`: the ref must exist and be exactly there, else nothing moves (`refs/<ref> is at <sha>, not <expected>; nothing changed`); with `expected_sha`, `create_if_missing` is ignored.
- A full 40-character sha is required. The all-zero sha is refused (it would delete the ref; use `delete_branch`).
- Atomic: if someone else moves the ref in between, nothing changes and the error says where it is now.
- Moving a ref onto a commit whose `.github/workflows/` files differ from the ref's (and the default branch's) is refused while workflow files are off limits for the connection (owner: admin page -> workflows).

## Related

[`delete_branch`](delete_branch.md), [`create_branch`](create_branch.md), [`git_push`](git_push.md), [`undo_commit`](undo_commit.md)
