# Connect a client to the hosted server

Use the HTTPS address from [hosted setup](SETUP.md#5-your-server-address), ending in `/mcp`. Replace `YOUR-WORKER.example` with the deployed hostname. Check the [connection profile](SETUP.md#6-check-access-before-sharing-a-key) first.

For header-based clients, give each client **one** entry from `MCP_KEY`, not the whole list. Never supply `RUNNER_KEY`, a GitHub PAT or the admin password as the MCP bearer. Keep actual credentials out of repositories, prompts and screenshots.

## Copilot Studio

In the agent, open **Tools → Add a tool → New tool → Model Context Protocol**. Use these fields:

```text
Server name: My GitHub tools
Server URL: https://YOUR-WORKER.example/mcp
Transport: Streamable HTTP
Authentication: API key
Parameter type: Header
Header name: Authorization
```

Choose **Create**, create the connection and put `Bearer <one-client-key>` in its private key field, including the space after `Bearer`. Add the connection to the agent. Ask it to call `server_info` with `{}`.

## VS Code

For native Copilot configuration, use **MCP: Add Server → Copilot Global** or edit `~/.copilot/mcp-config.json`. Supply `MY_MCP_KEY` in the environment of the host running Copilot. Merge this entry into any existing `mcpServers` object:

```json
{
  "mcpServers": {
    "my-github": {
      "type": "http",
      "url": "https://YOUR-WORKER.example/mcp",
      "headers": { "Authorization": "Bearer ${MY_MCP_KEY}" },
      "tools": ["*"]
    }
  }
}
```

The older, deprecated editor-managed **`.vscode/mcp.json`** format uses `servers` and a private prompt instead. Prefer the native configuration above for new Copilot setups. Do not mix the two formats.

```json
{
  "inputs": [
    { "id": "mcp-key", "type": "promptString", "description": "MCP client key", "password": true }
  ],
  "servers": {
    "my-github": {
      "type": "http",
      "url": "https://YOUR-WORKER.example/mcp",
      "headers": { "Authorization": "Bearer ${input:mcp-key}" }
    }
  }
}
```

Start the server connection, approve only the expected host and call `server_info` with `{}`. See the [VS Code configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) for configuration locations.

## Claude web and Desktop

**Before adding the connector:** the deployer must set the `ADMIN_MASTER_PASSWORD` secret in `custom-github-mcp` and run **ops: test + deploy Worker** to load it. Set the repository variable `OAUTH=on`, keep profiles enabled and run **ops: apply Worker settings**. The admin page itself need not stay on.

Open the **Connectors** page. In a chat, use **+ → Connectors → Manage connectors**. Follow [Claude's custom connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) for your plan:

- **Individual Pro or Max:** choose **+ Add → Add custom connector**.
- **Team or Enterprise:** an organization owner first opens **Organization settings → Connectors → Add → Custom → Web**. Members then select the added connector and choose **Connect**.

When adding the connector, paste the complete URL, choose **Continue**, check the name and select **OAuth**:

```text
Name: My GitHub tools
Remote MCP server URL: https://YOUR-WORKER.example/mcp
Authentication: OAuth (detected)
```

Choose **Connect**. The deployer checks the app and redirect address and approves on the trusted Worker page. Never give the user or agent the master password. After sign-in, call `server_info` with `{}`. See [OAuth](AUTH.md#chat-apps-oauth-sign-in) for registration and reconnects.

## Claude Code

For a trusted project, put this in `.mcp.json`. Provide `MY_MCP_KEY` privately in the environment that launches Claude Code; the file contains only a variable reference.

```json
{
  "mcpServers": {
    "my-github": {
      "type": "http",
      "url": "https://YOUR-WORKER.example/mcp",
      "headers": { "Authorization": "Bearer ${MY_MCP_KEY}" }
    }
  }
}
```

Approve the project server, check `/mcp` and call `server_info` with `{}`. This is a remote HTTP connection, not the [local stdio server](LOCAL.md).

## Generic MCP client

Use these connection fields in a client supporting custom headers:

```text
Transport: Streamable HTTP
URL: https://YOUR-WORKER.example/mcp
Authorization: Bearer <one-client-key>
```

If the client supplies the `Bearer` prefix, enter only the key. After initialization, call `server_info` with `{}`. For a sign-in-only client use the [OAuth instructions](CLIENTS.md#apps-that-only-offer-a-sign-in-button).

## Verify the connection

Look for `server: "custom-github-mcp"` and the expected runner commit. If the runner is waking, respect `RUNNER_STARTING` and its retry hint, then repeat the read. Try `list_files` on an allowed repository. A successful identity check does not imply write access. For 401 check authentication; for a policy refusal check the profile rather than widening the token. See [Troubleshooting](TROUBLESHOOTING.md#connecting).
