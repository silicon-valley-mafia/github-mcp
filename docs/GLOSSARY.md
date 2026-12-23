# Glossary

Use these terms to distinguish the server's credentials from what an individual client can do.

| Term | Meaning |
|---|---|
| MCP | Model Context Protocol: how a client discovers and calls tools. |
| Hosted | The Cloudflare Worker and on-demand GitHub Actions runner in [SETUP](SETUP.md). |
| Worker | The HTTPS entry point. It checks credentials and permissions before forwarding calls. |
| KV | Cloudflare key-value storage. A namespace groups records such as profiles and settings. |
| Durable Object | A Cloudflare service that coordinates state, such as a lock shared across Worker instances. |
| Runner | The process that executes tools. In hosted mode it runs in an Actions job. |
| Slot | One of two places a hosted runner can register during replacement: default or `h`. A slot is not a permission level. |
| Handover | A new run registers in the other slot while the old one drains. Local uploads and git sessions do not move. |
| Tunnel | The route from the Worker to the runner. A Quick Tunnel is temporary; a named tunnel can use a Workers VPC service. |
| Connection | One client identity: a static client key or an OAuth sign-in. |
| Tier (level) | The connection's broad permission level: `read-only`, `read-write` or `full`. |
| Profile | Saved rules for a connection: tier, enabled state, repositories, tools, paths, limits and other restrictions. |
| Owner | In setup, the deployer. In `owner/repo` or `ALLOWED_OWNERS`, the GitHub user or organization that owns the repository. |
| PAT | A GitHub personal access token. The server uses it to access GitHub; it is not the client key. |
| GitHub App | An integration with its own permissions. An installation grants it access to an account's selected repositories. |
| Connect App | An optional GitHub App through which other accounts grant repository access, subject to admin approval. |
| Reserve | An alternative configured GitHub identity with a separate rate budget. It does not override the connection profile. |
| OAuth | A client signs in through an approval page instead of storing a fixed client key. |
| DCR / CIMD | Dynamic Client Registration creates a client record; a Client ID Metadata Document describes a client at a URL. |
| stdio / Streamable HTTP | Local clients can start a process and use its input/output streams. Hosted clients send MCP requests to an HTTPS endpoint. |
