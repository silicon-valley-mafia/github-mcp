// Detail levels for official / hosted tool replies (TODO-6 output shaping, research item #11).
// GitHub API objects are mostly links and repeated sub-objects: one pull request carries two full repository
// objects with ~50 *_url keys each. `verbosity` trims that noise from JSON replies (nothing is fetched again):
//   full    - unchanged (default, unless the variable DEFAULT_VERBOSITY says otherwise)
//   lean    - drop API link keys (*_url, url to api.github.com) but keep html_url / download_url /
//             browser_download_url; drop node_id, gravatar_id, _links; a nested user object -> its login;
//             a nested repository object -> its full_name (list items stay objects); reactions -> their total_count
//   minimal - lean + strings over 400 characters cut (marked) + null values and empty arrays/objects dropped
// Named `verbosity` (not `detail`): official tools such as get_commit already have their own `detail` argument.
// Advertised on read-only tools only (keeps tool schemas small); DEFAULT_VERBOSITY applies to every official /
// hosted call that does not pass it - useful for clients whose tool list cannot be refreshed. Non-JSON text,
// resources and errors are never touched. Runs after auto-paging and before the reply budget.
// keep_fields (G1, 2026-12-10): read-only official / hosted tools also take keep_fields - a list of key names (dotted
// paths allowed) to keep in every list item (or in the single object), the same rules as github_api `fields`
// (parseApiFields / projectReply, loaded lazily: github-api.mjs imports this module). Named keep_fields because some
// official tools have their own `fields` argument. Applied after verbosity; never on errors or non-JSON text.
export const LEVELS = ["full", "lean", "minimal"];
const KEEP_DESC = "Keep only these keys in each list item (or in the single object), dotted paths allowed, e.g. [\"number\",\"title\",\"user.login\"]; max 50. Cuts replies a lot";
export const KEEP_IGNORED = "keep_fields ignored: this reply has no JSON object or list to filter (content left unchanged)";
let apiMod = null;
const api = async () => (apiMod ||= await import("./github-api.mjs"));

export async function keepReply(reply, paths) {
  const r = reply && reply.result;
  if (!paths || !r || r.isError || !Array.isArray(r.content)) return reply;
  const { projectReply, missingFields } = await api();
  let changed = false;
  const notes = [];
  const content = r.content.map((c) => {
    if (!(c && c.type === "text" && typeof c.text === "string")) return c;
    const t = c.text.trim();
    if (!(t.startsWith("{") || t.startsWith("["))) return c;
    let v;
    try { v = JSON.parse(t); } catch { return c; }
    changed = true;
    const m = missingFields(v, paths);
    if (m) notes.push(`keep_fields: not found in this reply: ${m.missing.join(", ")} (keys here: ${m.available.join(", ")})`);
    return { ...c, text: JSON.stringify(projectReply(v, paths), null, 1) };
  });
  // Live 2026-12-10: get_file_contents + keep_fields came back unchanged with no hint - an ignored argument looks like
  // it worked. Say so in one extra text item (the original content is left exactly as it was).
  if (!changed) return { ...reply, result: { ...r, content: [...r.content, { type: "text", text: KEEP_IGNORED }] } };
  const res = { ...r, content: notes.length ? [...content, { type: "text", text: notes.join("\n") }] : content };
  if (r.structuredContent !== undefined) res.structuredContent = projectReply(r.structuredContent, paths);
  return { ...reply, result: res };
}
const KEEP_URLS = new Set(["html_url", "download_url", "browser_download_url"]);
const DROP_KEYS = new Set(["node_id", "gravatar_id", "_links"]);
const CUT = 400;

export function verbosityConfig(env = process.env) {
  const v = String(env.DEFAULT_VERBOSITY || "").trim().toLowerCase();
  return { defaultLevel: LEVELS.includes(v) ? v : "full" };
}

const isUser = (o) => typeof o.login === "string" && ("avatar_url" in o || "gravatar_id" in o || "site_admin" in o);
const isRepo = (o) => typeof o.full_name === "string" && "owner" in o && "private" in o;

export function slim(v, level, depth = 0, asProp = false) {
  if (level === "full" || depth > 40) return v;
  if (Array.isArray(v)) {
    const a = v.map((x) => slim(x, level, depth + 1, false));
    return level === "minimal" ? a.filter((x) => x !== undefined) : a;
  }
  if (typeof v === "string") {
    return level === "minimal" && v.length > CUT ? `${v.slice(0, CUT)}...[${v.length - CUT} more characters; verbosity "full" shows all]` : v;
  }
  if (!v || typeof v !== "object") return v;
  // Collapse only a user / repo that is a PROPERTY of another object (author, owner, head.repo...). List items stay
  // objects, so list_collaborators / search_users / list repos keep their per-item fields.
  if (asProp && isUser(v)) return v.login;
  if (asProp && isRepo(v)) return v.full_name;
  const o = {};
  for (const [k, x] of Object.entries(v)) {
    if (DROP_KEYS.has(k)) continue;
    if (k.endsWith("_url") && !KEEP_URLS.has(k)) continue;
    if (k === "url" && typeof x === "string" && /^https:\/\/api\.github\.com\//.test(x)) continue;
    if (k === "reactions" && x && typeof x === "object" && "total_count" in x) { o.reactions = x.total_count; continue; }
    if (k === '_auto_paging' || k === 'pageInfo') { out[k] = x; continue; }
    const y = slim(x, level, depth + 1, true);
    if (level === "minimal" && (y === null || (Array.isArray(y) && !y.length) || (y && typeof y === "object" && !Array.isArray(y) && !Object.keys(y).length))) continue;
    o[k] = y;
  }
  return o;
}

export function slimReply(reply, level) {
  if (level === "full") return reply;
  const r = reply && reply.result;
  if (!r || r.isError || !Array.isArray(r.content)) return reply;
  let changed = false;
  const content = r.content.map((c) => {
    if (!(c && c.type === "text" && typeof c.text === "string")) return c;
    const t = c.text.trim();
    if (!(t.startsWith("{") || t.startsWith("["))) return c;
    let v;
    try { v = JSON.parse(t); } catch { return c; }
    changed = true;
    return { ...c, text: JSON.stringify(slim(v, level), null, 1) };
  });
  if (!changed) return reply;
  const res = { ...r, content };
  if (r.structuredContent !== undefined) res.structuredContent = slim(r.structuredContent, level);
  return { ...reply, result: res };
}

const readOnly = (t) => !!(t && ((t.annotations && t.annotations.readOnlyHint === true) || /^(list|get|search)_/.test(t.name || "")));
export function augmentTool(t) {
  if (!readOnly(t) || !t.inputSchema || !t.inputSchema.properties || t.inputSchema.properties.verbosity) return t;
  return { ...t, inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties,
    verbosity: { type: "string", enum: LEVELS, description: "full (default) | lean: no API links, users -> login, repos -> full_name | minimal: lean + long text cut" },
    ...(t.inputSchema.properties.keep_fields ? {} : { keep_fields: { type: "array", items: { type: "string" }, description: KEEP_DESC } }),
  } } };
}

export function makeVerbosity(cfg = verbosityConfig()) {
  const stats = { slimmed: 0, refused: 0, kept: 0 };
  const onList = (r) => (r && r.result && Array.isArray(r.result.tools) ? { ...r, result: { ...r.result, tools: r.result.tools.map(augmentTool) } } : r);
  async function call(msg, send) {
    const p = msg.params || {};
    const a = p.arguments || {};
    let level = cfg.defaultLevel;
    let fwd = msg;
    if ("verbosity" in a) {
      const { verbosity, ...rest } = a;
      const v = String(verbosity || "").toLowerCase();
      if (!LEVELS.includes(v)) {
        stats.refused++;
        return { jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: `${p.name}: verbosity must be one of ${LEVELS.join(", ")}; nothing was read` }] } };
      }
      level = v;
      fwd = { ...msg, params: { ...p, arguments: rest } };
    }
    let paths = null;
    const fa = fwd.params.arguments || {};
    if ("keep_fields" in fa) {
      const { keep_fields, ...rest } = fa;
      try { paths = (await api()).parseApiFields(keep_fields); } catch (e) {
        stats.refused++;
        return { jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: `${p.name}: keep_${e.message}; nothing was read` }] } };
      }
      fwd = { ...fwd, params: { ...fwd.params, arguments: rest } };
    }
    const r = await send(fwd);
    let out = slimReply(r, level);
    if (out !== r) stats.slimmed++;
    if (paths) {
      const kept = await keepReply(out, paths);
      if (kept !== out) stats.kept++;
      out = kept;
    }
    return out;
  }
  return {
    config: cfg, stats: () => ({ ...cfg, ...stats }),
    official(inner) {
      return async (gmsUrl, token, body) => {
        if (body && body.method === "tools/list") return onList(await inner(gmsUrl, token, body));
        if (body && body.method === "tools/call") return call(body, (m) => inner(gmsUrl, token, m));
        return inner(gmsUrl, token, body);
      };
    },
    remote(remote) {
      if (!remote) return remote;
      return { ...remote, call: async (msg) => {
        if (msg && msg.method === "tools/list") return onList(await remote.call(msg));
        if (msg && msg.method === "tools/call") return call(msg, (m) => remote.call(m));
        return remote.call(msg);
      } };
    },
  };
}
