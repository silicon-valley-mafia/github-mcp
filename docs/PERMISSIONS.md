# GitHub token (`MCP_GH_PAT`) permissions

> Last reviewed: 2026-12-12 (full re-check against the live system).

**What this file is for:** which GitHub permissions the server token needs (sections A, B and the recommended set),
and the per-connection rules the Worker adds on top (levels, workflow writes, audit log).

Fine-grained personal access token (GitHub -> Settings -> Developer settings -> Personal access tokens ->
Fine-grained tokens). Resource owner: you (or your organization). Repository access: All repositories (simplest), or
Selected repositories that include **this repository** and every repository your agents use.
Sources: official README of github-mcp-server (classic scope per tool) and GitHub's REST docs (fine-grained permissions).

## A. What the official server needs (per toolset; all are on)

| Toolset (tools) | Classic scope (README) | Fine-grained permission |
|---|---|---|
| context, users | none / `read:org` | Metadata read (always on); teams only for organization members |
| repos | `repo` | Contents RW; Administration RW only for create / delete repository; Workflows RW only to change `.github/workflows/` files |
| issues, labels | `repo` | Issues RW |
| pull_requests | `repo` | Pull requests RW (+ Contents RW for update branch / merge) |
| actions | `repo` | Actions RW (trigger / re-run / cancel need write) |
| git | `repo` | Contents read |
| discussions | `repo` | Discussions RW |
| code_security, code_quality | `security_events` / `repo` | Code scanning alerts RW |
| dependabot | `security_events` | Dependabot alerts RW |
| secret_protection | `security_events` | Secret scanning alerts RW |
| security_advisories | `security_events` | Repository security advisories read (global advisories need none) |
| governance | `repo`, `admin:org` | Administration RW (repository rulesets); custom properties are organization-only |
| projects | `project` | Account permission Projects RW |
| gists | `gist` | Account permission Gists RW |
| stargazers | `repo` | Account permission Starring RW |
| copilot | `repo` | Issues + Pull requests RW, and a Copilot plan with the coding agent |
| orgs | `read:org` | none for public organizations |
| notifications | `notifications` | **not possible**: GitHub's notifications API accepts classic tokens only |

Tools whose permission is missing still appear (fine-grained tokens are not filtered) and fail with 403 when called.
Hosted-only tools (bridged) use the same token; Copilot Spaces need the Copilot Spaces permission for organization spaces.

## B. What this project needs on top

| Need | Permission |
|---|---|
| The Worker starts the runner (`workflow_dispatch` of `runner.yml`) | Actions RW on **this repository** |
| Our binary tools (git blobs / trees / commits / refs, raw read) | Contents RW on the target repositories (same as repos in A) |
| The end-to-end test | Contents RW on this repository (branch `e2e-test` only) |

Workflows RW is needed only if you let a connection write workflow files (admin page → *workflows*, below). With
every connection at the default (off), nothing this server does needs it.

## Recommended set

Repository: Metadata R, Contents RW, Issues RW, Pull requests RW, Actions RW, Discussions RW, Code scanning alerts RW,
Dependabot alerts RW, Secret scanning alerts RW, Repository security advisories R.
Account: Gists RW, Starring RW, Projects RW.
Optional (higher risk, your choice): Administration RW (create / delete repositories, rulesets), Workflows RW (agents
editing workflow files).

## Extra tools (runner 0.4.0)

- **Administration: Read and write** is now REQUIRED for `update_repository` and `delete_repository` (otherwise they return 403; all other tools still work).
- **Issues: Read and write** for `issue_dependencies` and `sub_issues`.
- **Contents: Read and write** for `read_blob`, `grep_repo`, `patch_text`, `delete_branch`, `update_ref`.
- **Workflows: Read and write** only if `update_ref` moves a branch to commits that change `.github/workflows/`.
- `ALLOWED_OWNERS` still limits every extra tool. Per-connection, per-tool permissions are built: see the next section.
- A reserve GitHub App or extra tokens (OWNER-SETUP.md) need the same permissions on the repositories they serve.

## Per-connection permissions (Worker 0.4.0) — TODO #76 Part B, now built

(Work item #76 = per-connection permissions. Built in Worker 0.4.0 and live today; the heading keeps its old wording
because other pages link to it.)

**Profile freshness.** A confirmed connection disable or Emergency stop takes effect immediately in the saving isolate and within **5 seconds** in other Worker isolates while AuthGuard responds. This does not cancel work already sent. The 5-second profile window does not slide on hits. A connection absent from the cached document forces a fresh KV read and guard check before the default tier can apply. Unknown connections are blocked during a stop. If AuthGuard fails or does not answer within 1.5 seconds at refresh, the Worker uses a fresh KV read for that call only, never a stale cached entry. The next call retries the guard. KV propagation can delay visibility beyond 5 seconds. An older revision than one already seen or required, or an invalid profile, returns HTTP 503 with “retry shortly”. This does not revoke a grant or require signing in again. The separate OAuth grant cache remains 5 seconds. The 30-second tool catalog contains metadata only: filtering, expiry and call authorization run for each caller.

The token above is what the **server** may do. On top of it, each client key (connection) gets its own limits,
enforced in the Worker **before** anything reaches the runner:

- Level: `read-only` (get/list/search/read tools), `read-write` (+ create/update/commit/append), `full`
  (+ delete, merge, force-move a ref, move or delete files). Every way to merge a pull request is `full`:
  `merge_pull_request`, `enable_pull_request_auto_merge`, `gh_run pr merge`, `github_api PUT .../pulls/N/merge`.
  So are repository settings that are hard to undo - making it public, archiving it, renaming it
  (`update_repository` or `github_api PATCH /repos/OWNER/REPO`); other settings stay `read-write`.
  Unknown tools count as writes. Some arguments raise the
  level of a call (e.g. `update_ref` with `force`, `commit_files` with a delete, `*_write` with method delete).
- Also: on/off, expiry, allowed / denied tools, repositories, write branches, protected paths, calls per minute,
  workflow writes (below).
- **Workflow writes** (`workflow_writes`): `off` (default), `on`, or a list (`*` wildcards) of repositories to
  include (`owner/repo`) and/or exclude (`!owner/repo`): `me/app, me/site-*` = only those; `on, !me/prod` = every
  repository except `me/prod`; `me/*, !me/prod` = every `me` repository except `me/prod`. An exclusion always wins. A
  workflow runs code with the repository's secrets, so writing `.github/workflows/` is a separate switch. When off,
  the Worker refuses any write that names a workflow path - our tools **and** the official ones through this server
  (`create_or_update_file`, `push_files`, `delete_file`, `github_api` contents) - with
  `PERMISSION_DENIED (workflow_not_allowed)`, and the runner refuses `git_push` / `git_branch_transfer` of commits that
  change one. When on (or the call's repository is included and not excluded) the Worker marks the call (`x-mcp-workflows: 1`, set only
  by the Worker, never taken from a client) and the runner's guards let it through. It never widens anything else:
  the level must still allow the write, and repositories, write branches and protected paths still apply. The
  server's token also needs **Workflows RW**, or GitHub refuses the write. Since runner 0.47.0 the runner also refuses,
  when off, a **merge** whose pull request / head changes `.github/workflows/` (official `merge_pull_request`,
  `github_api` `PUT .../pulls/N/merge` and `POST .../merges`; since 2026-12-11 also `gh_run` `pr merge` (with or
  without `--auto`; give the PR number) and the official `enable_pull_request_auto_merge`), a `gh_run` `repo sync` that
  would bring other workflow files from the parent repository, and **moving or creating a branch / tag** onto a commit
  whose workflow files are not already in the repository (`update_ref`, `github_api` `POST`/`PATCH .../git/refs`):
  allowed when the commit's `.github/workflows` tree equals the ref's old commit, the default branch, or their merge
  base. This check fails closed (if GitHub can't answer, the call is refused: try again); `server_info` →
  `workflow_merge_guard` counts it. Not covered: GraphQL mutations (off unless `API_GRAPHQL_WRITES=on`).
  Local mode always refuses workflow writes.
- `tools/list` only shows a connection the tools it may call, with `readOnlyHint` / `destructiveHint` annotations
  (ChatGPT treats tools without `readOnlyHint` as writes).
- Set them on the admin page or with the secret `PROFILES_CONFIG` — see [OWNER-SETUP.md](OWNER-SETUP.md) sections 4–5.
- Emergency off switch: repository variable `PROFILES=off`, then run **"ops: apply Worker settings"** (or redeploy).

## Audit log (runner 0.6.0)

With the secret `AUDIT_LOG_REPO` set, every tool call (allowed or refused) becomes one JSON line in that private
repo: time, connection id, tool, effect, decision, code, repo, branch, first path, outcome, duration — **never argument
values or file contents**. Needs **Contents: Read and write** on that repo for `MCP_GH_PAT` (or for the secret
`AUDIT_LOG_TOKEN` when the repo belongs to another account). The repo does not have to be in `ALLOWED_OWNERS`: its
name comes only from the owner's secret. Setup:
[OWNER-SETUP.md](OWNER-SETUP.md) section 2. Refusals that happen while the runner sleeps are sent with the next call (best effort).

Failed calls also carry `err`, one word saying why (refused, not_found, no_match, bad_args, rate_limit, no_access, ...).
For three kinds the line also keeps `msg`: `other` (no word fits; runner 0.58.0), `refused` (2026-12-10) and
`bad_args` (runner 0.59.0, 2026-12-12), so the Usage page can say which command or argument agents keep getting
wrong. `msg` is the first 120 characters of the error text after cleaning - anything in quotes becomes `…`,
secret-shaped strings become `[secret]`, long ids / SHAs / signatures become `[id]`, tags are dropped. Never for
`no_match` / ambiguous errors (they can quote file lines). `msg` goes to this private log only; the caller's reply is
unchanged.

A call that carries W3C trace context - `params._meta.traceparent` (MCP 2026-07-28) or the `traceparent` HTTP header,
`00-<32 hex trace id>-<16 hex span id>-<flags>` - gets `trace: "<32 hex trace id>"` on its audit line (allowed and
refused calls, remote and local mode), so the log can be joined with the client's own traces. Only the trace id is
kept; malformed or all-zero values are ignored.

## Rules tightened by the 2026-12-01 review (Worker 0.5.1)

- **Protected paths** are checked on every path-like argument: `path`, `target`, `files[].path`, `parts[]`, `items[].from` / `items[].to` (copy_path), and more. Paths are normalised first (`./x`, `/x`, `a//b` all count as the plain path), and `*` also covers line breaks.
- **Repos list** covers every repository a call touches: `owner/repo`, a copy source (`source_owner/source_repo`), and the name of a repository being created. Names containing `..` are refused.
- **Write branches** (when set): every branch field (`branch`, `ref`) must match; tools that write files to a branch must name the branch; `merge_pull_request` is refused (it writes to the PR's base branch).
- **Destructive** also covers `copy_path` with `delete_source` and any tool called with `method` / `action` starting with `delete` or `remove`.
- **Fail closed on odd values**: a list given as a string is read as a comma list (never silently dropped); `enabled: "false"` / `0` switch a connection off; an unreadable `expires_at` counts as expired. A switched-off or expired connection sees an empty tool list.
- **Existing keys** are seeded (full access, once) before the admin page or `PROFILES_CONFIG` touches profiles, so what the page shows is what is enforced.

## Policy store permissions

The writer switch uses the existing authenticated admin page, private SQLite Durable Object and KV binding. It needs no new GitHub token permissions. Only the owner should confirm a switch after the copies match. Deployment leaves KV as the default. Calls enforce the published KV text, not an unpublished change.
