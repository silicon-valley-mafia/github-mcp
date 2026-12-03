# Authentication

Names and formats only. No secret values are ever stored in this repository.

## Client -> server: API key in a header

| Field | Value |
|---|---|
| Authentication | **API key** |
| Parameter type | **Header** |
| Header name | **`Authorization`** |
| Key value | **`Bearer <MCP_KEY>`** |

Why this mode:

- OAuth with Dynamic Client Registration does not work against GitHub (GitHub has no DCR; see github/github-mcp-server
  issue #1404). In Copilot Studio it fails with `GetDynamicClientRegistrationResultAsync failed ... missing required
  Authorization header`.
- A plain header works in every MCP client tested, including Copilot Studio ("API key -> Header"). The word `Bearer `
  must be part of the value, otherwise 401.
- The key is our own random key, not the GitHub token, so a key stored in a client gives no direct GitHub access and
  can be replaced without touching GitHub.

Not used: API key in the query string (ends up in URLs and logs), no auth (the URL is public). Apps that can only sign
in with OAuth use the Worker's own sign-in below.

## Chat apps: OAuth sign-in (`OAUTH=on`, TODO-6 #76 A1)

Claude (claude.ai, Desktop, phone; Free plan included), ChatGPT, the Gemini app, grok.com and Perplexity can only add a
remote MCP server through a **sign-in button**; they have no field for the header above. With the repository variable
**`OAUTH=on`** the Worker is its own small OAuth 2.1 server for `/mcp`. The header keeps working exactly as before.

**Switch on / off:** set the variable `OAUTH` to `on` (or delete it / set `off`), then run the workflow
"custom GitHub MCP - Worker settings". No redeploy. `/health` (with a key) shows `configured.oauth`.
Off = every OAuth address answers 404 and existing sign-ins stop working at once.

**Connecting an app:** give the app the server address `https://<worker>/mcp`. The app finds everything else itself:

1. its first call gets `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`;
2. it reads `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`;
3. it registers (`/oauth/register`, Dynamic Client Registration) or uses an https URL as its client id (Client ID
   Metadata Document);
4. your browser opens **the approval page** (`/oauth/authorize`): it names the app and where you will be sent back.
   Approving needs the **owner's master password** (secret `ADMIN_MASTER_PASSWORD`, the same as the admin page).
   5 wrong passwords lock approval for 15 minutes;
5. the app gets an access token (1 hour) and a refresh token (30 days, renewed on use).

**What a signed-in app may do:** every sign-in is its own **connection** with the **default permissions** (read-only
unless `DEFAULT_TIER` says otherwise). On the admin page it appears as `OAuth: <app name>`, where you can widen it,
narrow it or switch it off. Even with `PROFILES=off` a sign-in never gets more than read-only.

**Ending a sign-in:** switch the connection off on the admin page (at once), or the app's own "disconnect" (it calls
`/oauth/revoke`; the Worker stops accepting that sign-in's tokens). Changing `RUNNER_KEY` signs out every app.

**Old connections are tidied up:** a sign-in that was revoked, or not used for 30 days, can never come back (a new
sign-in always gets a new connection). Its `OAuth: <app name>` row disappears from the admin page: at once on revoke,
within about 6 hours (cron) when it expired. Rows you renamed (label no longer starting with `OAuth: `) are kept.
Permissions you raised belong to that one sign-in: if an app connects again, raise the new row again.

**Rules the Worker enforces:** PKCE with S256 (required); exact redirect addresses (http only to `localhost` /
`127.0.0.1` / `[::1]`, any port); codes valid 2 minutes and only once; access tokens only for this Worker's `/mcp`
(audience check); refresh tokens rotate (the previous one works 2 more minutes, for retries) and are stored only as a
hash; confidential clients (registered with `client_secret_post` / `client_secret_basic`) must send their secret.

**Cost:** registrations write nothing (the client id is signed, not stored). Each sign-in writes 2 KV entries, each
refresh 1, each revoke 1; the cleanup runs every 6 hours and writes 1 (its time stamp) plus 1 only when it removes something. KV free plan: 1,000 writes per day.

| Address | What |
|---|---|
| `/.well-known/oauth-protected-resource`, `.../mcp` | resource metadata (RFC 9728) |
| `/.well-known/oauth-authorization-server` | server metadata (RFC 8414) |
| `/oauth/register` | Dynamic Client Registration (RFC 7591) |
| `/oauth/authorize` | approval page (GET) and approval (POST) |
| `/oauth/token` | `authorization_code` + PKCE, `refresh_token` |
| `/oauth/revoke` | end a sign-in (RFC 7009) |

Why not sign in with GitHub itself: GitHub has no Dynamic Client Registration (github/github-mcp-server issue #1404),
and a GitHub OAuth app would bring per-user GitHub sign-in back. The Worker's own sign-in only decides **which app may
use this server**; the GitHub work is always done with `MCP_GH_PAT`, limited by the connection's permissions.

## Secrets (environment `custom-github-mcp` of your repository)

| Secret | What it is | Used by |
|---|---|---|
| `MCP_KEY` | one or more long random keys (comma or space separated, each 16+ chars) | Worker (checks clients); e2e test (first key) |
| `MCP_GH_PAT` | fine-grained GitHub token ([PERMISSIONS.md](PERMISSIONS.md)) | runner (all GitHub work); Worker (only to start the runner workflow) |
| `RUNNER_KEY` | long random key | Worker <-> runner |
| `CLOUDFLARE_API_TOKEN` | template "Edit Cloudflare Workers" | deploy, and looking up the Worker address |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account id | same |

## Flow

1. Client -> Worker: `Authorization: Bearer <MCP_KEY>`, checked in constant time against every key in `MCP_KEY`.
2. Worker -> runner (through the Quick Tunnel): the request body plus `X-Runner-Key` only. The client's key is not
   forwarded and the Worker never sends the GitHub token to the runner.
3. Runner: refuses anything without the right `X-Runner-Key`. It uses its own copy of `MCP_GH_PAT` for the official
   server (127.0.0.1 only), the hosted-server bridge and the custom tools.
4. Runner -> Worker (`/runner/register`, `/runner/unregister`): `X-Runner-Key`; the tunnel URL must be
   `https://<name>.trycloudflare.com`.
5. Worker -> GitHub: `MCP_GH_PAT` only for `workflow_dispatch` of `runner.yml` in the repository it was deployed from.

Rotating: change the secret and re-run "custom GitHub MCP - test and deploy Worker". For `MCP_KEY`, add the new key
next to the old one first, update the clients, then remove the old one.
