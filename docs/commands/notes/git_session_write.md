## When to use

Creating, changing or deleting files in a git session's work tree before committing with `git_run` - including setting or clearing the executable bit.

## Example call

```json
// github
{ "tool": "git_session_write", "arguments": { "session_id": "3f2a9c0d1e2b3c4d5e6f7a8b",
  "files": [ { "path": "scripts/run.sh", "text": "#!/bin/sh\necho hi\n", "executable": true }, { "path": "old.txt", "delete": true } ] } }
```

## Example reply

```json
{ "session_id": "3f2a9c0d1e2b3c4d5e6f7a8b", "written": 2, "size_mb": 4.2, "next": "git_run [\"add\",\"-A\"] then [\"commit\",\"-m\",\"...\"]" }
```

## Limits and refusals

- Nothing is committed or pushed yet (read class: only the temporary workspace changes; `git_push` is the write).
- Paths must stay inside the work tree (no `..`, no `.git/`).
- An unknown or expired `session_id` is refused - open a new session.

## Related

[`git_run`](git_run.md), [`git_session_open`](git_session_open.md)
