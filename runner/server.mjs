// custom GitHub MCP - runner entry point (started by run.sh). Serves everything aggregator.mjs serves (official tools,
// hosted-only tools, our binary / large-file tools) plus the extra tools in extra-tools.mjs. aggregator.mjs is only
// imported here, so its own start-up block does not run.
import http from "node:http";
import { pathToFileURL } from "node:url";
import { CUSTOM_TOOLS, makeGh, makeRemote, makeTools, createHandler } from "./aggregator.mjs";
import { EXTRA_TOOLS, makeExtraTools } from "./extra-tools.mjs";
import { FILE_TOOLS, makeFileTools } from "./file-tools.mjs";

export const SERVER_VERSION = "0.5.0";

// Adds the extra tool definitions to the list createHandler offers (once; existing names win).
export function addExtraTools() {
  for (const t of [...EXTRA_TOOLS, ...FILE_TOOLS]) if (!CUSTOM_TOOLS.some((c) => c.name === t.name)) CUSTOM_TOOLS.push(t);
  return CUSTOM_TOOLS.map((t) => t.name);
}

export function buildHandler({ runnerKey, token, gmsUrl, remote, gh = makeGh(token) }) {
  addExtraTools();
  const tools = { ...makeTools({ gh }), ...makeExtraTools({ gh }), ...makeFileTools({ gh }) };
  return createHandler({ runnerKey, token, gmsUrl, tools, remote });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runnerKey = process.env.RUNNER_KEY;
  const token = process.env.MCP_GH_PAT;
  if (!runnerKey || runnerKey.length < 16 || !token) {
    console.error("RUNNER_KEY (>= 16 chars) and MCP_GH_PAT are required");
    process.exit(1);
  }
  const remote = process.env.REMOTE_MCP_URL === "off" ? null : makeRemote({ token });
  const h = buildHandler({ runnerKey, token, gmsUrl: process.env.GMS_URL || "http://127.0.0.1:8082/", remote });
  const port = Number(process.env.PORT || 8090);
  http.createServer((req, res) => { h.http(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch {} }); })
    .listen(port, "127.0.0.1", () => console.log(`custom GitHub MCP runner ${SERVER_VERSION} listening on 127.0.0.1:${port}`));
}
