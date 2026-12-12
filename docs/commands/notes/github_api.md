## When to use

Any GitHub REST endpoint or GraphQL query that no other command covers - releases, webhooks, environments, branch protection, Actions variables, compare, commit statuses, merges - with this server's token and permission checks.

## Example call

```json
// github
{ "api": { "method": "GET", "path": "/repos/your-name/your-repo/releases", "query": { "per_page": 5 }, "verbosity": "minimal", "fields": ["tag_name", "published_at"] } }
```

GraphQL (add `"repo": "your-name/your-repo"`, or `owner` + `repo`, so the call uses that repository's token - without it the server takes the owner from `variables` `owner` + `name` / `repo` when that owner is allowed):

```json
{ "api": { "graphql": "query($o:String!,$r:String!){ repository(owner:$o,name:$r){ refs(refPrefix:\"refs/heads/\",first:5){ nodes{ name } } } }", "variables": { "o": "your-name", "r": "your-repo" } } }
```

## Example reply

```json
{ "status": 200, "method": "GET", "path": "/repos/your-name/your-repo/releases",
  "data": [ { "tag_name": "v1.0.0", "published_at": "2026-12-01T10:00:00Z" } ], "fields": ["tag_name", "published_at"] }
```

GraphQL: `{ "status": 200, "graphql": "query", "data": {...} }` (`"mutation"` for a mutation; a GraphQL error is an error reply). With `all_pages: true` also `_auto_paging: { pages, items, per_page, stopped, next_page }` (`stopped`: `max_items` or `max_pages`). When short-lived tokens were hidden: `tokens_hidden: <count>`.

## Limits and refusals

- Paths only (`/repos/...`); `/repos` and `/orgs` paths must belong to an allowed owner. Since Worker 0.35.1 two common slips are fixed before the permission check: a missing leading `/` (`repos/o/r/...`) and a full `https://api.github.com/...` link (as GitHub's own replies give in `url` / `jobs_url`). Other hosts stay refused.
- GET/HEAD and GraphQL queries = read; POST/PUT/PATCH = write; DELETE = destructive - the connection decides.
- GraphQL mutations only when the server variable `API_GRAPHQL_WRITES=on` (their target can't be checked).
- `all_pages` (GET only): whole pages, at most 20 pages; `max_items` default 1000, max 5000. A reply that is not a list ignores it (`note`).
- `fields` (REST only, dotted paths, at most 50 names) keeps only those keys; `verbosity: "lean" | "minimal"` slims big objects; unknown arguments are refused.
- Short-lived tokens in replies (`temp_clone_token`, `?token=` on raw download links) are hidden unless `show_tokens: true` (REST only).
- Calls that change `.github/workflows` are refused unless the connection may write workflows.

## Related

[`github`](github.md) (`api` mode), [`gh_run`](gh_run.md), [`upload_release_asset`](upload_release_asset.md)
