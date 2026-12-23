## When to use

Anything the full-permission GitHub App (all repository, organization, account and enterprise permissions; owner
guide `FULL-PERMISSION-APP.md` in the config repo) can do that no other tool covers: org members and roles, custom
repository roles, rulesets, runners, secrets and variables at every level, Copilot settings, enterprise teams /
SCIM / billing, code-security configurations, private registries, campaigns ... about 1240 REST commands over 112
permissions, generated from GitHub's own permission list (`scripts/gen-full-app-catalog.mjs`). Each command has a
risk level 1-5 (1 harmless read, 2 sensitive read, 3 normal write, 4 destructive / security write, 5 critical /
account-wide; rules in `scripts/full-app-risk.json`). It runs with the App's installation token for the account the
command is about (owner / org / enterprise in the path, or `account`).

It is OFF until the owner switches it on (admin page -> App commands) AND gives the connection a level. Find first,
then run.

## Example call

```json
// find
{ "find": "custom repository role", "max_risk": 3 }
// run (path params fill the path; other params go to the query for GET / DELETE, else to the JSON body)
{ "command": "create-an-issue", "params": { "owner": "friend", "repo": "proj", "title": "Bug", "labels": ["bug"] } }
// a user- or app-level path: name the installation
{ "command": "render-a-markdown-document", "account": "friend", "body": { "text": "**hi**" } }
// see the request first
{ "command": "delete-a-repository", "params": { "owner": "friend", "repo": "old" }, "dry_run": true }
```

`{"action": "schema", "command": "..."}` gives the path parameters, risk, permissions and the GitHub docs link
(request fields); `{"action": "accounts"}` the approved installations.

## Example reply

```json
{ "command": "create-an-issue", "risk": 3, "app": "full-app", "account": "friend", "status": 201,
  "data": { "number": 42, "title": "Bug", "html_url": "https://github.com/friend/proj/issues/42" } }
```

## Limits and refusals

- Switched off for the server (admin page -> App commands) = hidden and refused for every connection, at once.
- Per connection (admin page): `off` (default), or the highest risk 1-5 plus optional `+pattern` (allow only
  these) / `-pattern` (never these): command names with `*`, `perm:<permission>`, `kind:R|O|U|E`, `cat:<category>`.
  At most 4 `*` characters per pattern, including consecutive ones. With `perm:` or `cat:` denies,
  GraphQL requires the exact `+graphql-query` or `+graphql-mutation` name; direct denies still win.
- Every call is also judged exactly like the equivalent `github_api` request: level (read-only / read-write /
  full), repository list, write branches, protected paths, workflow files and the code guard, API rules.
- Read-only connections get a token GitHub itself limits to reading.
- Only installations approved on the admin page are used; an account without one is refused with the list.
- A connection limited to listed repositories may run repository commands only (organization, enterprise, user
  and App-level commands are refused, reads too), and `accounts` shows only the installations on its own
  repository owners.
- The effect follows the HTTP method: every POST / PUT / PATCH / DELETE is a write (risk 3 or more), even when GitHub
  lists it under a "read" permission; only pure computations (`render-a-markdown-document`,
  `check-license-compliance-for-packages`) stay reads. Publishing CI results (check runs, commit statuses) is risk 4.
- A deny pattern also matches the short name of category-qualified commands (`-delete-*` catches
  `orgs/delete-attestations-by-id`); an allow pattern matches the full name only.
- **GraphQL**: `{action: "graphql", graphql, variables?, account?}` (or just `graphql`) runs GraphQL with the App's
  token - Discussions, Projects (v2), merge queues and other things REST lacks. Judged as `graphql-query` (risk 2,
  read) or `graphql-mutation` (risk 5, destructive: needs level 5, the full tier, workflow writes ON and no write-branch limit, because a mutation can write any file on any branch); kind `G` (kind:R / O / U / E patterns never match GraphQL; use `+kind:G` or `+graphql-query`); `-graphql-*` denies both; repo-limited connections are refused (a
  GraphQL call can't be tied to one repository), read-only connections may only query.
- **Commands that act as a user** (about 100: your emails, SSH / GPG keys, followers, starring, user codespaces ...):
  GitHub refuses an installation token there. They run with the token of a user signed in to the App (admin page ->
  GitHub Apps -> Signed-in users -> switch "user sign-in on" (off by default) -> Sign in a user; GitHub's device flow,
  needs "Enable Device Flow" on the App). While the switch is off they answer "no signed-in user".
  `account` picks the user when several are signed in; `{action: "accounts"}` lists `signed_in_users`. Never for
  repo-limited connections; read-only connections may only read.
- **Fields**: `{action: "schema", command}` also lists the command's query and body fields (name, type, required,
  allowed values) from GitHub's REST description (`scripts/gen-full-app-fields.mjs`); a dry run names
  `unknown_query_fields`, `unknown_body_fields` and `missing_required_body_fields` (hints only - the description can
  lag behind GitHub, so nothing is refused for it).
- **App-level commands** (kind `A`, 10 commands): the App itself, signed with its key - get the App, list / get
  installations and installation requests, suspend (risk 5) / unsuspend (risk 5) / delete (risk 5) an installation,
  webhook configuration and deliveries. No account needed; refused for repo-limited connections; `kind:A` patterns
  select them. Pending requests include accounts in `ALLOWED_OWNERS` or already approved for the App.
  Deliveries require an approved installation inside `ALLOWED_OWNERS`. Outside that list, approval
  succeeds with a warning: ordinary tools can use the installation, but App commands cannot target it.
- **Risk by arguments**: `update-a-repository` that changes only harmless fields (description, homepage, feature
  switches, merge options) is risk 3; renaming, visibility or archiving stays risk 5. `allow_forking` and
  `is_template` are risk 3 only for a verified public target, otherwise risk 5 (including private and internal).
  A preview can read public metadata; execution verifies visibility again. Template creation checks both owners.
- **Missing permissions**: `{action: "accounts"}` lists, per approved installation, the catalog permissions it does
  not have; a dry run shows `permissions_needed` and `installation_lacks`; when GitHub answers 403 / 404 the error
  names the permission the installation lacks.
- Path parameters with a hyphen (`{enterprise-team}`) are given as `params: {"enterprise-team": ...}`; `branch`,
  `ref`, `path`, `basehead` and `file_path` keep their slashes.
- About 100 account-level commands work only with a user access token (GitHub refuses installation tokens there):
  listed with `needs`, refused for now. Endpoints that need no permission at all (e.g. `GET /orgs/{org}`) are not
  in GitHub's permission list: use `github_api` for those.
- Tokens and credentials in replies (`token`, `access_token`, `refresh_token`, `password`, `temp_clone_token`, JIT runner configs, the leaked `secret` of a
  secret-scanning alert, `client_secret`, `pem`, `private_key`, `webhook_secret`) are hidden; `show_tokens: true`
  shows them only if the owner added the word `tokens` to this connection's App commands setting.
- `all_pages` follows at most 20 pages and also merges lists wrapped in an object (`{total_count, workflow_runs}`);
  when more pages are left the reply says `truncated: true` and `next`; an error on a later page keeps the pages
  already read (`stopped_by_error`).
- Binary replies (archives, artifacts, logs) are not returned as text: the reply gives `binary: {content_type,
  bytes}`. Binary sizes are reported even above 8,000,000 bytes. Text is cut at 8,000,000 bytes per
  response (`truncated: true`, `data.truncated_text` or `partial_page.truncated_text` after complete pages).
  Filtered App lists return only complete visible rows. A truncated success is not a reason to repeat a write.
  Each request has a 30-second timeout. Non-GET redirects are never followed; verify the new destination
  named in the error and retry there so policy is checked again.
- Removing a signed-in user or App deletes local credentials first. Revoking user tokens at GitHub is
  best effort and needs the App client secret. Delete App private keys separately in GitHub settings.
- Catalog source: `github/docs` commit `f05abc66006eb4d60dbf2fea0a7bc7b4a596bd8c`,
  `src/github-apps/data/ghec-2022-11-28/server-to-server-permissions.json`. The generated header records
  the SHA-256 of the input bytes. New permissions require explicit risk defaults before regeneration.

## Related

[`github_api`](github_api.md), [`gh_run`](gh_run.md), [`server_info`](server_info.md)
