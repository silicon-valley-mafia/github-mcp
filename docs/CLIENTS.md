# Connecting AI tools (TODO-6 #104)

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
| **Gemini app** (gemini.google.com) | hosted | custom app: MCP URL + DCR, or entered OAuth credentials | **US only, English**, personal Google account, 18+, activity history on | needs OAuth (#76 A1) |
| **Gemini Enterprise** | hosted | admin-added data store; OAuth client id / secret or none | Streamable HTTP only (no SSE): fine, that is what we serve | needs OAuth (#76 A1) |
| **Perplexity** | hosted | OAuth 2.0 (other options listed) | Pro / Max / Enterprise | needs OAuth (#76 A1) |
| **Claude.ai** (web, phone) | hosted | OAuth with DCR or CIMD, or none; the static-header beta is limited to some organisations | Free = 1 custom connector | needs OAuth (#76 A1) |
| **ChatGPT** (web, phone) | hosted | OAuth, none, or mixed | Plus / Pro / Business / Enterprise / Edu (Go not listed; check chatgpt.com -> Apps -> Create) | needs OAuth (#76 A1) |
| **Claude Desktop** | local | token in `env` | works on Free | config in [LOCAL.md](LOCAL.md) |
| **VS Code + Copilot, Cursor, Windsurf, Zed, Cline, Continue, LM Studio** | local (or hosted with a header) | token in `env` / header | - | config in [LOCAL.md](LOCAL.md) |
| **Meta AI** | - | no custom MCP | - | not possible |

### What "needs OAuth" means

These apps only offer a sign-in button. They cannot store a fixed header. Until the Worker can act as its own OAuth
server (TODO-6 #76 A1: metadata + 401 challenge, PKCE, DCR and CIMD, an owner-passcode consent page, new connections
read-only), use them through a client from the other rows. The `GitHub` OAuth app cannot be used directly: GitHub has no
DCR ([AUTH.md](AUTH.md)).

## Per-client notes

- **Browser-based clients** (a page that calls `/mcp` from JavaScript, e.g. a browser MCP inspector): the Worker refuses a
  request whose `Origin` is not its own. Add the page's origin to the variable `MCP_ALLOWED_ORIGINS`. App connectors that
  call from their own servers (Copilot Studio, Le Chat, Claude, ChatGPT, Grok) send no Origin and need nothing.
- **Tool limits**: Copilot Studio takes at most 128 tools per agent. The default listing (`TOOL_LISTING=prefix`) shows
  22 tools, including the `github` entry tool that reaches all the others, so it fits everywhere. In local mode the full official set is listed;
  narrow it with `REMOTE_TOOLSETS` if a client complains.
- **Timeouts**: the first call after a quiet period wakes the runner (about 1 minute). Clients with a short tool timeout
  may report a failure once; repeat the call, or call `wake_runner` first.
- **Grok, private addresses**: grok.com will not call `localhost`. Use the hosted Worker address, not a local server.

## How to add a row

1. Create a key for the client (admin page, or add to `MCP_KEY`), name it after the client.
2. Connect, call `server_info`, then one read (`list_files`) and, if the key is raised above read-only, one write in a
   scratch repository.
3. Write the result in the table above with the date: what you clicked, what worked, what did not.
