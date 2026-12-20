## When to use

Creating, changing or deleting files in a git session's work tree before committing with `git_run` - including setting or clearing the executable bit, and adding to the end of a file (`append: true`) without sending it whole.

## Example call

```json
// github
{ "tool": "git_session_write", "arguments": { "session_id": "3f2a9c0d1e2b3c4d5e6f7a8b",
  "files": [ { "path": "scripts/run.sh", "text": "#!/bin/sh\necho hi\n", "executable": true }, { "path": "old.txt", "delete": true },
             { "path": "logs/work.md", "text": "| 2026-12-12 | done |", "append": true } ] } }
```

## Example reply

```json
{ "session_id": "3f2a9c0d1e2b3c4d5e6f7a8b",
  "written": [ { "path": "scripts/run.sh", "bytes": 18, "executable": true }, { "path": "old.txt", "deleted": true },
               { "path": "logs/work.md", "bytes": 2048, "executable": false, "appended": true } ],
  "size_mb": 4.2, "next": "git_run [\"add\",\"-A\"] then [\"commit\",\"-m\",\"...\"]" }
```

## Limits and refusals

- Nothing is committed or pushed yet (read class: only the temporary workspace changes; `git_push` is the write).
- 1 to 500 files per call. Each gives one of `text`, `content_base64` or `delete: true`, or only `executable` (then the file must exist).
- `append: true` needs `text` or `content_base64`; it creates a missing file; with `text` a line break is added first if the file does not end with one.
- A file may be at most 100 MB (also after appending).
- Paths must stay inside the work tree (no `..`, no `.git` component at any depth, including case variants, trailing dots or spaces and `GIT~1`, no symbolic link leading out).
- An unknown or expired `session_id` is refused - open a new session.

## Related

[`git_run`](git_run.md), [`git_session_open`](git_session_open.md)
