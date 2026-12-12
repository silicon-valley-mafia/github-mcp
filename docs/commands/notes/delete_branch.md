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

- The default branch is refused (make another branch the default first: `update_repository` `default_branch`).
- `expected_sha`: refused (nothing deleted) if the branch is at another commit.
- A missing repository (or one the token cannot see) is an error; a missing branch is not (`deleted: false`).
- Atomic: if someone pushes between the check and the delete, nothing is deleted (`branch ... moved to <sha> while deleting`).
- If someone else deleted it meanwhile: `deleted: false`, `reason: "deleted by someone else meanwhile"`, with `was_at` and `restore`.
- Destructive class.

## Related

[`update_ref`](update_ref.md), [`create_branch`](create_branch.md), [`list_branches`](list_branches.md)
