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

Not used: OAuth (no DCR; manual OAuth brings per-user sign-in back), API key in the query string (ends up in URLs and
logs), no auth (the URL is public).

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
