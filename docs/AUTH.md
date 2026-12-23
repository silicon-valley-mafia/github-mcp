# Authentication

What this file is for: how clients prove who they are (API key header or OAuth sign-in), which secrets exist, and
which part uses which key. Names and formats only. No secret values are ever stored in this repository.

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

<a id="chat-apps-oauth-sign-in-oauthon-todo-6-76-a1"></a>
## Chat apps: OAuth sign-in

Claude (claude.ai, Desktop, phone; Free plan included), ChatGPT, the Gemini app, grok.com and Perplexity can only add a
remote MCP server through a **sign-in button**; they have no field for the header above. With the repository variable
**`OAUTH=on`** the Worker is its own small OAuth 2.1 server for `/mcp`. The header keeps working exactly as before.

**Switch on / off:** set the variable `OAUTH` to `on` (or delete it / set `off`), then run the workflow
"ops: apply Worker settings". No redeploy. `/health` (with the runner key) shows `configured.oauth`.
Off = every OAuth address answers 404 and existing sign-ins are refused when the handling Worker sees the updated setting. See [containment timing](INCIDENT.md#minute-12-contain).

**Connecting an app:** give the app the server address `https://<worker>/mcp`. The app finds everything else itself:

1. its first call gets `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`;
2. it reads `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`;
3. it registers (`/oauth/register`, Dynamic Client Registration) or uses an https URL as its client id (Client ID
   Metadata Document);
4. Your browser opens **the approval page** (`/oauth/authorize`). The app supplies its own name; the name is not verified. Check the entire return address, including the path and query, against the app you started from. Dynamically registered clients also show their registration time.
   Enter either the **owner's master password** (`ADMIN_MASTER_PASSWORD`) or the **current admin passcode** in the same field. The passcode works only while the admin page is enabled and unexpired. Approval is separate from admin login: even in `both` mode, either credential can approve a default-tier connection. Protect the runner key: its holder can enable the page and set a passcode. A rejected submission counts once and does not identify which credential failed.
   After 5 mistakes an address (IPv6 /64) is locked for the rest of the 15-minute window. At 50 failures across addresses, only an exact address among the last 20 distinct successful admin logins within 30 days can try. Other addresses receive HTTP 429 before password comparison. OAuth approval alone does not establish trust.

   Invalid client, callback, response type, PKCE or resource requests show a local HTTP 400 page. **Deny** needs no password and ends on a local HTTP 403 page. The app receives no `access_denied` callback and will time out unless you cancel the pending connection. Only approval can return a code. Browser navigation (`Sec-Fetch-Mode: navigate`) finishes on a no-store page that opens the validated callback, with a manual link if scripts are disabled. Non-navigation clients receive HTTP 302. The password form submits only to the same origin;
5. the app gets an access token (1 hour) and a refresh token that ends after the connection's **idle limit**
   (default **30 days** without use, renewed on use; see below).

**When the sign-in guard is unavailable:** code exchange, refresh and revocation return HTTP 503 (`temporarily_unavailable`) instead of using KV alone. Retry when the service recovers; a failed revoke does not confirm sign-out. Deployments without a guard binding still use KV. Changing admin requests that cannot obtain the state lock return HTTP 503; retry the save. Confirmed Emergency Stop waits only for the remainder of its 5-second budget before proceeding without the lock. Logging out, logging out everywhere and disabling the admin page with the runner key can also proceed without a lock token. The usual authentication checks still apply. Resume, session renewal and enabling the page still require the lock when configured.

**Idle limit (per connection).** Admin page → the `OAuth: <app>` row → *sign-in idle limit*: empty = **30 days**
(default), a number of days **1–3650**, or **off** (the sign-in never ends for inactivity; it still ends on revoke,
disconnect or a signing key change). Saving applies it to the live sign-in **at once**, counted from that moment;
the row shows *last used* and *ends if unused until*. Reset puts the row back to 30 days. Key connections (MCP_KEY)
have no idle limit - the box shows — for them. The separate *expires* column is an absolute end date for any
connection.

**What a signed-in app may do:** every sign-in is its own **connection** with the **default permissions** (read-only
unless `DEFAULT_TIER` says otherwise). On the admin page it appears as `OAuth: <app name>`, where you can widen it,
narrow it or switch it off. OAuth access to MCP and file endpoints requires profiles and `STATE`.
With `PROFILES=off` or no `STATE` binding the Worker refuses OAuth access (HTTP 403), rather than
substituting an unrestricted read-only profile. The rollback switch still works for owner API keys.

**Ending a sign-in:** disable the connection in Admin or disconnect it in the app (`/oauth/revoke`).
The revoking Worker invalidates its local grant entry. After revocation, disconnect or refresh-token reuse detection, another Worker may accept an existing access token for up to **5 seconds** plus KV propagation time. Revocation is not instantaneous across locations.
When a grant read fails the Worker refuses access and does not renew a stale positive cache entry.

**Authorization page limits.** GET `/oauth/authorize` allows 60 requests for unapproved clients per caller address (IPv6 /64) in a rolling 10 minutes, then returns 429. This light in-memory guard holds 2,048 address windows per guard instance; eviction or restart resets a window. Known approved URL and registered clients bypass this check without consuming slots. The guard keeps the latest 100 approved client digests for 30 days, including grant seeding and successful refresh. Metadata fetch and password limits remain independent. Basic credentials must contain a colon between client ID and secret; otherwise token and revoke return 401.

### URL client IDs

Use an HTTPS metadata URL with a DNS hostname, a path and port 443. IP literals, single-label hosts, localhost and names ending in `.localhost`, `.local` or `.internal` are refused. Redirects are not followed. Each fetch has a 5-second timeout and a 20,000-byte document limit. Successes and failures are cached for 5 minutes (200 entries per Worker instance).

Authorization and initial code exchange share a rolling 10-minute budget of 20 uncached fetches per address (IPv6 /64) and 200 globally for unknown URLs. HTTP 429 means wait before retrying. AuthGuard remembers up to 100 distinct owner-approved URL hashes for 30 days. Only successful password approval or an existing grant qualifies. Parsing a document, denying consent or entering an incorrect password never adds a URL. The upgrade ignores the old parse-only list, seeds from live grants in pages of 25, and renews entries on successful refresh without changing credentials or requiring another sign-in. Those URLs are exempt from both budgets, but each fetched document is still validated. Cache hits are free. Refresh and revocation use the stored grant and token checks without fetching metadata. Changing or withdrawing a metadata document does not end an existing grant. Disconnect it explicitly or let its idle period expire. Without AuthGuard the limits apply per Worker instance; an unavailable configured guard blocks new fetches. The caller sees `client metadata document could not be used` on failure. Admin events contain only a scrubbed category or HTTP status, at most 1 per address and 200 globally per 10 minutes.

### Automated sign-in checks

The `admin-browser` workflow runs `worker/test-browser/oauth-flow.mjs` in Chromium against both the Worker source and the deployment-style bundle. Two loopback origins simulate the Worker and callback. A synthetic metadata document and a dynamically registered client each exercise password approval, the HTTP 200 navigation script under CSP, callback code and state, PKCE exchange and refresh. The test uses fresh in-memory storage and generated credentials. Never disconnect or reauthenticate an existing connection to test a change.

### Optional Worker-only signing key

`SIGNING_KEY_MODE=runner_key` is the default. The runner also holds this key: use `separate` when signatures must protect against the runner. Both modes trim the selected signing root and require at least 16 characters after trimming. Separate mode compares trimmed values for independence. For keys without surrounding whitespace the default preserves the original signing bytes. Removing surrounding whitespace changes existing signatures; plan to reconnect clients. `RUNNER_KEY` still authenticates runner traffic and encrypts stored credentials without changing those bytes.

To switch, first provision `MCP_SIGNING_KEY` as an independent random Worker secret (at least 16 characters, different from `RUNNER_KEY`). Deploy once in default mode, then set the Actions variable `SIGNING_KEY_MODE=separate` and deploy again. Check the admin page for the active mode. The deploy workflow uploads the optional secret only when present and leaves a manually provisioned Worker binding alone. Never set the signing key on the runner.

**Switching modes signs every OAuth app out once.** Reconnect clients, repeat pending confirmations and request fresh file links. Separate mode also binds refresh hashes to the selected secret. Stored extra tokens, App keys, client secrets, device sign-in state and signed-in user credentials remain encrypted with `RUNNER_KEY` in both modes. Switching signing mode does not require re-entry or migration. Do not rotate `RUNNER_KEY` as part of this switch: it still protects stored credentials and authenticates the runner.

If the signing root is missing or too short, the separate secret equals the transport key, or the mode is invalid, signing is blocked. Check **Worker signing mode** on the classic admin page for the configuration error. Restore the correct secret rather than falling back to an old key; restoring a former root can make still-valid old credentials usable again.

When signing is blocked, `/mcp`, `/mcp/files/*` and `/oauth/*` return HTTP 503. Admin and the independently authenticated `/runner/tokens` route remain available. Deployment stops before Cloudflare changes if `RUNNER_KEY` has fewer than 16 characters after trimming or has leading or trailing whitespace.

**Authorization code exchange:** if `redirect_uri` was supplied at authorization, repeat that exact
registered URI at `/oauth/token`. Omitting it or changing it returns `invalid_grant`. Only a client
that used its sole registered URI implicitly may omit it at exchange too.

### Sessions, reconnects and permissions

One **sign-in** = one connection row = one set of permissions. A sign-in lasts as long as the app keeps using it.

**These do NOT end a sign-in** (the app keeps its row and its permissions):

| Event | Why nothing changes |
|---|---|
| new chat / conversation in the same app | the app reuses its saved sign-in |
| the hourly access-token expiry | the app renews it silently with its refresh token; every renewal restarts the idle-limit clock (30 days unless changed) |
| runner restart, hand-over, sleep | sign-ins live in the Worker (Cloudflare KV), not in the runner |
| Worker deploy / update | sessions survive if the active signing root is unchanged |
| `OAUTH` switched off, then on again within the idle limit (30 days unless changed) | apps are refused while it is off and work again afterwards |

**These END a sign-in** (the next connection is a **reconnect**: a new row with the default permissions):

1. you remove the connector in the app and add it again, or press the app's "disconnect" (the app calls `/oauth/revoke`);
2. the app is not used for the connection's **idle limit** - **30 days** unless changed on the admin page, never when
   it is **off** (its refresh token expires);
3. The active signing key changes (signs **every** app out).

**Old rows are tidied up:** the row of an ended sign-in can never be used again, so it disappears from the admin page -
at once on revoke, within about 6 hours (cron) when it expired. Rows you renamed (label no longer starting with
`OAuth: `) are kept.

**Restoring permissions after a reconnect (asks you first):** a reconnect always starts with the default permissions
(read-only). If an earlier sign-in of the **same app name** had permissions you changed, the new row on the admin page
shows a yellow **"Reconnected?"** box with those permissions and two buttons:

- **Restore these permissions** - copies them onto the new row (its label stays); asks for confirmation;
- **Dismiss** - stops offering them for this row; nothing changes.

Nothing is ever copied without that click. The app name is chosen by the app itself, so the box also shows where each
sign-in sent you back to (for example `claude.ai`) and warns in red when the two differ - check before restoring then.
The Worker remembers the last changed permissions of up to 50 app names. If the earlier sign-in is still listed (you
added the connector again without disconnecting), its current row is offered instead.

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
use this server**; the GitHub work is always done with the server's own tokens (`MCP_GH_PAT`, or the optional reserve
GitHub App / extra tokens, see [OWNER-SETUP.md](OWNER-SETUP.md)), limited by the connection's permissions.

## Secrets (environment `custom-github-mcp` of your repository)

| Secret | What it is | Used by |
|---|---|---|
| `MCP_KEY` | one or more long random keys (comma or space separated, each 16+ chars) | Worker (checks clients); e2e test (first key) |
| `MCP_GH_PAT` | fine-grained GitHub token ([PERMISSIONS.md](PERMISSIONS.md)) | runner (all GitHub work); Worker (only calls about its own repository: start workflows, read repo variables and workflow runs, list repositories for the admin page; see "Flow" step 5) |
| `RUNNER_KEY` | long random key | Worker <-> runner |
| `MCP_SIGNING_KEY` | optional independent random secret | Worker only; required in `separate` mode |
| `CLOUDFLARE_API_TOKEN` | template "Edit Cloudflare Workers" | deploy, and looking up the Worker address |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account id | same |

## Flow

1. Client -> Worker: `Authorization: Bearer <MCP_KEY>`, checked in constant time against every key in `MCP_KEY`.
2. Worker -> runner (through the named tunnel via the Workers VPC binding, or a Quick Tunnel; repository variable
   `RUNNER_TUNNEL`, see [DESIGN.md](DESIGN.md#tunnel)): the request body plus `X-Runner-Key` only. The client's key is not
   forwarded and the Worker never sends the GitHub token to the runner.
3. Runner: refuses anything without the right `X-Runner-Key`. It uses its own copy of `MCP_GH_PAT` for the official
   server (127.0.0.1 only), the hosted-server bridge and the custom tools.
4. Runner -> Worker (`/runner/register`, `/runner/unregister`): `X-Runner-Key`. A Quick Tunnel URL must be
   `https://<name>.trycloudflare.com`; a named-tunnel runner sends its run id instead, and the Worker tests the route
   through the VPC binding before it accepts it.
5. Worker -> GitHub: `MCP_GH_PAT`, only for the repository it was deployed from (`GH_REPO`), plus one repository list:
   - start workflows (`workflow_dispatch`): `runner.yml` on a wake-up or an admin-page hand-over; also, from the admin
     page and its timers, `admin-disable.yml` (auto-off), `profiles-snapshot.yml`, `profiles-backups.yml` and the live
     test suites (`e2e.yml`, `e2e-safety.yml`, `e2e-tools.yml`, `e2e-protocol.yml`);
   - read workflow runs (wake-up checks, the admin page's self-check) and read / write repository variables (an
     admin-page setting also writes its variable);
   - list the repositories the token can see, as suggestions on the admin page;
   - check an extra token added on the admin page (which account it belongs to).

Rotating: change the secret and re-run "ops: test + deploy Worker". For `MCP_KEY`, add the new key
next to the old one first, update the clients, then remove the old one.
