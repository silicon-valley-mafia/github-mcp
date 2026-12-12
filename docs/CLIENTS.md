# Connecting AI tools

> Last reviewed: 2026-12-12 (full re-check against the live system).

What this file is for: which chat apps, assistants and editors can use this server, and how to connect each one.
(It was written for backlog item TODO-6 #104, the client guide.)

Which chat apps, assistants and editors can use this server, and how. **Checked 2026-12-03 from each vendor's public
pages; these products change often.** A row marked "not tried live" has not yet been connected end to end by us.
Please update the date and the status when you try one.

## Two ways in

| | Hosted (Worker) | Local ([LOCAL.md](LOCAL.md)) |
|---|---|---|
| Address | `https://github-mcp.<your-account-subdomain>.workers.dev/mcp` | none: the client starts `node runner/local.mjs` |
| Transport | Streamable HTTP (port 443, public certificate) | stdio |
| Key | header `Authorization: Bearer <MCP_KEY>` ([AUTH.md](AUTH.md)) | your GitHub token in the client's `env` |
| Limits | Worker profiles: **a new key starts read-only** until you raise it on the admin page | the token's own rights + `ALLOWED_OWNERS` |
| Good for | web chat apps, phones, Copilot Studio | desktop apps and code editors |

Give **each client its own key** (`MCP_KEY` takes several keys, comma separated). Then the admin page and the audit log
show which tool did what, and one key can be removed without touching the others.

## The tools

| Client | Route | Login it accepts | Plan / region limits | Status |
|---|---|---|---|---|
| **Microsoft Copilot Studio** | hosted | API key -> Header `Authorization`, value `Bearer <key>` | Copilot Studio licence; M365 Copilot reaches MCP only through a Copilot Studio agent; consumer Copilot has no custom MCP | **in use** |
| **Mistral Le Chat** | hosted | none, HTTP Bearer / Basic, or OAuth 2.1 with DCR (picked automatically) | custom connectors on all plans including Free | not tried live; Bearer should work today |
| **Grok (xAI API)** | hosted | `tools: [{ type: "mcp", server_url, authorization }]` or custom headers | API account | not tried live; Bearer should work today |
| **Grok (grok.com)** | hosted | connector sign-in (OAuth) or headers | one source says paid plans only; **public addresses only** (localhost / private IPs refused) | not tried live |
| **Gemini CLI** | hosted or local | config file; remote with headers, or stdio | Google account | not tried live; both routes should work today |
| **Gemini app** (gemini.google.com) | hosted | custom app: MCP URL + DCR, or entered OAuth credentials | **US only, English**, personal Google account, 18+, activity history on | sign-in works with `OAUTH=on`; not tried live |
| **Gemini Enterprise** | hosted | admin-added data store; OAuth client id / secret or none | Streamable HTTP only (no SSE): fine, that is what we serve | sign-in works with `OAUTH=on`; not tried live |
| **Perplexity** | hosted | OAuth 2.0 (other options listed) | Pro / Max / Enterprise | sign-in works with `OAUTH=on`; not tried live |
| **Claude.ai** (web, phone) | hosted | OAuth with DCR or CIMD, or none; the static-header beta is limited to some organisations | Free = 1 custom connector | sign-in works with `OAUTH=on`; not tried live |
| **ChatGPT** (web, phone) | hosted | OAuth, none, or mixed | Plus / Pro / Business / Enterprise / Edu (Go not listed; check chatgpt.com -> Apps -> Create) | sign-in works with `OAUTH=on`; not tried live |
| **Claude Desktop** | local | token in `env` | works on Free | config in [LOCAL.md](LOCAL.md) |
| **VS Code + Copilot, Cursor, Windsurf, Zed, Cline, Continue, LM Studio** | local (or hosted with a header) | token in `env` / header | - | config in [LOCAL.md](LOCAL.md) |
| **Meta AI** | - | no custom MCP | - | not possible |

### Apps that only offer a sign-in button

Claude.ai, ChatGPT, the Gemini app, Gemini Enterprise, Perplexity and grok.com cannot store a fixed header. With the
repository variable `OAUTH=on` (then run "ops: apply Worker settings") the Worker is its own OAuth server
([AUTH.md](AUTH.md#chat-apps-oauth-sign-in-oauthon-todo-6-76-a1)):

1. In the app, add a custom connector / MCP server with the address `https://<worker>/mcp`. Leave client id and secret
   empty (the app registers itself), unless the app insists; then register once with `POST /oauth/register` and paste
   what it returns.
2. The app opens the approval page. Check the app name and the "sent back to" address, enter the **master password**
   (`ADMIN_MASTER_PASSWORD`) and press Approve.
3. The new connection is **read-only** until you raise it on the admin page (it shows as `OAuth: <app name>`).

The `GitHub` OAuth app cannot be used for this: GitHub has no DCR.

### Step by step per app (menus checked 2026-12-03; they move often)

Everywhere: the address is `https://<worker>/mcp`, the approval page needs the master password, the new connection
is read-only until you raise it on the admin page.

- **Claude (claude.ai, Desktop, phone; Free = 1 custom connector):** Connectors directory (claude.ai → Plugins /
  Customize → Connectors) → **Add** → **Add custom connector** → name + address → **Continue** → keep the settings
  marked **Detected** (Authentication "Sign in now") → **Add** → **Connect** → approve.
  - Dialog as of 2026-12-05: Sign-in method **OAuth** (Detected); OAuth client **Claude's OAuth client (CIMD)**
    (default) or **Automatic registration (DCR)** — both work with this server; not "Your own OAuth client". The `⋯`
    option "Sign in when needed" can stay unticked. If CIMD fails, remove the connector and add it again with DCR.
    (Older dialog wording: "Use Claude's published identity" = CIMD, "Register automatically" = DCR.)
  - Claude's own "Request headers" option (API key) is a beta for some organisations only; use the sign-in.
  - Claude cannot change a connector's sign-in settings later: remove it and add it again.
  - Turn it on per chat: **+** → Plugins / Connectors.
- **ChatGPT (web):** chatgpt.com/plugins → **Add** → **Create custom MCP server** → address, authentication **OAuth**
  → save → sign in → approve. Which plans may add custom servers changes often (see the table).
  Deep research and company knowledge use only two tools, `search` and `fetch` (GitHub search over the allowed
  owners + the full text of one repository / issue / pull request / file). They are not in the code's default list:
  add them to LISTED_TOOLS (admin page → Tools listed directly, or the repo variable; the live value on 2026-12-12
  already includes them), e.g.
  `delete_repository,update_repository,issue_dependencies,sub_issues,actions_cleanup,read_file_padded,search,fetch`.
- **Grok (grok.com):** grok.com/connectors → **New Connector** → **Custom** → address → sign in → approve.
- **Gemini app:** gemini.google.com → Settings → **Connected Apps** → **Custom apps** → address (DCR) → sign in →
  approve. Limits in the table (US, English, personal account).
- **Perplexity:** custom remote connector, OAuth → address → sign in → approve.

After connecting, ask the app to call `server_info`: it works on a read-only connection and shows the server is
reachable. Then decide on the admin page what that app may do.

## Per-client notes

- **Browser-based clients** (a page that calls `/mcp` from JavaScript, e.g. a browser MCP inspector): the Worker refuses a
  request whose `Origin` is not its own. Add the page's origin to the variable `MCP_ALLOWED_ORIGINS`. App connectors that
  call from their own servers (Copilot Studio, Le Chat, Claude, ChatGPT, Grok) send no Origin and need nothing.
- **Tool limits**: Copilot Studio takes at most 128 tools per agent. The default listing (`TOOL_LISTING=prefix`) is
  built from three parts (`worker/src/listing.js`): a fixed core of 17 tools (`PREFIX_CORE`), the extra tools named in
  the repo variable `LISTED_TOOLS`, and the `github` entry tool that reaches all the others. With the live
  `LISTED_TOOLS` of 2026-12-12 (4 extras: `actions_cleanup,read_file_padded,search,fetch`) that is 22 tools for a
  connection that may see them all; unset, `LISTED_TOOLS` adds 6 default extras (24 tools). It fits everywhere. In local mode the full official set is listed;
  narrow it with `REMOTE_TOOLSETS` if a client complains.
- **Timeouts**: the first call after a quiet period wakes the runner (about 1 minute). Clients with a short tool timeout
  may report a failure once; repeat the call, or call `wake_runner` first.
- **Grok, private addresses**: grok.com will not call `localhost`. Use the hosted Worker address, not a local server.

## How to add a row

1. Create a key for the client (admin page, or add to `MCP_KEY`), name it after the client.
2. Connect, call `server_info`, then one read (`list_files`) and, if the key is raised above read-only, one write in a
   scratch repository.
3. Write the result in the table above with the date: what you clicked, what worked, what did not.
