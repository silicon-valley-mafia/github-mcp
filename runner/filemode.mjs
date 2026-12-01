// Keeps the executable bit when a tool rewrites a file (TODO-6, review 2026-12-01). aggregator.mjs builds every new
// tree entry with mode 100644, so editing e.g. scripts/run.sh through write/patch tools silently dropped +x.
// withModePreserve(gh) wraps the GitHub client: on POST .../git/trees with a base_tree, entries written as 100644
// over a path that is 100755 in the base tree keep 100755. Only that one change is ever made; if the lookup fails
// the request goes through unchanged (a write is never blocked by this).
const TREES_RE = /^\/repos\/([^/]+)\/([^/]+)\/git\/trees$/;

export function withModePreserve(gh) {
  return async function ghModePreserving(method, url, body, opts) {
    const m = method === "POST" && typeof url === "string" ? TREES_RE.exec(url.split("?")[0]) : null;
    if (!m || !body || !body.base_tree || !Array.isArray(body.tree)) return gh(method, url, body, opts);
    const cand = body.tree.filter((e) => e && e.type === "blob" && e.mode === "100644" && typeof e.sha === "string" && e.path);
    if (!cand.length) return gh(method, url, body, opts);
    let exec = null;
    try { exec = await executablePaths(gh, m[1], m[2], body.base_tree, cand.map((e) => e.path)); } catch { exec = null; }
    if (!exec || !exec.size) return gh(method, url, body, opts);
    const tree = body.tree.map((e) => (cand.includes(e) && exec.has(e.path) ? { ...e, mode: "100755" } : e));
    return gh(method, url, { ...body, tree }, opts);
  };
}

// Returns the subset of `paths` that are mode 100755 in tree `base`. One recursive read; if GitHub truncates it,
// falls back to reading only the directories on the way to each path.
export async function executablePaths(gh, owner, repo, base, paths) {
  const want = new Set(paths);
  const out = new Set();
  const r = await gh("GET", `/repos/${owner}/${repo}/git/trees/${base}?recursive=1`);
  const d = r && r.data;
  if (d && Array.isArray(d.tree) && !d.truncated) {
    for (const e of d.tree) if (want.has(e.path) && e.type === "blob" && e.mode === "100755") out.add(e.path);
    return out;
  }
  const dirs = new Map(); // dir path -> tree sha ("" = root)
  dirs.set("", base);
  const listing = new Map();
  const list = async (sha) => {
    if (!listing.has(sha)) listing.set(sha, ((await gh("GET", `/repos/${owner}/${repo}/git/trees/${sha}`)).data.tree) || []);
    return listing.get(sha);
  };
  for (const p of want) {
    const parts = p.split("/");
    let dir = "";
    let sha = base;
    let ok = true;
    for (let i = 0; i < parts.length - 1; i++) {
      const next = dir ? `${dir}/${parts[i]}` : parts[i];
      if (!dirs.has(next)) {
        const e = (await list(sha)).find((x) => x.path === parts[i] && x.type === "tree");
        if (!e) { ok = false; break; }
        dirs.set(next, e.sha);
      }
      dir = next;
      sha = dirs.get(next);
    }
    if (!ok) continue;
    const f = (await list(sha)).find((x) => x.path === parts[parts.length - 1]);
    if (f && f.type === "blob" && f.mode === "100755") out.add(p);
  }
  return out;
}
