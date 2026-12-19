# Combining access rules

Local rules normally intersect. When the page and a file explicitly disagree about the same connection, **the page row stays in force** until you choose otherwise. A local file cannot unlock a tool the server refused. A server grant does not lift a machine's own file. The hosted admin page can preview an intersection; it does not switch hosted enforcement to these sources.

## Choose sources

Leave `MCP_RULE_SOURCES` unset to keep the existing behavior: no extra rules unless `MCP_RULES_FILE` is set, in which case [single-file mode](LOCAL.md#rules-from-a-local-file) applies. For multiple sources set a comma-separated list. Empty items, repeats, unknown names and leaving a configured file out of the list are errors. A configured source is never silently skipped.

| Local setting | What is checked |
|---|---|
| `file` | Machine file only; local edits apply on reload. |
| `repo` | Read-only private repository or checkout. |
| `admin` | Read-only HTTPS rules export for this installation. |
| `file,repo` | Both machine and repository limits. |
| `file,admin` | Both machine and admin limits. |
| `repo,admin` | Page row by default on a conflict; otherwise both policies. |
| `file,repo,admin` | Resolve conflicting rows as below. Keep machine limits, `all` caps and pending restrictions. |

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

## When the page and a file disagree

A conflict requires an explicit row for the same connection ID in `admin` and `repo` or `file`, with different normalized access rights. A different label or reordered list alone does not count. The page row wins regardless of source order, even when the repository row is stricter. **Every `all` cap and the machine’s own local file remain hard limits**, even under a timed grant. Without `admin`, ordinary intersection is unchanged.

At startup and when conflicts change, `rules: CONFLICT` lists the IDs and fields on stderr. With audit enabled, look for `rules_conflict`. Check `server_info.rules.conflicts` or `rules-status.json`. Compare both versions, then run **one** command with the running server's source settings and data directory:

```sh
node runner/local.mjs --rules-follow local=file
node runner/local.mjs --rules-follow local=page
```

Replace `local` with the full 16-hex HTTP connection ID when applicable. **Follow file** selects the file side; if both files list the connection, both must allow the call. **Follow page** selects the admin row. Neither command changes the source documents. The running process checks requests every second and stores choices in `rules-follow.json` under `MCP_DATA_DIR`. A choice survives restart. Only approved rows determine whether a conflict exists. The choice clears when those rows agree or no longer overlap and no source approval is pending. An unapproved edit cannot reset the choice. A later disagreement starts with the page again.

A narrower choice takes effect on processing. If the choice could widen access, both versions apply while you review it. Use `node runner/local.mjs --approve-rules <digest>` with the exact pending digest. A changed proposal invalidates the old digest. Separate source-update holds may still apply. `MCP_RULES_WIDEN=apply` skips the normal approval hold.

With `RULES_PREVIEW=on`, the hosted preview shows a yellow warning with the two versions of each differing field. It **cannot save a choice** or change hosted enforcement.

### Intersection

After resolving conflicting rows, the remaining checks intersect. The parser remembers which fields were explicit. A missing field and an explicit empty list are distinct. The first source specifying a field supplies the common value for sparse rows; each source then supplies its own explicit limits. The lowest default tier fills a missing tier. Each `all` cap is an additional check, not a replacement row. The runner also preserves individual source restrictions, including defaults, except for the competing row excluded by the choice above. For write access, give the connection a suitable tier in each source. Tool lists contain only tools visible under all checks. Repository, branch, path and API patterns are evaluated separately, not flattened into a new glob.

The earliest expiry and lowest non-null rate apply. Any disabled or read-only restriction wins. Denied paths are combined; only token names allowed by all checks remain. Source order selects the first refusal and preferences such as the label. Among the active rows, token pins apply in any order: `auto` is neutral, and a single distinct `user` or `reserve` pin applies even if it appears only in a later source. If both pins are present, the runner refuses the call with `token_conflict` and names the conflicting source. Calls admitted before a reload are not cancelled.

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

## How hosted profile changes are saved

The Worker still reads and writes the same `profiles` KV document. One internal function (`policyTxn`) commits changes from initial key seeding, config import, reconnect offers, connection saves/resets/history loads, App commands, presets, code guard, Emergency stop, Resume, backup restore, OAuth sign-in, and OAuth cleanup (revoke or sweep). The save path adds no lock or retry. No setup or change to existing connections is required.

`PolicyBook` is an optional **comparison copy**, never the writer. With `POLICY_COPY=on` and the `POLICY_BOOK` binding, the Worker copies the exact KV text every 5 minutes and on request. Only changed copies advance the seed revision and timestamp. Identical seeds write no rows. The internal CAS commit counter, unlike seed, advances on every accepted commit. KV remains authoritative for every read and save, including Emergency stop. No rule migration or switch of writer takes place.

### Optional follow-along (off by default)

With both `POLICY_COPY=on` and `POLICY_FOLLOW=on` and a Book binding, each successful classic KV write queues its original document digest, exact new text and writer kind for background observation. Hashing and delivery start after the response is prepared and locks are released. Missed observations can be repaired from KV. Follow never publishes to KV, grants permissions or delays a save waiting for a Book reply. The mode remains `kv`. The comparison brackets the Book request with two KV reads and retries up to 3 attempts if the text changes; this is a snapshot, not permission to flip.

### Decisions for a later change of writer

Before changing writers, repair any gaps and require `seed_equal` to be yes on every check for 72 hours. A nonzero historical gap count alone is not a blocker. The writer is not switched by deployment. The staged backend stores the mode with the Book, compares the owner-supplied digest against both copies, and commits the exact serialized text and a pending publication pointer together. A normal uncontended write uses two Book requests and one KV write. Calls continue to read KV.

- S4-1: Verify Stop and Resume with automated fixtures only, never a live trial.
- S4-2: Once the Book is authoritative, an unreachable Book must refuse ordinary Save with “policy storage unavailable, nothing changed”. Stop and sign-ins must still work. Today a comparison outage does not block a KV save.
- S4-3: Only the owner may switch writers from the admin page after “All connections identical: yes”. No such switch exists in this release. For any future live probe, identify the sign-in by the exact name `e2e-oauth probe`, not a previous connection ID. Each sign-in creates a new ID.

The Worker tests compare the serialized write and SHA-256 digests of untouched rows, including older formats and unknown fields. A connection inheriting defaults has no stored row. These checks use fixtures, not live permissions. As before, saving a connection replaces that row; Stop targets enabled connections and Resume targets those recorded by Stop. The checks do not run on MCP calls.
