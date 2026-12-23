# Changelog

## Deployment and rollback — extra credentials (#607)

Existing credentials remain readable and are not re-sealed during unrelated saves.
Only newly stored or replaced secrets (including renewed user tokens) use AES-GCM
entry and field binding. Workers older than #607 cannot open these new values:
roll forward with a compatible reader or re-enter affected credentials after rollback.
A later release may migrate legacy values after the rollback window closes.

## Newcomer documentation

Hosted setup now lives in [SETUP](docs/SETUP.md). [CONNECT](docs/CONNECT.md) covers client configuration. The [glossary](docs/GLOSSARY.md) and [costs and limits](docs/COSTS.md) explain the deployment choices.

## Historical documentation review

The following pages carried a **2026-12-12** review stamp. This records the earlier review, not a claim that later edits or any fork were tested on that date.

`README.md`, `docs/AGENT-INSTRUCTIONS.md`, `docs/AUTH.md`, `docs/CLIENTS.md`, `docs/COMMIT-SIGNING.md`, `docs/DESIGN.md`, `docs/HOSTING.md`, `docs/LOCAL.md`, `docs/OWNER-SETUP.md`, `docs/PERMISSIONS.md`, `docs/PROTOCOL.md`, `docs/QUICKSTART.md`, `docs/SETUP.md`, `docs/TROUBLESHOOTING.md`, `docs/USAGE.md`, and the five guides in `docs/platforms/`.

## Feature history

The links below point to current guidance. Versions identify earlier releases, not minimum requirements. Previous section anchors still work.

- [Token rules per repository](docs/ADMIN.md#token-rules-per-repository) — Worker 0.26.0 / runner 0.51.0
- [Internal actions](docs/ADMIN.md#internal-actions)
- [Chat apps: OAuth sign-in](docs/AUTH.md#chat-apps-oauth-sign-in)
- [Bot commit signing](docs/COMMIT-SIGNING.md#what-happens-now) — runner 0.57.0+
- [Extra GitHub tokens](docs/OWNER-SETUP.md#extra-github-tokens)
- [Connect App: other accounts' repositories without their PAT](docs/OWNER-SETUP.md#connect-app-other-accounts-repositories-without-their-pat)
- [Runner tunnel: Quick Tunnel or named tunnel](docs/OWNER-SETUP.md#runner-tunnel-quick-tunnel-or-named-tunnel)
- [Extra tools](docs/PERMISSIONS.md#extra-tools) — runner 0.4.0
- [Per-connection permissions](docs/PERMISSIONS.md#per-connection-permissions) — Worker 0.4.0
- [Audit log](docs/PERMISSIONS.md#audit-log) — runner 0.6.0
- [Rules tightened by the 2026-12-01 review](docs/PERMISSIONS.md#rules-tightened-by-the-2026-12-01-review) — Worker 0.5.1
- [A person confirms destructive calls](docs/PROTOCOL.md#a-person-confirms-destructive-calls) — Worker 0.36.0
- [Long reads as tasks](docs/PROTOCOL.md#long-reads-as-tasks) — Worker 0.37.0
- [Skills](docs/PROTOCOL.md#skills) — Worker 0.41.0
- [Files without the model](docs/PROTOCOL.md#files-without-the-model) — Worker 0.39.0
- [Uploading more — upload store limits](docs/USAGE.md#uploading-more--upload-store-limits) — runner 0.16.1 / Worker 0.7.6
- [Big files and measured upload speed](docs/USAGE.md#big-files-and-measured-upload-speed) — runner 0.21.0
- [Memory guard — no crash on big files](docs/USAGE.md#memory-guard--no-crash-on-big-files) — runner 0.17.0
- [Reserve token — more than 5,000 calls an hour](docs/USAGE.md#reserve-token--more-than-5000-calls-an-hour) — runner 0.18.0
- [Extra GitHub tokens — other accounts' repositories](docs/USAGE.md#extra-github-tokens--other-accounts-repositories) — runner 0.48.0 / Worker 0.17.0
- [Choosing the GitHub identity per call — `token`](docs/USAGE.md#choosing-the-github-identity-per-call--token) — runner 0.49.0
- [Long sessions — hand-over to a fresh runner](docs/USAGE.md#long-sessions--hand-over-to-a-fresh-runner) — runner 0.19.0 / Worker 0.7.7
- [Request size limit — one call at most 2 MB](docs/USAGE.md#request-size-limit--one-call-at-most-2-mb) — Worker 0.8.0 / runner 0.20.0
- [Extra tools](docs/USAGE.md#extra-tools) — runner 0.4.0
- [File tools](docs/USAGE.md#file-tools) — runner 0.5.0
- [Safe retries: `idempotency_key`](docs/USAGE.md#safe-retries-idempotency_key) — runner 0.8.0
- [When a call runs too long or ends unclearly](docs/USAGE.md#when-a-call-runs-too-long-or-ends-unclearly) — Worker 0.5.1 / runner 0.8.1
- [Actions housekeeping: `actions_cleanup`](docs/USAGE.md#actions-housekeeping-actions_cleanup) — runner 0.8.5
- [Earlier changes to writes and cleanup](docs/USAGE.md#earlier-changes-to-writes-and-cleanup) — runner 0.8.3 / 0.8.5
- [Reply budget](docs/USAGE.md#reply-budget) — runner 0.9.0
- [Auto-paging](docs/USAGE.md#auto-paging) — runner 0.9.2
- [Fewer fields per item](docs/USAGE.md#fewer-fields-per-item) — runner 0.9.3
- [Detail levels: `verbosity`](docs/USAGE.md#detail-levels-verbosity) — runner 0.9.4
- [`github_api` - any GitHub REST or GraphQL call](docs/USAGE.md#github_api---any-github-rest-or-graphql-call) — runner 0.10.0
- [Git sessions - real git on the server](docs/USAGE.md#git-sessions---real-git-on-the-server) — runner 0.11.0
- [GitHub CLI — `gh_run`](docs/USAGE.md#github-cli--gh_run) — runner 0.12.0
- [Waiting for CI — `wait_for_checks`](docs/USAGE.md#waiting-for-ci--wait_for_checks) — runner 0.23.0
- [Many pull requests in one call — `read_pull_requests`](docs/USAGE.md#many-pull-requests-in-one-call--read_pull_requests) — runner 0.24.0
- [What is this repository? — `repo_overview`](docs/USAGE.md#what-is-this-repository--repo_overview) — runner 0.25.0
- [Release assets — `upload_release_asset`](docs/USAGE.md#release-assets--upload_release_asset) — runner 0.27.0
- [Profile snapshots — versioned permissions](docs/USAGE.md#profile-snapshots--versioned-permissions) — Worker 0.7.1
- [Prefix listing — one `github` tool (default)](docs/USAGE.md#prefix-listing--one-github-tool--the-default) — Worker 0.7.0
- [Compact tool listing — `github_tools` / `github_call`](docs/USAGE.md#compact-tool-listing--github_tools--github_call) — Worker 0.5.8
- [Runner layout — one or two GitHub Actions runners](docs/USAGE.md#runner-layout--one-or-two-github-actions-runners) — Worker 0.6.0 / runner 0.13.0
