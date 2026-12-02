// Compact tool listing (TODO-6 #93). Some clients cap how many tools they accept (Copilot Studio: 128) and every listed
// tool costs context. In "compact" mode tools/list shows a core set (<= 40 tools) plus two dispatchers:
//   github_tools  {query?, names?, limit?}  search the hidden tools / get their full input schemas (answered by the Worker)
//   github_call   {name, arguments}         run any tool by name (the Worker unwraps it into a normal tools/call, so the
//                                           connection's permissions, audit log and timeouts apply to the INNER tool)
// Nothing is removed: every tool stays callable by its own name too. "full" (default) lists everything.
// Mode: the connection's profile field "listing" (admin page) wins; else the setting / variable TOOL_LISTING.

export const LISTING_MODES = ["full", "compact"];
export const COMPACT_MAX = 40;

// The core set: our own tools that the official server lacks + the everyday official tools. Order = listing order.
export const DEFAULT_CORE = [
  // ours
  "server_info", "wake_runner", "read_file_any_size", "list_files", "grep_repo", "write_binary", "upload_chunk",
  "commit_files", "append_text", "patch_text", "copy_path", "update_ref", "delete_branch", "github_api",
  "git_session_open", "git_session_write", "git_run", "git_push", "git_session_close", "gh_run",
  // official, everyday
  "get_file_contents", "create_or_update_file", "push_files", "create_branch", "list_branches", "list_commits",
  "get_commit", "search_code", "create_pull_request", "pull_request_read", "update_pull_request", "merge_pull_request",
  "issue_read", "issue_write", "list_issues", "add_issue_comment",
];

export const GITHUB_TOOLS_TOOL = {
  name: "github_tools",
  description:
    "Find tools of this server that are not listed directly (compact listing). Give \"query\" (words, e.g. \"release\", " +
    "\"actions logs\", \"dependabot\") to search names and descriptions, or \"names\" to get the full input schemas. " +
    "Then run one with github_call {name, arguments}.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Words to look for in tool names and descriptions (all must match; empty = list all)" },
      names: { type: "array", items: { type: "string" }, maxItems: 20, description: "Exact tool names: return their full input schemas" },
      limit: { type: "integer", minimum: 1, maximum: 200, description: "Most results to return (default 50)" },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export const GITHUB_CALL_TOOL = {
  name: "github_call",
  description:
    "Run any tool of this server by name, including the ones not listed directly (find them and their arguments with " +
    "github_tools). Same permissions, limits and results as calling the tool itself.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Tool name, e.g. \"actions_list\"" },
      arguments: { type: "object", description: "The tool's own arguments" },
    },
    required: ["name"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
};

const DISPATCHERS = new Set([GITHUB_TOOLS_TOOL.name, GITHUB_CALL_TOOL.name]);

export function listingMode(env = {}, profile = null) {
  const p = profile && String(profile.listing || "").toLowerCase();
  if (LISTING_MODES.includes(p)) return p;
  const e = String(env.TOOL_LISTING || "").toLowerCase();
  return LISTING_MODES.includes(e) ? e : "full";
}

// visible = the tools this connection may see (already filtered and sorted). Returns the compact list.
export function compactList(visible, core = DEFAULT_CORE) {
  const want = new Set(core);
  const listed = visible.filter((t) => want.has(t.name) && !DISPATCHERS.has(t.name));
  const hidden = visible.filter((t) => !want.has(t.name) && !DISPATCHERS.has(t.name));
  const out = listed.slice(0, COMPACT_MAX - 2);
  if (hidden.length || listed.length > out.length) {
    const rest = [...listed.slice(out.length), ...hidden].map((t) => t.name).sort();
    out.push(GITHUB_TOOLS_TOOL, {
      ...GITHUB_CALL_TOOL,
      description: `${GITHUB_CALL_TOOL.description} Not listed (${rest.length}): ${rest.join(", ")}.`,
    });
  }
  return out;
}

// github_tools: search within `visible` (never shows a tool the connection can't see).
export function searchTools(visible, args = {}) {
  const pool = visible.filter((t) => !DISPATCHERS.has(t.name));
  const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
  if (Array.isArray(args.names) && args.names.length) {
    const want = args.names.slice(0, 20).map(String);
    const found = want.map((n) => pool.find((t) => t.name === n)).filter(Boolean);
    const missing = want.filter((n) => !pool.some((t) => t.name === n));
    return { tools: found.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })),
      ...(missing.length ? { not_found: missing, note: "not a tool of this server, or not allowed for this connection" } : {}) };
  }
  const words = String(args.query || "").toLowerCase().split(/[\s,]+/).filter(Boolean).slice(0, 10);
  const hits = pool.filter((t) => {
    const hay = `${t.name.replace(/_/g, " ")} ${t.name} ${t.description || ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  return {
    total: hits.length,
    tools: hits.slice(0, limit).map((t) => ({ name: t.name, description: String(t.description || "").slice(0, 300),
      read_only: !!(t.annotations && t.annotations.readOnlyHint) })),
    ...(hits.length > limit ? { note: `${hits.length - limit} more; narrow the query or raise limit` } : {}),
    next: "get full argument schemas with github_tools {names:[...]}, then run github_call {name, arguments}",
  };
}

// github_call -> the inner tools/call params, or { error }.
export function unwrapCall(params = {}) {
  const a = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
  const name = typeof a.name === "string" ? a.name.trim() : "";
  if (!name) return { error: "give \"name\" (the tool to run) and \"arguments\" (its arguments)" };
  if (DISPATCHERS.has(name)) return { error: `"${name}" can't be run through github_call; call it directly` };
  if (a.arguments !== undefined && (typeof a.arguments !== "object" || a.arguments === null || Array.isArray(a.arguments))) {
    return { error: "\"arguments\" must be an object" };
  }
  const inner = { ...params, name, arguments: a.arguments || {} };
  return { params: inner };
}
