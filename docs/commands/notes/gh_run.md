## When to use

Things the GitHub CLI does in one line that are awkward through the API: create a release with assets, set an Actions secret or variable, re-run / cancel a workflow run, enable a workflow, edit labels, check a ruleset, merge or review a pull request.

## Example call

```json
// github
{ "gh": { "owner": "your-name", "repo": "your-repo", "args": ["secret", "set", "API_KEY"] } }
```

with the value passed as `stdin_text` when calling `gh_run` directly:

```json
{ "tool": "gh_run", "arguments": { "owner": "your-name", "repo": "your-repo", "args": ["secret", "set", "API_KEY"], "stdin_text": "<value>" } }
```

## Example reply

```json
{ "exit_code": 0, "command": "gh secret set", "effect": "write", "repo": "your-name/your-repo", "stdout": "", "stderr": "Set Actions secret API_KEY for your-name/your-repo" }
```

## Limits and refusals

- Allowed groups / sub-commands only: release, secret, variable, workflow, run, cache, label, ruleset, repo (view/sync), pr, issue (see the tool description for the exact list); e.g. `gh pr create` is refused - use `create_pull_request`.
- No shell, no `-R/--repo` (the repository is always owner/repo), no org/user secrets, no URLs.
- Explicit `repo sync` sources (`--source`, `--source=`, `-s`) must match the requested owner/repo. Short options stand alone.
- Bodies, titles, notes and positional text allow `@mentions` and `a=@b`. File and field references remain blocked. Use `-f` or `--raw-field` for literal workflow inputs; `workflow run` rejects `-F` and `--field`.
- No runner paths. Where supported, use `-` with nonempty `stdin_text` for file inputs such as `--body-file` or `--notes-file`. Release assets must be exact relative names staged in `files`.
- The permission class comes from the sub-command (`list`/`view` = read, `delete` = destructive, others = write).
- `args` 2 to 60 strings. `secret set` needs the value in `stdin_text`.
- `files`: at most 50, 100 MB in all; each gives `text` or `content_base64`.
- One command runs at most 100 seconds; `stdout` / `stderr` are cut at 60,000 characters each.
- The `gh` child uses a private per-call `hosts.yml`, not token environment variables. The runner removes the file after the call. jq and template expressions cannot name `env` or `$ENV` as whole words.
- Output is scrubbed of secrets.
- A failed command (exit code other than 0 or 8) is an error reply (`isError: true`) with the same body plus `"failed": true`; exit 8 (`gh pr checks`: checks still pending) is not a failure.

## Related

[`github_api`](github_api.md), [`upload_release_asset`](upload_release_asset.md), [`actions_run_trigger`](actions_run_trigger.md), [`github`](github.md)
