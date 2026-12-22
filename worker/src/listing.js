// Tool listing (TODO-6 #93, reshaped by #102). Every listed tool costs the client context and some clients cap the
// count (Copilot Studio: 128). Three modes:
//   prefix  (DEFAULT, owner ruling 2026-12-02) - list ONLY a few mandatory tools + our own tools that do something the
//           generic channels can't (exact bytes, > 1 MiB, atomic multi-file commits, in-place edits, ...). Everything
//           generic - every official GitHub MCP tool, the REST/GraphQL API, the gh CLI, git sessions - goes through ONE
//           prefix tool:
//             github {tool, arguments}   run any tool by name
//             github {api: {...}}        = github_api (REST / GraphQL)
//             github {gh: {owner, repo, args:[...]}}  = gh_run (gh CLI)
//             github {find: "words"}     search the tools reachable this way
//             github {schema: ["name"]}  their full input schemas
//   compact - the #93 layout: a core of <= 40 tools + github_tools / github_call.
//   full    - every tool listed (old behaviour; escape hatch).
// The Worker unwraps github / github_call into a normal tools/call of the INNER tool before permissions, rate limits,
// the audit log, routing and forwarding, so rules and results are exactly those of the inner tool. Nothing is removed:
// every tool stays callable by its own name too, in every mode.
// Mode: the connection's profile field "listing" (admin page) wins; else the setting / variable TOOL_LISTING.

export const LISTING_MODES = ["prefix", "compact", "full"];
export const DEFAULT_MODE = "prefix";
export const COMPACT_MAX = 40;

// prefix mode: mandatory tools + our tools with a real advantage over the generic ones. Order = listing order.
export const PREFIX_CORE = [
  // mandatory
  "server_info", "wake_runner",
  // reads the generic tools can't do (exact bytes, > 1 MiB, whole trees, private-repo grep)
  "read_file_any_size", "read_blob", "list_files", "grep_repo", "download_folder",
  // writes the generic tools can't do (binary-exact, chunked, atomic multi-file, server-side edits, CAS refs)
  "write_binary", "upload_chunk", "commit_files", "append_text", "patch_text", "copy_path", "concat_parts",
  "update_ref", "delete_branch", "fetch_url",
];

// prefix mode, optional extras (owner 2026-12-02): our tools that work just as well through `github`, but are listed
// directly by DEFAULT so a client can ask for confirmation per tool. Which extras are listed is the runtime setting
// LISTED_TOOLS (repo variable of the same name; admin page "Tools listed directly"): "" / unset = these defaults,
// "none" = no extras, otherwise a comma list of tool names (any tool of the server may be named).
export const DEFAULT_LISTED = [
  "delete_repository", "update_repository", "issue_dependencies", "sub_issues", "actions_cleanup", "read_file_padded",
];
export const LISTED_MAX = 40;
export function parseListed(raw) {
  const x = String(raw ?? "").trim().toLowerCase();
  if (x === "") return { value: "", names: DEFAULT_LISTED.slice() };
  if (x === "none") return { value: "none", names: [] };
  const names = [...new Set(x.split(/[\s,]+/).filter(Boolean))];
  if (!names.length) return { value: "", names: DEFAULT_LISTED.slice() };
  if (names.length > LISTED_MAX || !names.every((n) => /^[a-z0-9_]{1,80}$/.test(n))) return { error: `LISTED_TOOLS: "", "none" or up to ${LISTED_MAX} tool names (a-z 0-9 _), comma separated` };
  return { value: names.join(","), names };
}
export function listedExtras(env = {}) {
  const p = parseListed(env.LISTED_TOOLS);
  return p.error ? DEFAULT_LISTED.slice() : p.names;
}

// compact mode (#93): our tools + the everyday official tools.
export const DEFAULT_CORE = [
  // ours
  "server_info", "wake_runner", "read_file_any_size", "list_files", "grep_repo", "write_binary", "upload_chunk",
  "commit_files", "append_text", "patch_text", "copy_path", "update_ref", "delete_branch", "github_api",
  "git_session_open", "git_session_write", "git_run", "git_push", "git_session_close", "git_branch_transfer", "gh_run",
  // official, everyday
  "get_file_contents", "create_or_update_file", "push_files", "create_branch", "list_branches", "list_commits",
  "get_commit", "search_code", "create_pull_request", "pull_request_read", "update_pull_request", "merge_pull_request",
  "issue_read", "issue_write", "list_issues", "add_issue_comment",
];

export const GITHUB_TOOL = {
  name: "github",
  description:
    "The one entry point for everything not listed here: every official GitHub MCP tool (issues, pull requests, " +
    "actions, releases, search, security, projects, ...), the GitHub REST/GraphQL API, the gh CLI and git sessions. " +
    "Give exactly ONE of: {tool, arguments} run a tool by name | {api: {...}} REST/GraphQL call (github_api " +
    "arguments, e.g. {method:\"GET\", path:\"/repos/o/r/releases\"}) | {gh: {owner, repo, args:[...]}} gh CLI " +
    "(gh_run arguments) | {find: \"words\"} search the tools | {schema: [\"name\"]} their full argument " +
    "schemas. Same permissions, limits, audit and results as calling the tool itself.",
  inputSchema: {
    type: "object",
    properties: {
      tool: { type: "string", description: "Tool to run, e.g. \"list_issues\", \"get_job_logs\", \"git_session_open\"" },
      arguments: { type: "object", description: "That tool's own arguments (with \"tool\" only)" },
      api: { type: "object", description: "github_api arguments: a REST or GraphQL call" },
      gh: { type: "object", description: "gh_run arguments: {owner, repo, args:[...]}" },
      find: { type: "string", description: "Words to look for in tool names and descriptions (all must match)" },
      schema: { type: "array", items: { type: "string" }, maxItems: 20, description: "Exact tool names: return their full input schemas" },
      limit: { type: "integer", minimum: 1, maximum: 200, description: "With find: most results (default 50)" },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
};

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

const DISPATCHERS = new Set([GITHUB_TOOL.name, GITHUB_TOOLS_TOOL.name, GITHUB_CALL_TOOL.name]);

export function listingMode(env = {}, profile = null) {
  const p = profile && String(profile.listing || "").toLowerCase();
  if (LISTING_MODES.includes(p)) return p;
  const e = String(env.TOOL_LISTING || "").toLowerCase();
  return LISTING_MODES.includes(e) ? e : DEFAULT_MODE;
}

// visible = the tools this connection may see (already filtered and sorted).
export function compactList(visible, core = DEFAULT_CORE) {
  const want = new Set(core);
  const listed = visible.filter((t) => want.has(t.name) && !DISPATCHERS.has(t.name));
  const hidden = visible.filter((t) => !want.has(t.name) && !DISPATCHERS.has(t.name));
  const out = listed.slice(0, COMPACT_MAX - 2);
  if (hidden.length || listed.length > out.length) {
    // Keep overflow and hidden tools interleaved in catalogue order.
    const shown = new Set(out);
    const rest = visible.filter(t=>!shown.has(t) && !DISPATCHERS.has(t.name)).map(t=>t.name);
    out.push(GITHUB_TOOLS_TOOL, {
      ...GITHUB_CALL_TOOL,
      description: `${GITHUB_CALL_TOOL.description} Not listed (${rest.length}): ${rest.join(", ")}.`,
    });
  }
  return out;
}

export function prefixList(visible, core = PREFIX_CORE) {
  const want = new Set(core);
  const listed = visible.filter((t) => want.has(t.name) && !DISPATCHERS.has(t.name));
  const hidden = visible.filter((t) => !want.has(t.name) && !DISPATCHERS.has(t.name));
  if (!hidden.length) return listed;
  const rest = hidden.map((t) => t.name);
  return [...listed, { ...GITHUB_TOOL, description: `${GITHUB_TOOL.description} Reachable tools (${rest.length}): ${rest.join(", ")}.` }];
}

export function listFor(mode, visible, env = {}) {
  if (mode === "prefix") return prefixList(visible, [...PREFIX_CORE, ...listedExtras(env)]);
  if (mode === "compact") return compactList(visible);
  return visible;
}

// github_tools / github {find|schema}: search within `visible` (never shows a tool the connection can't see).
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
  const query = String(args.query || '');
  if (query.length > 2048) return {error:'Search query exceeds 2048 characters; shorten the query.',tools:[]};
  const words = [...new Set(query.toLowerCase().split(/[\s,]+/).filter(Boolean))];
  const hits = pool.filter((t) => {
    const hay = `${t.name.replace(/_/g, " ")} ${t.name} ${t.description || ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  return {
    total: hits.length,
    tools: hits.slice(0, limit).map((t) => ({ name: t.name, description: String(t.description || "").slice(0, 300),
      read_only: !!(t.annotations && t.annotations.readOnlyHint) })),
    ...(hits.length > limit ? { note: `${hits.length - limit} more; narrow the query or raise limit` } : {}),
    next: "get full argument schemas with github {schema:[...]}, then run github {tool, arguments}",
  };
}

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

// github_call -> the inner tools/call params, or { error }.
export function unwrapCall(params = {}) {
  const a = isObj(params.arguments) ? params.arguments : {};
  const name = typeof a.name === "string" ? a.name.trim() : "";
  if (!name) return { error: "give \"name\" (the tool to run) and \"arguments\" (its arguments)" };
  if (DISPATCHERS.has(name)) return { error: `"${name}" can't be run through github_call; call it directly` };
  if (a.arguments !== undefined && !isObj(a.arguments)) return { error: "\"arguments\" must be an object" };
  return { params: { ...params, name, arguments: a.arguments || {} } };
}

// github (the prefix tool) -> the inner tools/call params, or { error }. find/schema become a github_tools call.
const PREFIX_KEYS = ["tool", "api", "gh", "find", "schema"];
export function unwrapPrefix(params = {}) {
  const a = isObj(params.arguments) ? params.arguments : {};
  const given = PREFIX_KEYS.filter((k) => a[k] !== undefined && a[k] !== null && a[k] !== "");
  if (given.length !== 1) {
    return { error: `give exactly one of tool / api / gh / find / schema (got ${given.length ? given.join(" + ") : "none"})` };
  }
  const k = given[0];
  if (a.arguments !== undefined && k !== "tool") return { error: "\"arguments\" goes with \"tool\" only" };
  if (a.limit !== undefined && k !== "find") return { error: "\"limit\" goes with \"find\" only" };
  const inner = (name, args) => ({ params: { ...params, name, arguments: args } });
  if (k === "find") {
    if (typeof a.find !== "string") return { error: "\"find\" must be a string" };
    return inner(GITHUB_TOOLS_TOOL.name, { query: a.find, ...(a.limit !== undefined ? { limit: a.limit } : {}) });
  }
  if (k === "schema") {
    if (!Array.isArray(a.schema) || !a.schema.length) return { error: "\"schema\" must be a non-empty list of tool names" };
    return inner(GITHUB_TOOLS_TOOL.name, { names: a.schema });
  }
  if (k === "api") {
    if (!isObj(a.api)) return { error: "\"api\" must be an object (the github_api arguments)" };
    return inner("github_api", a.api);
  }
  if (k === "gh") {
    if (!isObj(a.gh)) return { error: "\"gh\" must be an object (the gh_run arguments: {owner, repo, args:[...]})" };
    return inner("gh_run", a.gh);
  }
  const name = typeof a.tool === "string" ? a.tool.trim() : "";
  if (!name) return { error: "\"tool\" must be a tool name" };
  if (DISPATCHERS.has(name)) return { error: `"${name}" can't be run through github; call it directly` };
  if (a.arguments !== undefined && !isObj(a.arguments)) return { error: "\"arguments\" must be an object" };
  return inner(name, a.arguments || {});
}
