#!/usr/bin/env node
// Smoke check for a running self-hosted HTTP-mode server (docs/HOSTING.md) - the container CI job uses it, and you
// can point it at your own deployment:   SMOKE_KEY=<one MCP_KEY> node scripts/http-smoke.mjs https://mcp.example.com
// Read-only: initialize, tools/list and server_info only. Prints one line per check; exit 1 if any check fails.
// SMOKE_OWNER (optional): an owner name that must NOT appear on the public /health page.
import { pathToFileURL } from "node:url";

export async function smoke(base, key, { owner = "", fetchImpl = fetch } = {}) {
  const results = [];
  const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); };
  const url = String(base).replace(/\/+$/, "");
  const rpc = (method, params, id) => JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params });
  const post = (body, auth = true) => fetchImpl(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: "Bearer " + key } : {}) },
    body,
  });
  const json = async (r) => { try { return JSON.parse(await r.text()); } catch { return null; } };
  try {
    const h = await fetchImpl(`${url}/health`);
    const hb = await json(h);
    check("health 200", h.status === 200, `status ${h.status}`);
    check("health says local-http", hb && hb.mode === "local-http", hb ? `mode ${hb.mode}` : "not JSON");
    if (owner) check("health hides the owner", !JSON.stringify(hb || {}).includes(owner));

    let r = await post(rpc("tools/list", {}, 1), false);
    check("no key -> 401", r.status === 401, `status ${r.status}`);
    r = await fetchImpl(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer wrong-" + key }, body: rpc("tools/list", {}, 1) });
    check("wrong key -> 401", r.status === 401, `status ${r.status}`);

    r = await post(rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "http-smoke", version: "1" } }, 1));
    const init = await json(r);
    check("initialize", r.status === 200 && init && init.result && init.result.serverInfo, `status ${r.status}`);
    r = await post(rpc("notifications/initialized", {}));
    check("notification -> 202", r.status === 202, `status ${r.status}`);

    r = await post(rpc("tools/list", {}, 2));
    const list = await json(r);
    const names = (list && list.result && Array.isArray(list.result.tools)) ? list.result.tools.map((t) => t.name) : [];
    check("tools/list has server_info", names.includes("server_info"), `${names.length} tools`);

    r = await post(rpc("tools/call", { name: "server_info", arguments: {} }, 3));
    const sr = await json(r);
    let info = null;
    try { info = JSON.parse(sr.result.content[0].text); } catch {}
    check("server_info mode local + http on", info && info.mode === "local" && info.http && info.http.enabled === true,
      info ? `mode ${info.mode}` : `status ${r.status}`);
    check("server_info never shows the key", !JSON.stringify(sr || {}).includes(key));
  } catch (e) {
    check("reachable", false, String(e && e.message || e).slice(0, 200));
  }
  return { ok: results.length > 0 && results.every((x) => x.ok), results };
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const base = process.argv[2] || process.env.SMOKE_URL;
  const key = process.env.SMOKE_KEY || "";
  if (!base || key.length < 16) {
    console.error("usage: SMOKE_KEY=<an MCP_KEY, 16+ chars> [SMOKE_OWNER=name] node scripts/http-smoke.mjs <base url>");
    process.exit(2);
  }
  const { ok, results } = await smoke(base, key, { owner: process.env.SMOKE_OWNER || "" });
  for (const x of results) console.log(`${x.ok ? "PASS" : "FAIL"}  ${x.name}${x.detail ? `  (${x.detail})` : ""}`);
  console.log(ok ? `ALL ${results.length} PASS` : `${results.filter((x) => !x.ok).length} of ${results.length} FAILED`);
  process.exit(ok ? 0 : 1);
}
