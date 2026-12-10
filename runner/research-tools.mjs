// custom GitHub MCP - search / fetch (research #83 item 27): the two read-only tools ChatGPT deep research and
// company knowledge look for (OpenAI "Building MCP servers": search(query) -> {results:[{id,title,url}]},
// fetch(id) -> {id,title,text,url,metadata}, each as structuredContent + the same JSON as text). Loaded by
// runner/server.mjs. Not listed by default (prefix listing): add "search,fetch" to LISTED_TOOLS for ChatGPT.
//   search  GitHub search over repositories, issues, pull requests and code of the allowed owners (or the
//           repo:/user:/org: scope written in the query); results interleaved, ids usable by fetch
//   fetch   one repository (facts + README), issue / pull request (body + comments, PR files) or file, as text
// Ids (worker/src/research-ids.js): owner/repo | owner/repo#12 | owner/repo:path | owner/repo@ref:path | github.com link.
import { numArg } from "./num-arg.mjs";
import { checkRepo } from "./aggregator.mjs";
import { parseResearchId, searchScopes } from "../worker/src/research-ids.js";

export const RESEARCH_LIMITS = { resultsDefault: 20, resultsMax: 50, textMax: 60000, comments: 100, prFiles: 100 };
const KINDS = ["repos", "issues", "prs", "code"];

const RESULT_SCHEMA = {
  type: "object",
  properties: { results: { type: "array", items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, url: { type: "string" } }, required: ["id", "title", "url"] } } },
  required: ["results"],
};
const FETCH_SCHEMA = {
  type: "object",
  properties: { id: { type: "string" }, title: { type: "string" }, text: { type: "string" }, url: { type: "string" }, metadata: { type: "object" } },
  required: ["id", "title", "text", "url"],
};

export const RESEARCH_TOOLS = [
  {
    name: "search",
    description:
      "Search GitHub (read-only) for repositories, issues, pull requests and code of this server's allowed owners. " +
      "query uses GitHub search syntax; a repo:owner/name, user:x or org:x in it narrows the scope (only allowed " +
      "owners). Optional kinds (repos, issues, prs, code; default all) and limit (1-50, default 20). Returns " +
      "{results:[{id, title, url}]}; give an id to fetch for the full text.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search words, GitHub qualifiers allowed (e.g. \"token expiry repo:o/r\")" },
        kinds: { type: "array", items: { type: "string", enum: KINDS }, description: "Which kinds to search (default all)" },
        limit: { type: "integer", description: "Most results (1-50, default 20)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: RESULT_SCHEMA,
    annotations: { title: "Search GitHub", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "fetch",
    description:
      "Full text of one search result (read-only). id: owner/repo (facts + README), owner/repo#12 (issue or pull " +
      "request: body, comments, PR changed files), owner/repo:path or owner/repo@ref:path (a file; a folder gives its " +
      "listing), or a github.com link to any of these. Returns {id, title, text, url, metadata}; text is cut at " +
      `${RESEARCH_LIMITS.textMax} characters (metadata.truncated says so; read_file_any_size reads any size).`,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "An id from search, or a github.com link" } },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: FETCH_SCHEMA,
    annotations: { title: "Fetch a GitHub document", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const allowedOwners = () => String(process.env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean);
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
const short = (e) => String((e && e.message) || e).replace(/\s+/g, " ").slice(0, 200);
const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

// Cut text at max characters, saying so at the end (the metadata also says so).
export function cutText(text, max = RESEARCH_LIMITS.textMax) {
  const s = String(text ?? "");
  if (s.length <= max) return { text: s, truncated: false };
  return { text: `${s.slice(0, max)}\n\n[... cut: ${s.length - max} more characters]`, truncated: true, total_chars: s.length };
}

// Round-robin merge, so one busy kind can't push the others out.
export function interleave(lists, limit) {
  const out = [], seen = new Set();
  for (let i = 0; out.length < limit && lists.some((l) => i < l.length); i++) {
    for (const l of lists) {
      if (i < l.length && !seen.has(l[i].id)) { seen.add(l[i].id); out.push(l[i]); if (out.length >= limit) break; }
    }
  }
  return out;
}

export function makeResearchTools({ gh }) {
  const st = { searches: 0, fetches: 0, results: 0, kind_errors: 0 };

  // The query's own scope must be allowed; without one, every allowed owner is added (user: works for orgs too).
  function scopedQuery(query) {
    const { repos, owners } = searchScopes(query);
    for (const r of repos) checkRepo(r.owner, r.repo);
    for (const o of owners) checkRepo(o, "x");
    if (repos.length || owners.length) return query;
    const allowed = allowedOwners();
    if (!allowed.length) throw new Error("ALLOWED_OWNERS is not set; search refuses to run");
    return `${query} ${allowed.map((o) => `user:${o}`).join(" ")}`;
  }

  async function search(a = {}) {
    if (typeof a.query !== "string" || !a.query.trim()) throw new Error("query must be non-empty text");
    if (a.query.length > 256) throw new Error("query: at most 256 characters (GitHub's search limit)");
    const kinds = a.kinds === undefined ? KINDS : a.kinds;
    if (!Array.isArray(kinds) || !kinds.length || kinds.some((k) => !KINDS.includes(k))) throw new Error(`kinds: any of ${KINDS.join(", ")}`);
    const limit = numArg(a.limit, "limit", 1, RESEARCH_LIMITS.resultsMax, RESEARCH_LIMITS.resultsDefault);
    const q = scopedQuery(a.query.trim());
    // A query that already says is:issue / is:pr is an issue search only (GitHub requires one of them there).
    const typed = /(^|\s)is:(issue|pr|pull-request)(\s|$)/i.test(q);
    const want = typed ? ["issues"] : kinds;
    const per = String(Math.min(100, limit));
    const enc = (s) => encodeURIComponent(s);
    const jobs = {
      repos: async () => ((await gh("GET", `/search/repositories?q=${enc(q)}&per_page=${per}`)).data.items || []).map((r) => ({
        id: r.full_name, title: `${r.full_name}${r.description ? ` - ${String(r.description).slice(0, 120)}` : ""}`, url: r.html_url })),
      issues: async () => ((await gh("GET", `/search/issues?q=${enc(typed ? q : `${q} is:issue`)}&per_page=${per}`)).data.items || []).map(issueResult),
      prs: async () => ((await gh("GET", `/search/issues?q=${enc(`${q} is:pr`)}&per_page=${per}`)).data.items || []).map(issueResult),
      code: async () => ((await gh("GET", `/search/code?q=${enc(q)}&per_page=${per}`)).data.items || []).map((c) => ({
        id: `${c.repository.full_name}:${c.path}`, title: `${c.repository.full_name}: ${c.path}`, url: c.html_url })),
    };
    st.searches++;
    const errors = {};
    const lists = await Promise.all(want.map(async (k) => { try { return await jobs[k](); } catch (e) { errors[k] = short(e); if (e.status === 422) errors[k + "\u0000422"] = true; st.kind_errors++; return []; } }));
    // Bug hunt 2026-12-10: repo:<missing> made GitHub answer 422 "Validation Failed" for repos/issues/prs while code
    // search returned nothing - an ok reply with no results. On a 422, look the query's repo: names up once each.
    if (Object.keys(errors).some((k) => k.endsWith("\u0000422"))) {
      for (const r of searchScopes(q).repos) {
        let gone = false;
        try { await gh("GET", `/repos/${r.owner}/${r.repo}`); } catch (e) { gone = e.status === 404; }
        if (gone) throw new Error(`repository ${r.owner}/${r.repo} (in repo:) not found, or this token cannot see it; nothing searched`);
      }
    }
    for (const k of Object.keys(errors)) if (k.endsWith("\u0000422")) delete errors[k];
    if (Object.keys(errors).length === want.length) throw new Error(`search failed: ${Object.entries(errors).map(([k, v]) => `${k}: ${v}`).join("; ")}`);
    const results = interleave(lists, limit);
    st.results += results.length;
    // Only {results} is part of the schema ChatGPT reads; errors of single kinds are kept beside it.
    return Object.keys(errors).length ? { results, errors } : { results };
  }

  function issueResult(i) {
    const full = String(i.repository_url || "").split("/repos/")[1] || "";
    const pr = !!i.pull_request;
    return { id: `${full}#${i.number}`, title: `${full}#${i.number} ${pr ? "PR" : "issue"} (${i.state}): ${i.title}`, url: i.html_url };
  }

  async function fetchDoc(a = {}) {
    const p = parseResearchId(a.id);
    if (p.error) throw new Error(p.error);
    checkRepo(p.owner, p.repo);
    st.fetches++;
    const base = `/repos/${p.owner}/${p.repo}`;
    const notFound = (e, what) => { if (e && e.status === 404) throw new Error(`${what} not found (or not readable with this token)`); throw e; };
    let doc;
    if (p.kind === "repo") doc = await fetchRepo(p, base, notFound);
    else if (p.kind === "issue") doc = await fetchIssue(p, base, notFound);
    else doc = await fetchFile(p, base, notFound);
    const cut = cutText(doc.text);
    return { id: doc.id, title: doc.title, text: cut.text, url: doc.url,
      metadata: { ...doc.metadata, truncated: cut.truncated, ...(cut.truncated ? { total_chars: cut.total_chars } : {}) } };
  }

  async function fetchRepo(p, base, notFound) {
    let r;
    try { r = (await gh("GET", base)).data; } catch (e) { notFound(e, `repository ${p.owner}/${p.repo}`); }
    let readme = "";
    try { readme = (await gh("GET", `${base}/readme`, undefined, { raw: true, accept: "application/vnd.github.raw" })).toString("utf8"); } catch (e) { if (e.status !== 404) readme = `(README not read: ${short(e)})`; }
    const facts = [
      `# ${r.full_name}`, r.description || "", "",
      `Visibility: ${r.private ? "private" : "public"}${r.fork ? " (fork)" : ""}${r.archived ? " (archived)" : ""}${r.is_template ? " (template)" : ""}`,
      `Default branch: ${r.default_branch}`, `Language: ${r.language || "-"}`, `Topics: ${(r.topics || []).join(", ") || "-"}`,
      `Stars: ${r.stargazers_count}, forks: ${r.forks_count}, open issues + PRs: ${r.open_issues_count}`,
      `Created: ${r.created_at}, last push: ${r.pushed_at}`, r.homepage ? `Homepage: ${r.homepage}` : "",
      "", "## README", "", readme || "(no README)",
    ].filter((l, i, all) => l !== "" || all[i - 1] !== "");
    return { id: r.full_name, title: `${r.full_name}${r.description ? ` - ${r.description}` : ""}`, url: r.html_url, text: facts.join("\n"),
      metadata: { type: "repository", owner: p.owner, repo: p.repo, private: !!r.private, default_branch: r.default_branch, language: r.language || null, pushed_at: r.pushed_at } };
  }

  async function fetchIssue(p, base, notFound) {
    let i;
    try { i = (await gh("GET", `${base}/issues/${p.number}`)).data; } catch (e) { notFound(e, `${p.owner}/${p.repo}#${p.number}`); }
    const pr = !!i.pull_request;
    const lines = [`# ${i.title}`, "", `${pr ? "Pull request" : "Issue"} ${p.owner}/${p.repo}#${p.number} - ${i.state}${i.state_reason ? ` (${i.state_reason})` : ""}, by ${(i.user && i.user.login) || "?"} on ${i.created_at}`];
    if (i.labels && i.labels.length) lines.push(`Labels: ${i.labels.map((l) => (typeof l === "string" ? l : l.name)).join(", ")}`);
    if (i.milestone) lines.push(`Milestone: ${i.milestone.title}`);
    const meta = { type: pr ? "pull_request" : "issue", owner: p.owner, repo: p.repo, number: p.number, state: i.state,
      author: (i.user && i.user.login) || null, comments: i.comments || 0, created_at: i.created_at, updated_at: i.updated_at };
    if (pr) {
      try {
        const pd = (await gh("GET", `${base}/pulls/${p.number}`)).data;
        lines.push(`Branches: ${pd.head && pd.head.ref} -> ${pd.base && pd.base.ref}; ${pd.merged ? `merged ${pd.merged_at}` : pd.draft ? "draft" : "not merged"}; +${pd.additions} -${pd.deletions} in ${pd.changed_files} files`);
        Object.assign(meta, { merged: !!pd.merged, draft: !!pd.draft, head: pd.head && pd.head.ref, base: pd.base && pd.base.ref });
      } catch (e) { lines.push(`(pull request details not read: ${short(e)})`); }
    }
    lines.push("", i.body ? String(i.body) : "(no description)");
    if (pr) {
      try {
        const files = (await gh("GET", `${base}/pulls/${p.number}/files?per_page=${RESEARCH_LIMITS.prFiles}`)).data || [];
        lines.push("", `## Changed files${files.length >= RESEARCH_LIMITS.prFiles ? ` (first ${RESEARCH_LIMITS.prFiles})` : ""}`, ...files.map((f) => `- ${f.filename} (${f.status}, +${f.additions} -${f.deletions})`));
      } catch (e) { lines.push("", `(changed files not read: ${short(e)})`); }
    }
    if (i.comments) {
      try {
        const cs = (await gh("GET", `${base}/issues/${p.number}/comments?per_page=${RESEARCH_LIMITS.comments}`)).data || [];
        lines.push("", `## Comments (${i.comments}${i.comments > cs.length ? `, first ${cs.length} shown` : ""})`);
        for (const c of cs) lines.push("", `### ${(c.user && c.user.login) || "?"} - ${c.created_at}`, "", String(c.body || ""));
      } catch (e) { lines.push("", `(comments not read: ${short(e)})`); }
    }
    return { id: `${p.owner}/${p.repo}#${p.number}`, title: `${p.owner}/${p.repo}#${p.number}: ${i.title}`, url: i.html_url, text: lines.join("\n"), metadata: meta };
  }

  async function fetchFile(p, base, notFound) {
    const path = p.path.split("/").map(encodeURIComponent).join("/");
    const refQ = p.ref ? `?ref=${encodeURIComponent(p.ref)}` : "";
    const id = `${p.owner}/${p.repo}${p.ref ? `@${p.ref}` : ""}:${p.path}`;
    let c;
    try { c = (await gh("GET", `${base}/contents/${path}${refQ}`)).data; } catch (e) { notFound(e, `${id}`); }
    if (Array.isArray(c)) {
      const url = `https://github.com/${p.owner}/${p.repo}/tree/${encodeURIComponent(p.ref || "HEAD")}/${path}`;
      const text = [`# ${p.path}/ (folder, ${c.length} entries)`, "", ...c.map((x) => `- ${x.type === "dir" ? `${x.name}/` : `${x.name} (${x.size} B)`}`)].join("\n");
      return { id, title: `${p.owner}/${p.repo}: ${p.path}/`, url, text, metadata: { type: "folder", owner: p.owner, repo: p.repo, ref: p.ref || null, path: p.path, entries: c.length } };
    }
    if (!c || c.type !== "file") throw new Error(`${id} is a ${c && c.type}, not a file or folder`);
    let buf;
    if (c.content && c.encoding === "base64") buf = Buffer.from(c.content, "base64");
    else buf = await gh("GET", `${base}/contents/${path}${refQ}`, undefined, { raw: true, accept: "application/vnd.github.raw" });
    const bin = isBinary(buf);
    const text = bin ? `(binary file, ${c.size} bytes - read it with read_file_any_size)` : buf.toString("utf8");
    return { id, title: `${p.owner}/${p.repo}: ${p.path}`, url: c.html_url, text,
      metadata: { type: "file", owner: p.owner, repo: p.repo, ref: p.ref || null, path: p.path, size: c.size, sha: c.sha, binary: bin } };
  }

  return { stats: () => ({ ...st }), tools: { search, fetch: fetchDoc } };
}
