# MCP protocol versions (dual-era)

The Worker (from 0.5.0) answers **both eras** of the MCP protocol on the same `/mcp` address. Nothing changes for
clients that use the classic handshake.

| Era | Versions | How a client talks | What the Worker does |
|-----|----------|--------------------|----------------------|
| Legacy | 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05 | `initialize` first, then calls | Same as before (Copilot Studio, ChatGPT, Claude today). |
| Modern | 2026-07-28 | No handshake. Every request carries `_meta` with `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`, plus the headers `MCP-Protocol-Version`, `Mcp-Method` and (for `tools/call`) `Mcp-Name` | Validates the request, answers `server/discover`, adds `resultType` and `serverInfo` to results, `ttlMs` / `cacheScope` to lists. |

A request is treated as modern when it is `server/discover`, carries the modern `_meta` version, or its
`MCP-Protocol-Version` header is not one of the legacy versions. `initialize` is always legacy.

## Modern requests

- `server/discover` → supported versions (`2026-07-28`), capabilities (`tools`), instructions, server identity;
  cacheable for 5 minutes (`cacheScope: public`). Answered by the Worker itself, so it works while the runner sleeps
  (it also starts the runner in the background, like `initialize`).
- `tools/list`, `resources/list`, `prompts/list` → `ttlMs: 60000`, `cacheScope: private` (the tool list depends on
  the connection's permission profile, so shared caches must not keep it).
- `tools/call` → forwarded to the runner exactly as before (permission profiles, audit, queue and idempotency all
  apply). The runner's reply (JSON or a stream) comes back as **one JSON object**; progress notifications are not
  passed on.

## Errors (all with HTTP status as the spec requires)

| HTTP | Code | When |
|------|------|------|
| 400 | -32602 | `_meta` protocol version or client capabilities missing |
| 400 | -32020 | A required header is missing, or a header does not match the body (`Mcp-Name` may be `=?base64?…?=`) |
| 400 | -32022 | Version not supported; `data.supported` lists every version this server speaks, `data.requested` echoes yours |
| 404 | -32601 | Method that does not exist in the modern era (`ping`, `logging/setLevel`, …) |

Not implemented (not needed by our tools yet): `subscriptions/listen`, multi round-trip `input_required` results,
the Tasks extension, `Mcp-Param-*` headers.

Spec: <https://modelcontextprotocol.io/specification/2026-07-28> (basic/versioning, basic/transports/streamable-http,
server/discover).
