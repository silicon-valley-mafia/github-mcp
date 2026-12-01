// `fields` projection for our own list tools (TODO-6 output shaping, research item #10).
// `fields: ["path","size"]` (array, or a comma string - some clients send arrays as text) keeps only those keys in
// every item of the tool's list; the rest of the reply (counts, paging, ref) is untouched. `path` is always kept so
// items stay identifiable. Unknown names are refused up front with the allowed list (nothing is read).
// Runs before the reply budget, so a projected list also fits many more items per reply.
export const FIELD_SPECS = {
  list_files: { list: "files", fields: ["path", "type", "size", "git_blob_sha", "mime", "over_1mib"] },
  grep_repo: { list: "matches", fields: ["path", "line", "text", "before", "after"] },
};

export function parseFields(raw, spec, tool) {
  if (raw === undefined || raw === null || raw === "") return null;
  const list = Array.isArray(raw) ? raw : String(raw).split(",");
  const names = [...new Set(list.map((s) => String(s).trim()).filter(Boolean))];
  if (!names.length) return null;
  const bad = names.filter((n) => !spec.fields.includes(n));
  if (bad.length) throw new Error(`${tool}: unknown field(s) ${bad.join(", ")}; allowed: ${spec.fields.join(", ")}`);
  return new Set(["path", ...names]);
}

export function project(out, spec, keep) {
  if (!keep || !out || !Array.isArray(out[spec.list])) return out;
  const items = out[spec.list].map((it) => {
    const o = {};
    for (const k of Object.keys(it)) if (keep.has(k)) o[k] = it[k];
    return o;
  });
  return { ...out, [spec.list]: items, fields: [...keep] };
}

// Tool definitions: adds the `fields` argument (a copy; replaced in place in the served list).
export function addFieldSchemas(customTools) {
  for (let i = 0; i < customTools.length; i++) {
    const t = customTools[i];
    const spec = FIELD_SPECS[t.name];
    if (!spec || !t.inputSchema || !t.inputSchema.properties || t.inputSchema.properties.fields) continue;
    customTools[i] = {
      ...t,
      inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties,
        fields: { type: "array", items: { type: "string", enum: spec.fields },
          description: `Only these keys per item (path is always kept): ${spec.fields.join(", ")}. Default: all` },
      } },
    };
  }
  return customTools;
}

// Wraps the tool functions: validates + strips `fields`, then projects the result.
export function withFields(tools) {
  const out = { ...tools };
  for (const [name, spec] of Object.entries(FIELD_SPECS)) {
    const fn = tools[name];
    if (!fn) continue;
    out[name] = async (a = {}) => {
      const { fields, ...rest } = a;
      const keep = parseFields(fields, spec, name);
      return project(await fn(rest), spec, keep);
    };
  }
  return out;
}
