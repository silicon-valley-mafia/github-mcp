# Combining access rules

In local mode a tool call must pass **every configured source**. A local file cannot unlock a tool the server refused. A server grant does not lift a machine's own file. The hosted admin page can preview an intersection; it does not switch hosted enforcement to these sources.

## Choose sources

Leave `MCP_RULE_SOURCES` unset to keep the existing behavior: no extra rules unless `MCP_RULES_FILE` is set, in which case [single-file mode](LOCAL.md#rules-from-a-local-file) applies. For multiple sources set a comma-separated list. Empty items, repeats, unknown names and leaving a configured file out of the list are errors. A configured source is never silently skipped.

| Local setting | What is checked |
|---|---|
| `file` | Machine file only; local edits apply on reload. |
| `repo` | Read-only private repository or checkout. |
| `admin` | Read-only HTTPS rules export for this installation. |
| `file,repo` | Both machine and repository limits. |
| `file,admin` | Both machine and admin limits. |
| `repo,admin` | Both remote policies. |
| `file,repo,admin` | All three, including any pending restrictions. |

- **file:** set `MCP_RULES_FILE` to a trusted local path. Directory watching and a 1-second content poll handle editor replacements. The file must be valid at start. Use `enabled:false` rather than deleting a row to block a connection.
- **repo:** set `MCP_RULES_REPO=owner/repo`, `MCP_RULES_REPO_TOKEN` (a dedicated read-only token) and optionally `MCP_RULES_REPO_PATH` (default `rules/rules.json`). The runner checks privacy and reads by repository ID. Alternatively, set `MCP_RULES_REPO_FILE` to a checked-out copy; this takes precedence and the runner does not update the checkout.
- **admin:** set `MCP_RULES_ADMIN_URL` to a trusted HTTPS endpoint returning the rules JSON below, and `MCP_RULES_ADMIN_TOKEN` to its read-only bearer key. Use a connection-scoped export, with `all` for limits that apply to every local caller. This is **not** the admin page URL, a login cookie or the preview API. A compatible export service is required; this preview does not install one. Without configuration the runner refuses to start.

Use a separate private `MCP_DATA_DIR` per runner and source configuration. Keep it and the rules files outside directories writable by tools. Never store secrets in a rules document, URL, label or note.

## File format

Both `github-mcp-rules/1` and `github-mcp-rules/2` load. Version 2 adds an optional `all` profile. Keep `schema`, `default_tier` and `connections` even when the map is empty. The [JSON schema](rules.schema.json) describes the fields; the runtime also checks for duplicate keys, credential-like text, consistency, the 256 KiB limit and at most 1024 connections. Only local documents accept `local` for stdio; HTTP uses the first 16 hex digits of the authenticated key's SHA-256. Do not copy the key itself.

```json
{
  "schema": "github-mcp-rules/2",
  "default_tier": "read-only",
  "all": { "deny_tools": ["run_command"], "calls_per_minute": 20 },
  "connections": {
    "local": { "tier": "read-write", "repos": ["example/project"] },
    "0123456789abcdef": { "enabled": false }
  }
}
```

This file disables one HTTP connection and blocks `run_command` even for the listed stdio row. Every connection has a ceiling of 20 calls per minute. A second source can lower that limit, not raise it. For the hosted preview remove the `local` row. Local profiles still reject non-default `listing`, `oauth_idle_days` and `full_app`.

### Intersection

The parser remembers which fields were explicit. A missing field and an explicit empty list are distinct. The first source specifying a field supplies the common value for sparse rows; each source then supplies its own explicit limits. The lowest default tier fills a missing tier. Each `all` cap is an additional check, not a replacement row. The runner also preserves individual source restrictions, including defaults, so adding a source cannot remove an existing refusal. For write access, give the connection a suitable tier in each source. Tool lists contain only tools visible under all checks. Repository, branch, path and API patterns are evaluated separately, not flattened into a new glob.

The earliest expiry and lowest non-null rate apply. Any disabled or read-only restriction wins. Denied paths are combined; only token names allowed by all checks remain. Source order selects the first refusal and preferences such as the label. Token pins apply in any order: `auto` is neutral, and a single distinct `user` or `reserve` pin applies even if it appears only in a later source. If both pins are present, the runner refuses the call with `token_conflict` and names the conflicting source. Calls admitted before a reload are not cancelled.

## Refresh and approve locally

The first successful pull establishes the local baseline. Verify the source before first use. Later pulls run at startup, every 30 minutes and on demand. With the same settings and data directory as the running server, request a refresh:

```sh
node runner/local.mjs --sync
```

The running process checks the request file every second. On systems with `SIGHUP`, sending that signal also requests a refresh. `server_info.rules` and `rules-status.json` show sources, digests, a count of connections with differences and pending approvals. The cache in `rules-cache/` contains private rule documents, not bearer credentials.

Local file edits apply directly. For `repo` and `admin`, a tightening applies as soon as the pull succeeds. When a change could widen access, the old and new documents must **both** allow the call until approval. Mixed edits therefore restrict immediately. Classification is conservative: a change can need review even when a different source still blocks the tool. Review the cached changes before using the exact 64-hex digest printed after `WIDENING waiting`:

```sh
node runner/local.mjs --approve-rules <digest>
```

The running server consumes `rules-approved.json`. An approval applies only to the matching pending set and source. Approve one source at a time and verify the status. Repeated pending changes retain their restrictions; review before reaching 16 cached versions. `MCP_RULES_WIDEN=apply` skips the hold for **future** remote changes; the default is `hold`. Removing a source can widen access and is an explicit operator decision.

If a pull fails or the document is invalid, the last good restrictions and pending holds remain in force across restarts. Without a usable cache, startup fails. Do not delete the cache to clear a pending approval. See [troubleshooting](TROUBLESHOOTING.md#combining-rule-sources).

## Hosted preview and machine limits

`RULES_PREVIEW=on` enables **Rule sources (preview)** on the authenticated admin page. Paste a repository document to compare current profiles, or POST `{ "document": "<JSON text>", "tool": "server_info", "arguments": {} }` to `/admin/api/rules_preview` with the normal admin session and CSRF header. The tool probe is optional. No call is executed. The preview does not persist rules, change enforcement, fetch a repository, create grants or write back. Live quotas and timed grants are not simulated. Leave the setting unset to omit the panel and route.

PC calls still pass server checks first. PC protocol v1 supplies no client key ID; use `all` and the default tier on the machine. For an Actions runner explicitly given `MCP_RULE_SOURCES=file` and `MCP_RULES_FILE`, the machine reads a fixed file on startup and checks authenticated, unwrapped tool calls against the forwarded connection ID. The hosted Worker still owns its listing and upstream policy. No workflow variables, hosted source writers or automatic write-back are installed here.
