# Runner safety limits

When workflow writes are off, a release creating a new tag must pass the ref check. An existing tag does not move. The signature covers `.github/workflows` and `.github/actions`. If the target tree cannot be verified, retry after restoring read access. Merge the reviewed head directly instead of using `gh pr merge --auto`; refresh the PR if the head changed.

Search and folder patterns share a 20-second deadline per call in a separate thread. Simplify a pattern on timeout. Regex replacement output defaults to 32 MiB per result; set `REGEX_MAX_OUTPUT_BYTES` to a positive integer in bytes to change it. On `Regex replacement exceeds output limit`, narrow the replacement or raise that limit before retrying.

Use a real upload directory owned by the runner, not a symlink. POSIX directories are private (0700). Git timeouts stop the process group on POSIX. Local run_command resolves programs from the startup PATH and removes environment values matching runner secrets. Only allow trusted programs: these still have the runner user's filesystem access.
