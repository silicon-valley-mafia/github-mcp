// search / fetch (research #83 item 27, the ChatGPT deep research + company knowledge interface): the ids and the
// search scope, parsed the same way by the Worker (repo-list checks, profiles.js reposOf) and the runner
// (runner/research-tools.mjs).
//   owner/repo                 a repository (fetch: facts + README)
//   owner/repo#12              an issue or a pull request (fetch: body + comments; PRs also files)
//   owner/repo:path/to/file    a file on the default branch; owner/repo@ref:path at a branch / tag / commit
// A github.com link to any of these is accepted as an id too.
const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const REPO = "[A-Za-z0-9._-]{1,100}";
const SHORT_RE = new RegExp(`^(${OWNER})/(${REPO})(?:#(\\d{1,9})|(?:@([^:\\s]{1,250}))?:([^\\s].{0,999}))?$`);
const URL_RE = new RegExp(`^https://github\\.com/(${OWNER})/(${REPO})(?:/(?:(issues|pull)/(\\d{1,9})(?:[/#?].*)?|(blob|tree)/([^/\\s]{1,250})/(.{1,1000})))?/?$`);

export function parseResearchId(raw) {
  const id = String(raw ?? "").trim();
  if (!id || id.length > 1200) return { error: "id: give an id from search (owner/repo, owner/repo#12, owner/repo:path) or a github.com link" };
  let m = URL_RE.exec(id);
  if (m) {
    const [, owner, r, kind, num, , ref, path] = m;
    const repo = r.replace(/\.git$/, "");
    if (bad(repo)) return { error: "id: bad repository name" };
    if (kind) return { kind: "issue", owner, repo, number: Number(num) };
    if (path) {
      const rf = dec(ref), pa = dec(path.replace(/[?#].*$/, ""));
      if (rf === null || pa === null) return { error: "id: bad %-escape in the link" };
      return checkPath({ kind: "file", owner, repo, ref: rf, path: pa.replace(/\/+$/, "") });
    }
    return { kind: "repo", owner, repo };
  }
  m = SHORT_RE.exec(id);
  if (!m) return { error: `id "${id.slice(0, 80)}" is not owner/repo, owner/repo#12, owner/repo:path or a github.com link` };
  const [, owner, repo, num, ref, path] = m;
  if (bad(repo)) return { error: "id: bad repository name" };
  if (num) return { kind: "issue", owner, repo, number: Number(num) };
  if (path !== undefined) return checkPath({ kind: "file", owner, repo, ...(ref ? { ref } : {}), path: path.replace(/^\/+|\/+$/g, "") });
  return { kind: "repo", owner, repo };
}
const bad = (repo) => repo === "." || repo === "..";
const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };
function checkPath(x) {
  if (!x.path || x.path.split("/").some((s) => s === ".." || s === "") || /[\x00-\x1f]/.test(x.path)) return { error: "id: bad file path" };
  if (x.ref !== undefined && (/\.\.|[\x00-\x1f]/.test(x.ref) || !x.ref)) return { error: "id: bad ref" };
  return x;
}

// Scope qualifiers inside a search query: repo:o/r, user:o, org:o (any case, optionally quoted).
export function searchScopes(query) {
  const repos = [], owners = [];
  // Agent review G29 (2026-12-13): also right after "(" - "repo:ok/x OR (repo:victim/private)" hid the 2nd scope.
  const re = /(?:^|[\s(])-?(repo|user|org):"?([^\s")]+)"?/gi;
  let m;
  while ((m = re.exec(String(query ?? "")))) {
    if (m[0].replace(/^[\s(]+/, "").startsWith("-")) continue; // an exclusion narrows the search, it is not a scope
    const kind = m[1].toLowerCase(), v = m[2];
    if (kind === "repo") { const [o, r] = v.split("/"); repos.push({ owner: o || "", repo: r || "" }); }
    else owners.push(v);
  }
  return { repos, owners };
}
