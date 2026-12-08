## When to use

Removing a finished feature / test branch. It reports where the branch pointed and the exact call to bring it back.

## Example call

```json
// github
{ "tool": "delete_branch", "arguments": { "owner": "your-name", "repo": "your-repo", "branch": "feature/old", "expected_sha": "<sha you checked>" } }
```

## Example reply

```json
{ "deleted": true, "branch": "feature/old", "was_at": "a1b2c3...",
  "restore": { "tool": "update_ref", "ref": "heads/feature/old", "sha": "a1b2c3...", "create_if_missing": true } }
```

Already gone: `{ "deleted": false, "branch": "feature/old", "reason": "branch not found" }`.

## Limits and refusals

- The default branch is refused.
- Atomic: if someone pushes between the check and the delete, nothing is deleted (`branch ... moved to <sha> while deleting`).
- Destructive class.

## Related

[`update_ref`](update_ref.md), [`create_branch`](create_branch.md), [`list_branches`](list_branches.md)
