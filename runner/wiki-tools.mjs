// custom GitHub MCP - repository wiki (research #83 item 18; the official server has no wiki tools).
// A GitHub wiki is a separate git repository (<repo>.wiki.git) with no REST API, so this tool works through the same
// git-session machinery as git_session_open (token never on disk, scrubbed output, no hooks), on a fresh clone per
// call that is deleted at once.
//   wiki {action: list}                          pages: name, file, bytes, url
//   wiki {action: read, page}                    one page's text (name like "Getting Started" or a file name)
//   wiki {action: search, query, limit?}         case-insensitive text search over every page, matching lines
//   wiki {action: write, page, text, message?}   create or replace a page (new pages are Markdown), one commit
//   wiki {action: delete, page, message?}        delete a page (destructive)
// Writes are retried up to 3 times when someone else changed the wiki in between (fresh clone each time).
// GitHub creates the wiki repository only when its first page is saved on github.com, and on GitHub Free only public
// repositories have wikis; both cases come back as a plain explanation, not a git error.
import { numArg } from "./num-arg.mjs";
import fs from "node:fs";
import path from "node:path";
import { checkRepo } from "./aggregator.mjs";

export const WIKI_ACTIONS = ["list", "read", "search", "write", "delete"];
export const WIKI_LIMITS = { pageMaxBytes: 1048576, searchDefault: 50, searchMax: 500, readMaxChars: 200000, writeTries: 3 };
// File extensions GitHub renders as wiki pages (markup formats of gollum).
export const PAGE_EXT = ["md", "markdown", "mdown", "mkdn", "mkd", "mediawiki", "wiki", "textile", "rdoc", "org", "creole", "rest", "rst", "asciidoc", "adoc", "pod", "txt"];
const EXT_RE = new RegExp(`\\.(${PAGE_EXT.join("|")})$`, "i");
const PAGE_RE = /^[^\\/:*?"<>|\x00-\x1f]{1,200}$/;

export const WIKI_TOOLS = [{
  name: "wiki",
  description:
    "The wiki of a repository (GitHub has no API for wikis; this works through git). action: list (pages: name, file, " +
    "bytes, url), read (page = page name like \"Getting Started\" or a file name like Getting-Started.md), search " +
    "(query, case-insensitive; matching lines per page; limit 1-500, default 50), write (page + text [+ message]: create " +
    "or replace; new pages are Markdown), delete (page [+ message]; destructive). The wiki must exist: GitHub creates " +
    "it when its first page is saved on github.com (Wiki tab), and on GitHub Free only public repositories have wikis.",
  inputSchema: {
    type: "object",
    properties: {
      owner: { type: "string" }, repo: { type: "string" },
      action: { type: "string", enum: WIKI_ACTIONS },
      page: { type: "string", description: "Page name (\"Getting Started\") or file name (Getting-Started.md); read / write / delete" },
      text: { type: "string", description: "write: the page's full new text (up to 1 MB)" },
      message: { type: "string", description: "write / delete: commit message (default: \"Update <page>\" / \"Delete <page>\")" },
      query: { type: "string", description: "search: text to find" },
      limit: { type: "integer", description: "search: most matching lines (1-500, default 50)" },
    },
    required: ["owner", "repo", "action"],
    additionalProperties: false,
  },
}];

// "Getting Started" -> "Getting-Started" (GitHub's file / URL form).
export const slug = (name) => String(name).trim().replace(/\s+/g, "-");
export const pageName = (file) => path.basename(file).replace(EXT_RE, "").replace(/-/g, " ");
export const pageUrl = (owner, repo, file) => `https://github.com/${owner}/${repo}/wiki/${encodeURIComponent(path.basename(file).replace(EXT_RE, ""))}`;

// Every page file in a work tree (relative paths, sorted), skipping .git.
export function pageFiles(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else if (e.isFile() && EXT_RE.test(e.name)) out.push(r);
    }
  };
  walk(dir, "");
  return out.sort((a, b) => a.localeCompare(b));
}

// A page argument -> an existing file (exact file name, else name match ignoring case, spaces / hyphens and extension).
export function findPage(files, page) {
  const p = String(page).trim();
  const exact = files.find((f) => f === p || path.basename(f) === p);
  if (exact) return exact;
  const want = slug(p).toLowerCase().replace(EXT_RE, "");
  return files.find((f) => path.basename(f).replace(EXT_RE, "").toLowerCase() === want) || null;
}

const notExist = (owner, repo) => new Error(`${owner}/${repo} has no wiki yet (or wikis are off for it): GitHub creates the wiki repository ` +
  "when its first page is saved on github.com (repository -> Wiki tab -> \"Create the first page\"); the Wiki feature must be on " +
  "(update_repository has_wiki:true), and on GitHub Free only public repositories have wikis.");

// git = a git-sessions instance whose remoteUrl points at <repo>.wiki.git; root = its session folder.
export function makeWikiTools({ git, root, gh = null }) {
  const st = { calls: 0, reads: 0, writes: 0, write_retries: 0 };

  async function open(owner, repo) {
    try { return await git.tools.git_session_open({ owner, repo }); } catch (e) {
      if (/not found|does not appear to be a git repository|Repository not found|could not read|404/i.test(String(e.message))) {
        // Bug hunt 2026-12-10: a repository that does not exist also said "has no wiki yet" (create a page on github.com...).
        if (gh) {
          let gone = false;
          try { await gh("GET", `/repos/${owner}/${repo}`); } catch (e2) { gone = e2.status === 404; }
          if (gone) throw new Error(`repository ${owner}/${repo} not found, or this token cannot see it (check the owner/repo names and the token's repository access)`);
        }
        throw notExist(owner, repo);
      }
      throw e;
    }
  }
  const close = (id) => git.tools.git_session_close({ session_id: id }).catch(() => {});
  const dirOf = (id) => path.join(root, id, "w");

  async function wiki(a = {}) {
    checkRepo(a.owner, a.repo);
    if (!WIKI_ACTIONS.includes(a.action)) throw new Error(`action must be one of ${WIKI_ACTIONS.join(", ")}`);
    const needPage = ["read", "write", "delete"].includes(a.action);
    if (needPage && (typeof a.page !== "string" || !PAGE_RE.test(a.page.trim()))) throw new Error("page: a page name or file name (1-200 characters, no / \\ : * ? \" < > |)");
    if (a.action === "write") {
      if (typeof a.text !== "string") throw new Error("write needs text (the page's full new text)");
      if (Buffer.byteLength(a.text) > WIKI_LIMITS.pageMaxBytes) throw new Error("text is over 1 MB");
    }
    if (a.message !== undefined && (typeof a.message !== "string" || !a.message.trim() || a.message.length > 5000)) throw new Error("message must be 1-5000 characters");
    if (a.action === "search" && (typeof a.query !== "string" || !a.query.trim())) throw new Error("search needs a query");
    st.calls++;
    if (a.action === "write" || a.action === "delete") return change(a);
    st.reads++;
    const s = await open(a.owner, a.repo);
    try {
      const dir = dirOf(s.session_id);
      const files = pageFiles(dir);
      if (a.action === "list") {
        return { owner: a.owner, repo: a.repo, head: s.head, count: files.length,
          pages: files.map((f) => ({ name: pageName(f), file: f, bytes: fs.statSync(path.join(dir, f)).size, url: pageUrl(a.owner, a.repo, f) })) };
      }
      if (a.action === "read") {
        const f = findPage(files, a.page);
        if (!f) throw new Error(`no page "${a.page}" in the wiki (${files.length} pages; action list shows them)`);
        const text = fs.readFileSync(path.join(dir, f), "utf8");
        const cut = text.length > WIKI_LIMITS.readMaxChars;
        return { owner: a.owner, repo: a.repo, page: pageName(f), file: f, url: pageUrl(a.owner, a.repo, f), head: s.head,
          bytes: Buffer.byteLength(text), text: cut ? text.slice(0, WIKI_LIMITS.readMaxChars) : text,
          ...(cut ? { truncated: true, note: `text cut at ${WIKI_LIMITS.readMaxChars} characters` } : {}) };
      }
      // search
      const limit = numArg(a.limit, "limit", 1, WIKI_LIMITS.searchMax, WIKI_LIMITS.searchDefault);
      const needle = a.query.toLowerCase();
      const matches = [];
      let total = 0;
      for (const f of files) {
        const lines = fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/);
        const inName = pageName(f).toLowerCase().includes(needle);
        lines.forEach((line, i) => {
          if (!line.toLowerCase().includes(needle)) return;
          total++;
          if (matches.length < limit) matches.push({ page: pageName(f), file: f, line: i + 1, text: line.slice(0, 300) });
        });
        if (inName && !lines.some((l) => l.toLowerCase().includes(needle))) {
          total++;
          if (matches.length < limit) matches.push({ page: pageName(f), file: f, line: 0, text: "(page name matches)" });
        }
      }
      return { owner: a.owner, repo: a.repo, query: a.query, pages_searched: files.length, total_matches: total,
        returned: matches.length, ...(total > matches.length ? { more: total - matches.length } : {}), matches };
    } finally { await close(s.session_id); }
  }

  async function change(a) {
    let lastErr = null;
    for (let attempt = 1; attempt <= WIKI_LIMITS.writeTries; attempt++) {
      const s = await open(a.owner, a.repo);
      try {
        const files = pageFiles(dirOf(s.session_id));
        const found = findPage(files, a.page);
        let file = found;
        if (a.action === "delete" && !found) throw new Error(`no page "${a.page}" in the wiki; nothing was deleted`);
        if (!file) file = EXT_RE.test(a.page.trim()) ? slug(a.page) : `${slug(a.page)}.md`;
        const before = found ? fs.readFileSync(path.join(dirOf(s.session_id), found), "utf8") : null;
        if (a.action === "write" && before === a.text) {
          return { action: "write", changed: false, page: pageName(file), file, url: pageUrl(a.owner, a.repo, file), head: s.head, note: "the page already has exactly this text; nothing was committed" };
        }
        await git.tools.git_session_write({ session_id: s.session_id, files: [a.action === "delete" ? { path: file, delete: true } : { path: file, text: a.text }] });
        const add = await git.tools.git_run({ session_id: s.session_id, args: ["add", "-A"] });
        if (!add.ok) throw new Error(`git add failed: ${add.stderr.slice(0, 300)}`);
        const msg = a.message || `${a.action === "delete" ? "Delete" : found ? "Update" : "Create"} ${pageName(file)}`;
        const c = await git.tools.git_run({ session_id: s.session_id, args: ["commit", "-m", msg] });
        if (!c.ok) throw new Error(`git commit failed: ${(c.stderr || c.stdout).slice(0, 300)}`);
        try {
          const p = await git.tools.git_push({ session_id: s.session_id, owner: a.owner, repo: a.repo, branch: s.branch });
          st.writes++;
          return { action: a.action, changed: true, created: a.action === "write" && !found, page: pageName(file), file,
            url: pageUrl(a.owner, a.repo, file), commit: p.commit, branch: s.branch, attempts: attempt };
        } catch (e) {
          if (!/rejected/.test(String(e.message)) || attempt === WIKI_LIMITS.writeTries) throw e;
          lastErr = e; st.write_retries++;
        }
      } finally { await close(s.session_id); }
    }
    throw lastErr;
  }

  return { tools: { wiki }, stats: () => ({ ...st }) };
}
