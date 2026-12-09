// custom GitHub MCP - big repositories (audit 2026-12-09: download_folder / grep_repo on artifacts-1 / -5 / -7 spent
// 25-60 s downloading a 0.5-1 GB repository archive and then failed "archive is N bytes, over M", so not even a small
// folder of a big repository could be read). With a folder / path_prefix the runner now reads just that folder: its git
// tree (a few API calls) and then each file as a git blob (one call per file, 8 at a time). Without a folder, a
// repository that is clearly over the archive limit is refused at once, with what to do instead.
// Loaded by folder-tools.mjs (download_folder) and extra-tools.mjs (grep_repo).

// GitHub reports a repository's size in KB (packed). Above this a folder is read file by file instead of downloading
// the whole archive.
export const BIG_REPO_BYTES = 150 * 1024 * 1024;
export const TREE_ROUTE = { files: 2000, concurrency: 8 };

// { bytes, default_branch } of a repository (one API call).
export async function repoInfo(gh, owner, repo) {
  const d = (await gh("GET", `/repos/${owner}/${repo}`)).data || {};
  return { bytes: Math.max(0, Number(d.size) || 0) * 1024, default_branch: d.default_branch };
}

export const mb = (n) => `${Math.round(n / 1048576)} MB`;

// Files under `folder` at `commit`: [{ path (relative to the folder), mode, sha, size }], sorted by path. Walks the
// tree one folder level at a time (so a huge repository never needs its full recursive tree), then lists the folder
// recursively. Throws "not found" / "is a file" / "too many entries". allowFile (grep_repo, bug hunt 2026-12-10): a
// folder that is really ONE file gives that file as [{ path: "" , ... }] instead of "is a file" (the archive route of
// grep_repo already accepted a single-file path_prefix since #258; the big-repository route still refused it).
export async function folderTree(gh, owner, repo, commit, folder, { allowFile = false } = {}) {
  const c = await gh("GET", `/repos/${owner}/${repo}/git/commits/${commit}`);
  let sha = c.data && c.data.tree && c.data.tree.sha;
  if (!sha) throw new Error(`commit ${commit} not found in ${owner}/${repo}`);
  const segs = folder ? folder.split("/") : [];
  for (let i = 0; i < segs.length; i++) {
    const t = await gh("GET", `/repos/${owner}/${repo}/git/trees/${sha}`);
    const e = ((t.data && t.data.tree) || []).find((x) => x.path === segs[i]);
    if (!e) throw new Error(`folder ${folder} not found at ${commit}`);
    if (e.type === "blob" && allowFile && i === segs.length - 1) {
      return [{ path: "", mode: String(e.mode || "100644"), sha: e.sha, size: Math.max(0, Number(e.size) || 0) }];
    }
    if (e.type !== "tree") throw new Error(`${folder} is a file, not a folder; use read_file_any_size`);
    sha = e.sha;
  }
  const t = await gh("GET", `/repos/${owner}/${repo}/git/trees/${sha}?recursive=1`);
  if (t.data && t.data.truncated) {
    throw new Error(`folder ${folder || "/"} has too many entries for one GitHub tree listing; pass a deeper folder`);
  }
  return ((t.data && t.data.tree) || [])
    .filter((e) => e.type === "blob")
    .map((e) => ({ path: e.path, mode: String(e.mode || "100644"), sha: e.sha, size: Math.max(0, Number(e.size) || 0) }))
    .sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

export async function blobBytes(gh, owner, repo, sha) {
  const r = await gh("GET", `/repos/${owner}/${repo}/git/blobs/${sha}`);
  const d = r.data || {};
  return Buffer.from(String(d.content || ""), d.encoding === "base64" ? "base64" : "utf8");
}

// Runs fn over items with at most n at a time; results in input order.
export async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const k = next++; out[k] = await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
}
