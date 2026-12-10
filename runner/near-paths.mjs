// Usage audit 2026-12-11: the most common error of a real agent (94 of 355 on 2026-12-09) was read_file_any_size on a
// path that does not exist - mostly a guessed name (AGENTS.md vs agents.md, a wrong folder, a renamed file). A bare
// "not found" makes the agent guess again. After a 404 (repository and ref exist) the runner reads the tree once and
// names up to 3 real paths that are close: same path in other letter case, same file name in another folder, a
// similar name in the same folder, or (folder missing) the nearest folder that exists.
export function lev(a, b, max = 99) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
const split = (p) => { const i = p.lastIndexOf("/"); return [i < 0 ? "" : p.slice(0, i), p.slice(i + 1)]; };
const stem = (n) => n.replace(/\.[^.]*$/, "");

// files: blob paths; dirs: tree paths. Returns { near: [paths], folder: nearest existing folder or null }.
export function nearPaths(files, dirs, want, limit = 3) {
  const w = String(want || "").replace(/^\/+|\/+$/g, "");
  if (!w) return { near: [], folder: null };
  const wl = w.toLowerCase();
  const [wd, wn] = split(wl);
  const scored = [];
  for (const p of files) {
    const pl = p.toLowerCase();
    if (pl === wl) { scored.push([0, 0, p]); continue; }
    const [pd, pn] = split(pl);
    if (pn === wn) { scored.push([1, lev(pd, wd, 40), p]); continue; }
    if (pd === wd) {
      const d = lev(pn, wn, 4);
      const lim = Math.max(2, Math.floor(wn.length / 4));
      if (d <= lim || (stem(pn) && stem(pn) === stem(wn))) { scored.push([2, d, p]); continue; }
    }
    if (Math.abs(pl.length - wl.length) <= 3) { const d = lev(pl, wl, 3); if (d <= 3) scored.push([3, d, p]); }
  }
  scored.sort((x, y) => x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : 1));
  const near = scored.slice(0, limit).map((s) => s[2]);
  let folder = null;
  if (wd && !dirs.some((d) => d.toLowerCase() === wd)) {
    const parts = w.split("/").slice(0, -1);
    folder = "";
    for (let i = parts.length - 1; i > 0; i--) {
      const cand = parts.slice(0, i).join("/");
      if (dirs.includes(cand)) { folder = cand; break; }
    }
  }
  return { near, folder };
}

// Text added to a "not found" error ("" when nothing useful). One tree read (recursive); errors are swallowed.
export async function nearPathsHint(gh, owner, repo, ref, want) {
  try {
    const r = await gh("GET", `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref || "HEAD")}?recursive=1`, undefined, { allow: [404, 409, 422] });
    const tree = r && r.data && Array.isArray(r.data.tree) ? r.data.tree : null;
    if (!tree) return "";
    const files = tree.filter((e) => e.type === "blob").map((e) => e.path);
    const dirs = tree.filter((e) => e.type === "tree").map((e) => e.path);
    const { near, folder } = nearPaths(files, dirs, want);
    const bits = [];
    if (near.length) bits.push(`did you mean ${near.join(", ")}?`);
    if (folder !== null) bits.push(`folder ${split(String(want).replace(/^\/+|\/+$/g, ""))[0]} does not exist; nearest existing folder: ${folder || "(repository root)"} (list_files path "${folder}")`);
    return bits.length ? `; ${bits.join("; ")}` : "";
  } catch { return ""; }
}
