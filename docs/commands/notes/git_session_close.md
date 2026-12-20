## When to use

When you are done with a git session - frees the runner's disk and session slot at once instead of after 15 idle minutes.

## Example call

```json
// github
{ "tool": "git_session_close", "arguments": { "session_id": "3f2a9c0d1e2b3c4d5e6f7a8b" } }
```

## Example reply

```json
{ "closed": true, "session_id": "3f2a9c0d1e2b3c4d5e6f7a8b" }
```

## Limits and refusals

- Unpushed commits are lost.
- If the runner remembers a closed or expired session, its opener gets `"closed": true, "already_gone": true` and a `note` saying why. Unknown IDs, including sessions from earlier runners, and sessions belonging to another connection all return the same “not found” error.
- Read class (it only deletes the temporary workspace).

## Related

[`git_session_open`](git_session_open.md), [`git_push`](git_push.md)
