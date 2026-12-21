// custom GitHub MCP - repo_overview (research #83 item 26 "repo overview": tree + important files + short summaries;
// prior art mcp-git-ingest + an HN commenter). One call tells an agent what a repository IS before it starts reading
// files: facts (description, default branch, visibility, size, topics, license), languages in %, the last commit, the
// latest release, a folder outline with file counts and bytes per folder, files per extension, the well-known files
// found (README, manifests, CI workflows, Dockerfile, agent instructions ...), the start of the README and a summary of
// package.json. About 7 GitHub calls, run in parallel; a part that fails is reported in `errors`, the rest still comes
// back. Reads only; checks ALLOWED_OWNERS. Loaded by runner/server.mjs.
import { numArg } from "./num-arg.mjs";
import { checkRepo } from "./aggregator.mjs";

export const OV_LIMITS = { readmeDefault: 1500, readmeMax: 8000, depthDefault: 1, depthMax: 3, entriesDefault: 100, entriesMax: 300, extTop: 15, keyMax: 60,
  docsDefault: 60, docsMax: 300, docTitlesDefault: 10, docTitlesMax: 30, docTitleBytes: 200000 };
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
const short = (e) => String((e && e.message) || e).slice(0, 200);
const enc = (s) => String(s).split("/").map(encodeURIComponent).join("/");

// Well-known files, matched on the full path (case-insensitive). Order = how they are listed.
export const KEY_PATTERNS = [
  ["readme", /^readme(\.[a-z]+)?$/i], ["license", /^(license|licence|copying)(\.[a-z]+)?$/i],
  ["contributing", /^(\.github\/)?contributing(\.[a-z]+)?$/i], ["changelog", /^(changelog|changes|history)(\.[a-z]+)?$/i],
  ["agent_instructions", /^(agents\.md|claude\.md|llms\.txt|\.github\/copilot-instructions\.md|\.cursorrules|gemini\.md)$/i],
  ["node", /^(package\.json|tsconfig\.json|deno\.jsonc?|bun\.lockb?)$/i], ["python", /^(pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt|pipfile)$/i],
  ["go", /^go\.mod$/i], ["rust", /^cargo\.toml$/i], ["java", /^(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/i],
  ["dotnet", /^[^/]+\.(sln|csproj|fsproj)$/i], ["c_cpp", /^(cmakelists\.txt|makefile|meson\.build|configure\.ac)$/i],
  ["ruby", /^gemfile$/i], ["php", /^composer\.json$/i], ["dart", /^pubspec\.yaml$/i],
  ["container", /^(dockerfile|containerfile|docker-compose[^/]*\.ya?ml|compose\.ya?ml|\.dockerignore)$/i],
  ["ci", /^(\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|azure-pipelines\.yml|\.circleci\/config\.yml|jenkinsfile)$/i],
  ["cloud", /^(wrangler\.(toml|jsonc?)|vercel\.json|netlify\.toml|fly\.toml|serverless\.ya?ml|app\.yaml)$/i],
  ["git", /^(\.gitattributes|\.gitmodules|\.gitignore)$/i],
];

export const OV_TOOLS = [
  {
    name: "repo_overview",
    description:
      "One-call overview of a repository before reading its files: description, default branch, visibility, size, " +
      "topics, license, languages (%), last commit, latest release, a folder outline (depth 1-3) with file counts and " +
      "bytes per folder, files per extension, the well-known files found (README, license, manifests like " +
      "package.json / pyproject.toml / go.mod, CI workflows, Dockerfile, agent instructions like AGENTS.md / llms.txt), " +
      "the start of the README and a package.json summary. A part that fails is listed in `errors`; the rest still " +
      "comes back. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", description: "Repository owner" },
        repo: { type: "string", description: "Repository name" },
        ref: { type: "string", description: "Branch, tag or commit (default: the default branch)" },
        depth: { type: "integer", description: "Folder outline depth (1-3, default 1)" },
        max_entries: { type: "integer", description: "Most outline entries (1-300, default 100)" },
        readme_chars: { type: "integer", description: "README characters returned (0-8000, default 1500; 0 = none)" },
        docs: { type: "boolean", description: "true adds `docs`: every documentation file (Markdown / reStructuredText / AsciiDoc in docs/, doc/, documentation/, wiki/, guides/, top-level *.md, llms.txt) with its size - from the same tree, no extra calls" },
        doc_titles: { type: "integer", description: "With docs: read the first N listed files for their title (first heading or front-matter title; 0-30, default 10; one call each)" },
        docs_max: { type: "integer", description: "With docs: most files listed (1-300, default 60; top level and shallow folders first, the reply says how many were left out)" },
      },
      required: ["owner", "repo"],
      additionalProperties: false,
    },
  },
];

// Folder outline + per-extension counts from a recursive git tree.
export function outline(tree, depth, maxEntries) {
  const files = tree.filter((e) => e.type === "blob");
  const dirs = new Map(); // dir path -> { files, bytes }
  const ext = new Map();
  let bytes = 0;
  for (const f of files) {
    const size = f.size || 0;
    bytes += size;
    const parts = f.path.split("/");
    for (let i = 1; i < parts.length && i <= depth; i++) {
      const d = parts.slice(0, i).join("/");
      const x = dirs.get(d) || { files: 0, bytes: 0 };
      x.files++; x.bytes += size; dirs.set(d, x);
    }
    const name = parts[parts.length - 1];
    const dot = name.lastIndexOf(".");
    const e = dot > 0 ? name.slice(dot + 1).toLowerCase() : "(none)";
    ext.set(e, (ext.get(e) || 0) + 1);
  }
  const entries = [];
  for (const e of tree) {
    const lvl = e.path.split("/").length;
    if (lvl > depth) continue;
    if (e.type === "tree") { const x = dirs.get(e.path) || { files: 0, bytes: 0 }; entries.push({ path: e.path + "/", type: "dir", files: x.files, bytes: x.bytes }); }
    else if (e.type === "blob") entries.push({ path: e.path, type: "file", bytes: e.size || 0 });
    else if (e.type === "commit") entries.push({ path: e.path, type: "submodule" });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const by_extension = Object.fromEntries([...ext.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, OV_LIMITS.extTop));
  const out = { files: files.length, bytes, by_extension, entries: entries.slice(0, maxEntries) };
  if (entries.length > maxEntries) {
    // Select by navigation value, present in the original lexical order.
    const levels = Array.from({length: depth}, () => []);
    const parents = new Map();
    for (const e of entries) {
      if (e.type !== 'file') {
        levels[e.path.replace(/\/$/, '').split('/').length - 1].push(e);
      } else {
        const parent = e.path.slice(0, e.path.lastIndexOf('/') + 1);
        if (!parents.has(parent)) parents.set(parent, []);
        parents.get(parent).push(e);
      }
    }
    const navigation = levels.flat();
    const selected = new Set(navigation.slice(0, maxEntries));
    let groups = [...parents.values()];
    for (let i = 0; groups.length && selected.size < maxEntries; i++) {
      const remaining = [];
      for (const group of groups) {
        selected.add(group[i]);
        if (selected.size === maxEntries) break;
        if (group.length > i + 1) remaining.push(group);
      }
      groups = remaining;
    }
    out.entries = entries.filter(e => selected.has(e));
    out.entries_truncated = entries.length - selected.size;
    out.directories_omitted = Math.max(0, navigation.length - selected.size); // includes submodules
    out.files_omitted = out.entries_truncated - out.directories_omitted;
    if (out.directories_omitted) out.hint = 'Use list_files with a path prefix and the same commit for a subtree.';
  }
  return out;
}

// G7 docs bundle (2026-12-10): the documentation files of a repository, from the recursive tree already read.
const DOC_EXT = /\.(md|mdx|markdown|rst|adoc|asciidoc)$/i;
const DOC_DIR = /^(docs?|documentation|wiki|guides?)\//i;
export function docFiles(tree) {
  const list = tree.filter((e) => e.type === "blob" && (
    (DOC_EXT.test(e.path) && (DOC_DIR.test(e.path) || !e.path.includes("/"))) || /^llms(-full)?\.txt$/i.test(e.path)))
    .map((e) => ({ path: e.path, bytes: e.size || 0 }));
  // Shallow first (top level, then docs/*.md, then docs/x/*.md ...): the guides before the deep reference pages.
  const depth = (p) => p.split("/").length;
  return list.sort((a, b) => depth(a.path) - depth(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
const cleanTitle = (s) => String(s).trim().replace(/^["']|["']$/g, "").replace(/\s+/g, " ").slice(0, 120) || null;
// Title of a doc: front-matter `title:`, else the first Markdown / AsciiDoc heading or underlined (Setext / RST) line
// within the first 60 lines. null when none.
export function docTitle(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  let i = 0;
  if (lines[0] && lines[0].trim() === "---") {
    const end = lines.findIndex((l, k) => k > 0 && l.trim() === "---");
    if (end > 0) {
      const t = lines.slice(1, end).find((l) => /^title:\s*\S/i.test(l));
      if (t) return cleanTitle(t.replace(/^title:\s*/i, ""));
      i = end + 1;
    }
  }
  for (; i < lines.length && i < 60; i++) {
    const l = lines[i].trim();
    let m = /^#{1,6}\s+(.+?)\s*#*$/.exec(l);
    if (m) return cleanTitle(m[1]);
    m = /^=+\s+(.+)$/.exec(l);
    if (m) return cleanTitle(m[1]);
    const next = (lines[i + 1] || "").trim();
    if (l && /^(=+|-+|~+)$/.test(next) && next.length >= 3 && !/^(=+|-+|~+)$/.test(l)) return cleanTitle(l);
  }
  return null;
}

// Kinds also looked for ONE folder down (monorepos: worker/package.json, api/go.mod, web/Dockerfile ...).
// README / license / changelog / CI / git files stay top-level only (docs/README.md is not "the" README).
export const SUBDIR_KINDS = new Set(["agent_instructions", "node", "python", "go", "rust", "java", "dotnet", "c_cpp", "ruby", "php", "dart", "container", "cloud"]);

// Well-known files: top-level ones by pattern, plus CI workflows wherever the pattern allows a folder, plus
// SUBDIR_KINDS one folder down.
export function keyFiles(tree) {
  const found = {};
  let n = 0;
  for (const e of tree) {
    if (e.type !== "blob") continue;
    const parts = e.path.split("/");
    const sub = parts.length === 2 ? parts[1] : null;
    for (const [kind, re] of KEY_PATTERNS) {
      if (re.test(e.path) || (sub !== null && SUBDIR_KINDS.has(kind) && re.test(sub))) {
        if (n >= OV_LIMITS.keyMax) return { ...found, truncated: true };
        (found[kind] = found[kind] || []).push(e.path); n++;
        break;
      }
    }
  }
  return found;
}

export function summarisePackage(text) {
  let p;
  try { p = JSON.parse(text); } catch { return { error: "package.json is not valid JSON" }; }
  if (!p || typeof p !== "object") return { error: "package.json is not an object" };
  const keys = (o) => (o && typeof o === "object" ? Object.keys(o) : []);
  const out = { name: p.name || null, version: p.version || null, type: p.type || null, private: !!p.private };
  if (p.engines) out.engines = p.engines;
  out.scripts = keys(p.scripts);
  out.dependencies = keys(p.dependencies);
  out.dev_dependencies = keys(p.devDependencies).length;
  if (p.workspaces) out.workspaces = Array.isArray(p.workspaces) ? p.workspaces : keys(p.workspaces);
  return out;
}

export function makeOverviewTools({ gh }) {
  let calls = 0;
  return {
    stats: () => ({ calls }),
    tools: {
      async repo_overview(a = {}) {
        checkRepo(a.owner, a.repo);
        if (a.ref !== undefined && (typeof a.ref !== "string" || !a.ref)) throw new Error("ref must be a non-empty branch, tag or commit");
        const depth = numArg(a.depth, "depth", 1, OV_LIMITS.depthMax, OV_LIMITS.depthDefault);
        const maxEntries = numArg(a.max_entries, "max_entries", 1, OV_LIMITS.entriesMax, OV_LIMITS.entriesDefault);
        const readmeChars = numArg(a.readme_chars, "readme_chars", 0, OV_LIMITS.readmeMax, OV_LIMITS.readmeDefault);
        if (a.docs !== undefined && typeof a.docs !== "boolean") throw new Error("docs must be true or false");
        if (a.doc_titles !== undefined && a.docs !== true) throw new Error("doc_titles works with docs: true; nothing read");
        if (a.docs_max !== undefined && a.docs !== true) throw new Error("docs_max works with docs: true; nothing read");
        const docsMax = numArg(a.docs_max, "docs_max", 1, OV_LIMITS.docsMax, OV_LIMITS.docsDefault);
        const docTitles = numArg(a.doc_titles, "doc_titles", 0, OV_LIMITS.docTitlesMax, OV_LIMITS.docTitlesDefault);
        calls++;
        const base = `/repos/${a.owner}/${a.repo}`;
        // The repository itself must exist; everything else is best effort.
        const r = (await gh("GET", base)).data || {};
        const ref = a.ref || r.default_branch;
        const q = `ref=${encodeURIComponent(ref)}`;
        const errors = {};
        const statuses = {};
        const part = async (name, fn) => { try { return await fn(); } catch (e) { errors[name] = short(e); if (e && e.status) statuses[name] = e.status; return undefined; } };
        const [langs, commit, release, tree, readme, pkg] = await Promise.all([
          part("languages", async () => (await gh("GET", `${base}/languages`)).data || {}),
          part("last_commit", async () => ((await gh("GET", `${base}/commits?sha=${encodeURIComponent(ref)}&per_page=1`)).data || [])[0] || null),
          part("latest_release", async () => { const x = await gh("GET", `${base}/releases/latest`, undefined, { allow: [404] }); return x.status === 404 ? null : x.data; }),
          part("tree", async () => (await gh("GET", `${base}/git/trees/${enc(ref)}?recursive=1`)).data || {}),
          readmeChars > 0
            ? part("readme", async () => { try { return (await gh("GET", `${base}/readme?${q}`, undefined, { accept: "application/vnd.github.raw", raw: true })).toString("utf8"); } catch (e) { if (e.status === 404) return null; throw e; } })
            : undefined,
          part("package_json", async () => { try { return (await gh("GET", `${base}/contents/package.json?${q}`, undefined, { accept: "application/vnd.github.raw", raw: true })).toString("utf8"); } catch (e) { if (e.status === 404) return null; throw e; } }),
        ]);
        // Bug hunt 2026-12-10 (live): ref "nope-branch" answered ok with errors {tree: 404, last_commit: 404} - looked like an
        // empty repository. A ref the caller gave that neither the commits nor the tree call can find does not exist.
        if (a.ref && [404, 422].includes(statuses.last_commit) && [404, 422].includes(statuses.tree)) {
          throw new Error(`branch, tag or commit "${String(a.ref).slice(0, 100)}" not found in ${a.owner}/${a.repo} (default branch: ${r.default_branch}); nothing read`);
        }
        const out = {
          repository: {
            full_name: r.full_name, description: r.description || null, url: r.html_url, private: !!r.private,
            visibility: r.visibility || (r.private ? "private" : "public"), default_branch: r.default_branch, ref,
            fork: !!r.fork, archived: !!r.archived, is_template: !!r.is_template, homepage: r.homepage || null,
            topics: r.topics || [], license: (r.license && (r.license.spdx_id || r.license.name)) || null,
            size_kb: r.size, stars: r.stargazers_count, forks: r.forks_count, open_issues_and_prs: r.open_issues_count,
            has: { issues: !!r.has_issues, wiki: !!r.has_wiki, discussions: !!r.has_discussions, pages: !!r.has_pages },
            created_at: r.created_at, pushed_at: r.pushed_at,
          },
        };
        if (langs) {
          const total = Object.values(langs).reduce((s, x) => s + x, 0);
          out.languages = Object.fromEntries(Object.entries(langs).sort((x, y) => y[1] - x[1]).map(([k, v]) => [k, total ? Math.round((v / total) * 1000) / 10 : 0]));
        }
        if (commit !== undefined) out.last_commit = commit && {
          sha: commit.sha, message: String((commit.commit && commit.commit.message) || "").split("\n")[0].slice(0, 200),
          author: (commit.author && commit.author.login) || (commit.commit && commit.commit.author && commit.commit.author.name) || null,
          date: (commit.commit && commit.commit.committer && commit.commit.committer.date) || null,
        };
        if (release !== undefined) out.latest_release = release && { tag: release.tag_name, name: release.name || null, published_at: release.published_at || null, assets: (release.assets || []).length };
        if (tree) {
          const entries = tree.tree || [];
          out.tree = outline(entries, depth, maxEntries);
          if (tree.truncated) out.tree.github_truncated = true; // over GitHub's 100,000 entries / 7 MB limit: counts are partial
          out.key_files = keyFiles(entries);
          if (a.docs === true) {
            const list = docFiles(entries);
            const shown = list.slice(0, docsMax);
            const toRead = shown.filter((d) => d.bytes <= OV_LIMITS.docTitleBytes).slice(0, docTitles);
            await Promise.all(toRead.map(async (d) => {
              try {
                const raw = await gh("GET", `${base}/contents/${enc(d.path)}?${q}`, undefined, { accept: "application/vnd.github.raw", raw: true });
                const t = docTitle(raw.toString("utf8"));
                if (t) d.title = t;
              } catch {} // a title is a nicety: an unreadable file just has none
            }));
            out.docs = { files: list.length, bytes: list.reduce((s, d) => s + d.bytes, 0), titles_read: toRead.length, entries: shown };
            if (list.length > shown.length) out.docs.entries_truncated = list.length - shown.length;
          }
        }
        if (readme !== undefined) {
          if (readme === null) out.readme = null;
          else { out.readme = readme.slice(0, readmeChars); if (readme.length > readmeChars) out.readme_truncated = readme.length - readmeChars; }
        }
        if (pkg) out.package_json = summarisePackage(pkg);
        if (Object.keys(errors).length) out.errors = errors;
        return out;
      },
    },
  };
}
