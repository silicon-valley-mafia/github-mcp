# Runner safety limits

When workflow writes are off, a release creating a new tag must pass the ref check. An existing tag does not move. The signature covers `.github/workflows`, not `.github/actions`, matching direct writes. To protect local actions with the top-level code guard, include `.github` in the repository's guarded directories. This also protects other files in that directory.

If the target tree cannot be verified, retry after restoring read access. `gh pr merge` pins the checked head with `--match-head-commit`, including `--auto`. Refresh the PR if the head changed. Official merges use `expectedHeadSha` when advertised; otherwise the runner rechecks the head before forwarding, which is not an atomic pin.

Search and folder patterns share a 20-second matching deadline per call. Four worker threads serve queued jobs. Folder filters run as one batch. Simplify a pattern on timeout. Regex replacement growth defaults to 32 MiB above the input size; set `REGEX_MAX_OUTPUT_BYTES` to a positive integer in bytes to change it. On `Regex replacement exceeds output limit`, narrow the replacement or raise that limit before retrying.

The built-in upload directory must be a real directory owned by the runner (0700 on POSIX). Owner-configured `UPLOAD_DIR` or `MCP_SCRATCH_DIR` may use links and mounted volumes. Setup is best effort; check write access if uploads fail. Git timeouts stop the process group on POSIX. Local run_command resolves programs from the startup PATH and removes environment values matching runner secrets. Only allow trusted programs: these still have the runner user's filesystem access.
