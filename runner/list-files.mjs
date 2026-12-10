// list_files v2 (runner 0.9.1): replaces the aggregator's list_files (aggregator.mjs stays unchanged).
//  - offset paging: `offset` (default 0) + `limit` (default 500, max 2000); the reply has `offset` and `next_offset`
//    (null when nothing is left), so a reply cut by the reply budget (shaping.mjs) can be continued exactly;
//  - folders are resolved level by level (one small tree per level), then only that sub-tree is listed. Fixes TODO #88:
//    `recursive:false` said "not found" for any folder below the top level; and a big repo's full recursive tree is no
//    longer fetched just to list one folder (GitHub truncates recursive trees over 100,000 entries / 7 MB).
import { checkRepo, checkReadPath, mimeOf, explain404 } from "./aggregator.mjs";

export const LIST_FILES_TOOL = {
  name: "list_files",
  description:
    "List files under a folder with size, git blob sha, type and an over-1-MiB flag (from the git tree; no content). " +
    "Pages with offset/limit: the reply's next_offset is the offset for the next call (null = done). " +
    "Use read_file_any_size with as=\"none\" for a file's SHA-256.",
  inputSchema: {
    type: "object",
    properties: {
      owner: { type: "string", description: "Repository owner (user or organization), e.g. octocat" },
      repo: { type: "string", description: "Repository name" },
      path: { type: "string", description: "Folder (default: repo root). A file path returns just that file's entry (path_is_file: true)" },
      ref: { type: "string", description: "Branch, tag or commit (default: default branch)" },
      recursive: { type: "boolean", description: "Include sub-folders (default true)" },
      limit: { type: "integer", description: "Max entries returned (default 500, max 2000)" },
      offset: { type: "integer", description: "Skip this many entries first (default 0); use next_offset from the last reply" },
    },
    required: ["owner", "repo"],
    additionalProperties: false,
  },
};

// Puts the v2 definition into the served tool list (in place, so the name keeps its position).
export function useListFilesV2(customTools) {
  const i = customTools.findIndex((t) => t.name === "list_files");
  if (i >= 0) customTools[i] = LIST_FILES_TOOL; else customTools.push(LIST_FILES_TOOL);
  return customTools;
}

const toInt = (v, def) => {
  if (v === undefined || v === null || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error("limit / offset must be numbers");
  return Math.trunc(n);
};

export function makeListFiles({ gh }) {
  const tree = async (owner, repo, sha, recursive) =>
    (await gh("GET", `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(sha)}${recursive ? "?recursive=1" : ""}`)).data;

  return async function list_files(a) {
    checkRepo(a.owner, a.repo);
    try { return await listFiles(a); } catch (e) { throw await explain404(gh, a.owner, a.repo, a.ref, null, e); }
  };

  async function listFiles(a) {
    // #171: "." / "./x" / "a//b" are the same as "" / "x" / "a/b" (audit: path "." failed as "folder . not found").
    const prefix = String(a.path || "").split("/").filter((s) => s && s !== ".").join("/");
    if (prefix) checkReadPath(prefix);
    // Bug hunt 2026-12-10 (live): offset -5 was quietly read as 0 and limit 0 as 500; now refused (a limit over 2000 is
    // still cut to 2000, as documented).
    const lim = toInt(a.limit, 500);
    if (lim < 1) throw new Error(`limit ${lim}: give 1 or more (at most 2000)`);
    const limit = Math.min(2000, lim);
    const offset = toInt(a.offset, 0);
    if (offset < 0) throw new Error(`offset ${offset}: give 0 or more (the next_offset of the last reply)`);
    let ref = a.ref;
    if (!ref) ref = (await gh("GET", `/repos/${a.owner}/${a.repo}`)).data.default_branch;
    const recursive = a.recursive !== false;

    // Walk to the folder one level at a time.
    let sha = ref;
    if (prefix) {
      let walked = "";
      const segs = prefix.split("/");
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        const t = await tree(a.owner, a.repo, sha, false);
        const e = (t.tree || []).find((x) => x.path === seg);
        walked = walked ? `${walked}/${seg}` : seg;
        if (!e) throw new Error(`folder ${walked} not found at ${ref}`);
        if (e.type !== "tree") {
          // #171: the path names a FILE (audit: agents ask list_files for one file's size / blob sha). Answer with that
          // one file instead of an error; a file in the MIDDLE of the path is still an error.
          if (i < segs.length - 1) throw new Error(`${walked} is a file, not a folder; use read_file_any_size`);
          const f = { path: walked, type: e.mode === "120000" ? "symlink" : e.type === "commit" ? "submodule" : "file", size: e.size, git_blob_sha: e.sha, mime: mimeOf(walked), over_1mib: e.size > 1048576 };
          return { ref, path: walked, path_is_file: true, count: 1, offset: 0, returned: 1, next_offset: null,
            truncated_by_limit: false, github_tree_truncated: false, files: [f],
            note: "path is a file: this is its entry; read its content with read_file_any_size" };
        }
        sha = e.sha;
      }
    }
    const t = await tree(a.owner, a.repo, sha, recursive);
    const entries = (t.tree || []).map((e) => (prefix ? { ...e, path: `${prefix}/${e.path}` } : e));
    const page = entries.slice(offset, offset + limit);
    const files = page.map((e) => (e.type === "blob"
      ? { path: e.path, type: e.mode === "120000" ? "symlink" : "file", size: e.size, git_blob_sha: e.sha, mime: mimeOf(e.path), over_1mib: e.size > 1048576 }
      : { path: e.path, type: e.type === "tree" ? "folder" : e.type }));
    const end = offset + files.length;
    return {
      ref, path: prefix || "/", count: entries.length, offset, returned: files.length,
      next_offset: end < entries.length ? end : null,
      truncated_by_limit: end < entries.length, github_tree_truncated: !!t.truncated, files,
      // Bug hunt 2026-12-10: offset 500 on a 9-entry folder answered returned 0 with no word why.
      ...(offset > 0 && offset >= entries.length ? { offset_note: `offset ${offset} is past the last entry (${entries.length}); nothing returned - start at 0` } : {}),
    };
  };
}
