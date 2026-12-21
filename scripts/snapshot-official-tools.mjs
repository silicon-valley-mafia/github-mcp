#!/usr/bin/env node
// Refreshes docs/commands/official-tools.json: the snapshot of the OFFICIAL GitHub MCP tools this server serves
// (github-mcp-server binary + hosted-only tools). The per-command docs (scripts/gen-commands-doc.mjs) are built from it.
//
// The official list is only known to a running server, so the snapshot is taken from saved replies:
//   1. names:   call `github` {find: "a", limit: 200}            (every tool name contains an "a" or use several words)
//   2. schemas: call `github` {schema: [up to 20 names]} until every official name is covered; save each reply
//               (or save one `tools/list` result) as a file
//   3. run:     node scripts/snapshot-official-tools.mjs <saved reply files...>
//               node scripts/gen-commands-doc.mjs
// Accepted file shapes: {"tools":[...]}, a JSON-RPC {"result":{"tools":[...]}}, or a tool reply
// {"content":[{"type":"text","text":"...{\"tools\":[...]}"}]}. Tools of this server (runner + Worker) are skipped,
// the arguments every official tool gets from this server (verbosity, all_pages, max_items, idempotency_key) are
// stored once per tool as "wrappers", and the "[custom-github-mcp: ...]" note is cut from descriptions.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SNAPSHOT_PATH = path.join(ROOT, "docs", "commands", "official-tools.json");
export const WRAPPER_ARGS = ["all_pages", "idempotency_key", "keep_fields", "max_items", "page_offset", "verbosity"];

function toolsIn(value) {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value.tools)) return value.tools;
  if (value.result && Array.isArray(value.result.tools)) return value.result.tools;
  if (Array.isArray(value.content)) {
    const out = [];
    for (const c of value.content) {
      if (!c || typeof c.text !== "string") continue;
      const i = c.text.indexOf("{");
      if (i < 0) continue;
      try { out.push(...toolsIn(JSON.parse(c.text.slice(c.text.indexOf("\n{") >= 0 ? c.text.indexOf("\n{") + 1 : i)))); } catch { /* not JSON */ }
    }
    return out;
  }
  return [];
}

function stripSchema(p) {
  if (Array.isArray(p)) return p.map(stripSchema);
  if (!p || typeof p !== "object") return p;
  const o = {};
  for (const [k, v] of Object.entries(p)) if (k !== "x-mcp-header") o[k] = stripSchema(v);
  return o;
}

// One official tool -> its snapshot entry (stable key order, wrapper args folded).
export function slimTool(t) {
  const s = t.inputSchema || {};
  const props = s.properties || {};
  const a = t.annotations || {};
  const properties = {};
  for (const [k, v] of Object.entries(props)) if (!WRAPPER_ARGS.includes(k)) properties[k] = stripSchema(v);
  return {
    name: t.name,
    title: a.title || null,
    read_only: a.readOnlyHint === true,
    destructive: a.destructiveHint === true,
    wrappers: Object.keys(props).filter((k) => WRAPPER_ARGS.includes(k)).sort(),
    description: String(t.description || "").split(" [custom-github-mcp:")[0].trim(),
    required: Array.isArray(s.required) ? s.required.slice() : [],
    properties,
  };
}

export function buildSnapshot(tools, { skip = new Set(), date, source }) {
  const byName = new Map();
  for (const t of tools) if (t && t.name && t.inputSchema && !skip.has(t.name)) byName.set(t.name, slimTool(t));
  const list = [...byName.values()].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
  return { snapshot_date: date, source, count: list.length, tools: list };
}

// --merge (F8, 2026-12-11): keep the current snapshot and add / replace only the tools in the given replies - e.g. after
// turning on an optional official feature. Without --merge the list is rebuilt from scratch (full refresh).
export function mergeSnapshot(current, tools, { skip = new Set(), date }) {
  const byName = new Map((current && Array.isArray(current.tools) ? current.tools : []).map((t) => [t.name, t]));
  const added = [], replaced = [];
  for (const t of tools) {
    if (!t || !t.name || !t.inputSchema || skip.has(t.name)) continue;
    (byName.has(t.name) ? replaced : added).push(t.name);
    byName.set(t.name, slimTool(t));
  }
  const list = [...byName.values()].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
  return { snapshot: { snapshot_date: date, source: current && current.source, count: list.length, tools: list }, added, replaced };
}

// Names of this server's OWN tools (runner custom + extras, Worker entry tools): never part of the official snapshot.
export async function ownToolNames() {
  const { addExtraTools } = await import("../runner/server.mjs");
  const { CUSTOM_TOOLS } = await import("../runner/aggregator.mjs");
  const { GITHUB_TOOL, GITHUB_TOOLS_TOOL, GITHUB_CALL_TOOL } = await import("../worker/src/listing.js");
  addExtraTools();
  return new Set([...CUSTOM_TOOLS.map((t) => t.name), "wake_runner", GITHUB_TOOL.name, GITHUB_TOOLS_TOOL.name, GITHUB_CALL_TOOL.name]);
}

// Drift between the snapshot and the tools a live server lists: official tools GitHub added (not in the snapshot, not
// ours) and snapshot tools the live server no longer has. Sorted name lists.
export function officialDrift(snapshotNames, liveNames, own = new Set()) {
  const snap = new Set(snapshotNames), live = new Set(liveNames);
  return {
    added: [...live].filter((n) => !snap.has(n) && !own.has(n)).sort(),
    removed: [...snap].filter((n) => !live.has(n)).sort(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const merge = args.includes("--merge");
  const files = args.filter((a) => a !== "--merge");
  if (!files.length) { console.error("usage: node scripts/snapshot-official-tools.mjs [--merge] <saved reply files...>"); process.exit(2); }
  const skip = await ownToolNames();
  const all = [];
  for (const f of files) all.push(...toolsIn(JSON.parse(fs.readFileSync(f, "utf8"))));
  const runSh = fs.readFileSync(path.join(ROOT, "runner", "run.sh"), "utf8");
  const ver = (runSh.match(/^GMS_VER="([^"]+)"/m) || [])[1] || "unknown";
  if (merge) {
    const cur = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, "utf8"));
    const r = mergeSnapshot(cur, all, { skip, date: new Date().toISOString().slice(0, 10) });
    if (!r.added.length && !r.replaced.length) { console.error("--merge: no official tool with a schema in those files"); process.exit(1); }
    fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(r.snapshot, null, 1) + "\n");
    console.log(`merged into ${path.relative(ROOT, SNAPSHOT_PATH)}: added ${r.added.join(", ") || "-"}; replaced ${r.replaced.join(", ") || "-"}; ${r.snapshot.count} official tools`);
    process.exit(0);
  }
  const snap = buildSnapshot(all, {
    skip,
    date: new Date().toISOString().slice(0, 10),
    source: `github-mcp-server ${ver} (toolsets: all) + GitHub's hosted MCP server (hosted-only tools), as served through this server`,
  });
  fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
  fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(snap, null, 1) + "\n");
  console.log(`wrote ${path.relative(ROOT, SNAPSHOT_PATH)}: ${snap.count} official tools`);
}
