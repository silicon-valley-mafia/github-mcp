// custom GitHub MCP - small gaps of the official server (research #83 items 19, 21, 23; all closed "not planned"
// upstream: github-mcp-server #258, #1047, #522). Loaded by runner/server.mjs.
//   milestones                       list / create / update / close / reopen / delete milestones of one repository
//   read_issue_comments              comments of one issue or PR conversation, filtered by author / text / date, sorted
//   create_repository_from_template  new repository from a template repository (GitHub "Use this template")
// Every target repository must pass ALLOWED_OWNERS; a template may live anywhere GitHub lets the token read it.
// Replies are compact (GitHub's milestone / comment objects are mostly URL templates and copies of the user).
import { numArg } from "./num-arg.mjs";
import { checkRepo } from "./aggregator.mjs";
import { uncheckableWriteRefusal, copyWriteRefusal } from "./call-context.mjs";

export const ISSUE_LIMITS = { commentsDefault: 50, commentsMax: 200, bodyDefault: 500, bodyMax: 20000, pagesMax: 30, milestonesMax: 100 };
export const MILESTONE_ACTIONS = ["list", "create", "update", "close", "reopen", "delete"];
const OWNER_RE = /^[A-Za-z0-9-]{1,39}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
const DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const list = (v, name) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim() || x.length > 100)) throw new Error(`${name} must be a list of names`);
  return v.map((x) => x.trim().replace(/^@/, "").toLowerCase());
};
const date = (v, name) => {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !DATE_RE.test(v) || Number.isNaN(Date.parse(v))) throw new Error(`${name} must be a date like 2026-12-31 or 2026-12-31T18:00:00Z`);
  return new Date(v.length === 10 ? `${v}T00:00:00Z` : v).toISOString();
};

// Milestone due dates (live 2026-12-04, sandbox milestone #1): GitHub stores only the DATE, taken in US Pacific time,
// so 2026-12-31T00:00:00Z came back as 2026-12-30. A date-only due_on is therefore sent as 12:00 UTC (the same date in
// every time zone from UTC-12 to UTC+11); an explicit time is passed on unchanged.
export const dueDate = (v) => {
  const iso = date(v, "due_on");
  return iso && String(v).length === 10 ? `${v}T12:00:00.000Z` : iso;
};

export const ISSUE_TOOLS = [
  {
    name: "milestones",
    description:
      "Same as github_api /repos/{owner}/{repo}/milestones; prefer that. " +
      "Milestones of one repository. action: list (state open|closed|all, sort due_on|completeness, direction), " +
      "create (title, description, due_on), update (number + any of title/description/due_on/state), close / reopen " +
      "(number), delete (number; destructive - issues keep existing, they just lose the milestone). due_on is a date " +
      "(2026-12-31, kept as that day) or a time; null/\"\" in update clears it. Replies are compact: number, title, state, due_on, " +
      "open/closed issues, % done, dates, url. To put an issue in a milestone use issue_write with milestone: <number>.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" }, repo: { type: "string" },
        action: { type: "string", enum: MILESTONE_ACTIONS },
        number: { type: "integer", description: "Milestone number (update, close, reopen, delete)" },
        title: { type: "string" }, description: { type: "string" },
        // One plain type (research 2026-12-15: some clients, e.g. Gemini, refuse type arrays); null is still accepted.
        due_on: { type: "string", description: "Due date (YYYY-MM-DD or ISO time); \"\" clears it in update (null also works)" },
        state: { type: "string", enum: ["open", "closed", "all"], description: "list: which (default open); update: open or closed" },
        sort: { type: "string", enum: ["due_on", "completeness"], description: "list only (default due_on)" },
        direction: { type: "string", enum: ["asc", "desc"], description: "list only (default asc)" },
      },
      required: ["owner", "repo", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "read_issue_comments",
    description:
      "Comments of ONE issue or pull request conversation (not inline code-review comments), filtered and sorted on " +
      "the server: authors / exclude_authors (logins, e.g. exclude bots: [\"github-actions[bot]\"]), contains (text, " +
      "case-insensitive), since / until (dates), sort oldest|newest, limit (1-200, default 50), body_chars (default " +
      "500, 0 = no body). Reads up to 3000 comments to filter. Each item: id, author, association, created/updated, " +
      "reactions, url, body trimmed. Totals tell how many matched and whether more matched than were returned. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" }, repo: { type: "string" },
        number: { type: "integer", description: "Issue or pull request number" },
        issue_number: { type: "integer", description: "Same as number (the name the official issue tools use)" },
        authors: { type: "array", items: { type: "string" }, description: "Only comments by these logins" },
        exclude_authors: { type: "array", items: { type: "string" }, description: "Leave out comments by these logins" },
        contains: { type: "string", description: "Only comments whose body contains this text (case-insensitive)" },
        since: { type: "string", description: "Only comments updated at or after this date/time" },
        until: { type: "string", description: "Only comments created before this date/time" },
        sort: { type: "string", enum: ["oldest", "newest"], description: "Default oldest" },
        limit: { type: "integer", description: "Most comments returned (1-200, default 50)" },
        body_chars: { type: "integer", description: "Body characters kept per comment (0-20000, default 500)" },
      },
      required: ["owner", "repo"],
      additionalProperties: false,
    },
  },
  {
    name: "create_repository_from_template",
    description:
      "Same as github_api POST /repos/{template_owner}/{template_repo}/generate; prefer that. " +
      "Create a new repository from a template repository (GitHub's \"Use this template\"): template_owner / " +
      "template_repo must be marked as a template and readable by the token; owner (default: the template owner) " +
      "must be allowed for this server. private defaults to true. include_all_branches copies every branch (default: " +
      "only the default branch). GitHub fills the new repository a few seconds after this returns. Reply: full_name, " +
      "url, private, default_branch, template.",
    inputSchema: {
      type: "object",
      properties: {
        template_owner: { type: "string" }, template_repo: { type: "string" },
        name: { type: "string", description: "Name of the new repository" },
        owner: { type: "string", description: "Account or organization of the new repository (default: template_owner)" },
        description: { type: "string" },
        private: { type: "boolean", description: "Default true" },
        include_all_branches: { type: "boolean", description: "Default false" },
      },
      required: ["template_owner", "template_repo", "name"],
      additionalProperties: false,
    },
  },
];

export function slimMilestone(m) {
  const open = m.open_issues || 0, closed = m.closed_issues || 0;
  return {
    number: m.number, title: m.title, state: m.state, description: m.description || "", due_on: m.due_on || null,
    open_issues: open, closed_issues: closed, percent_done: open + closed ? Math.round((closed * 100) / (open + closed)) : 0,
    created_at: m.created_at, updated_at: m.updated_at, closed_at: m.closed_at || null, url: m.html_url,
  };
}

export function slimComment(c, bodyChars) {
  const out = {
    id: c.id, author: (c.user && c.user.login) || null, association: c.author_association || null,
    created_at: c.created_at, updated_at: c.updated_at, reactions: (c.reactions && c.reactions.total_count) || 0, url: c.html_url,
  };
  if (bodyChars > 0) {
    const body = c.body || "";
    out.body = body.slice(0, bodyChars);
    if (body.length > bodyChars) out.body_truncated = body.length - bodyChars;
  }
  return out;
}

export function makeIssueTools({ gh }) {
  const st = { milestone_calls: 0, comment_calls: 0, comments_scanned: 0, repos_created: 0 };
  const num = (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new Error("number must be a whole number of 1 or more");
    return n;
  };

  async function milestones(a = {}) {
    checkRepo(a.owner, a.repo);
    if (!MILESTONE_ACTIONS.includes(a.action)) throw new Error(`action must be one of ${MILESTONE_ACTIONS.join(", ")}`);
    st.milestone_calls++;
    const base = `/repos/${a.owner}/${a.repo}/milestones`;
    if (a.action === "list") {
      for (const k of ["title", "description", "due_on", "number"]) if (a[k] !== undefined) throw new Error(`${k} is not used by action list`);
      const state = a.state || "open";
      if (!["open", "closed", "all"].includes(state)) throw new Error("state: open, closed or all");
      const q = new URLSearchParams({ state, sort: a.sort || "due_on", direction: a.direction || "asc", per_page: String(ISSUE_LIMITS.milestonesMax) });
      const items = ((await gh("GET", `${base}?${q}`)).data || []).map(slimMilestone);
      return { owner: a.owner, repo: a.repo, state, count: items.length, milestones: items };
    }
    for (const k of ["sort", "direction"]) if (a[k] !== undefined) throw new Error(`${k} is only for action list`);
    if (a.action === "create") {
      if (a.number !== undefined) throw new Error("create takes no number (GitHub assigns it)");
      if (typeof a.title !== "string" || !a.title.trim()) throw new Error("create needs a title");
      const body = { title: a.title };
      if (a.description !== undefined) body.description = String(a.description);
      if (a.due_on) body.due_on = dueDate(a.due_on);
      if (a.state !== undefined) { if (!["open", "closed"].includes(a.state)) throw new Error("state: open or closed"); body.state = a.state; }
      return { action: "create", milestone: slimMilestone((await gh("POST", base, body)).data) };
    }
    const n = num(a.number);
    // live 2026-12-10: update #99999 answered a bare "GitHub API 404: Not Found" - name the milestone (or the repository)
    const named404 = async (e) => {
      if (!e || e.status !== 404) return e;
      try {
        const r = await gh("GET", `/repos/${a.owner}/${a.repo}`, undefined, { allow: [404] });
        if (r && r.status === 404) return Object.assign(new Error(`repository ${a.owner}/${a.repo} not found (or the token cannot see it)`), { status: 404 });
      } catch { return e; }
      return Object.assign(new Error(`milestone #${n} not found in ${a.owner}/${a.repo} (see the numbers with action: list, state: all); nothing changed`), { status: 404 });
    };
    if (a.action === "delete") {
      try { await gh("DELETE", `${base}/${n}`); } catch (e) { throw await named404(e); }
      return { action: "delete", number: n, deleted: true };
    }
    const body = {};
    if (a.action === "close" || a.action === "reopen") {
      for (const k of ["title", "description", "due_on", "state"]) if (a[k] !== undefined) throw new Error(`${a.action} takes only number (use update to change ${k})`);
      body.state = a.action === "close" ? "closed" : "open";
    } else {
      if (a.title !== undefined) { if (typeof a.title !== "string" || !a.title.trim()) throw new Error("title can't be empty"); body.title = a.title; }
      if (a.description !== undefined) body.description = String(a.description);
      if (a.due_on !== undefined) body.due_on = a.due_on === null || a.due_on === "" ? null : dueDate(a.due_on);
      if (a.state !== undefined) { if (!["open", "closed"].includes(a.state)) throw new Error("state: open or closed"); body.state = a.state; }
      if (!Object.keys(body).length) throw new Error("update needs at least one of title, description, due_on, state");
    }
    let out;
    try { out = await gh("PATCH", `${base}/${n}`, body); } catch (e) { throw await named404(e); }
    return { action: a.action, milestone: slimMilestone(out.data) };
  }

  async function read_issue_comments(a = {}) {
    checkRepo(a.owner, a.repo);
    // #114: the official issue tools call it issue_number; accept both (they must agree when both are given).
    if (a.number !== undefined && a.issue_number !== undefined && Number(a.number) !== Number(a.issue_number)) {
      throw new Error("number and issue_number differ; give one");
    }
    const n = num(a.number !== undefined ? a.number : a.issue_number);
    const authors = list(a.authors, "authors"), exclude = list(a.exclude_authors, "exclude_authors");
    if (a.contains !== undefined && (typeof a.contains !== "string" || !a.contains)) throw new Error("contains must be non-empty text");
    const since = date(a.since, "since"), until = date(a.until, "until");
    const sort = a.sort || "oldest";
    if (!["oldest", "newest"].includes(sort)) throw new Error("sort: oldest or newest");
    const limit = numArg(a.limit, "limit", 1, ISSUE_LIMITS.commentsMax, ISSUE_LIMITS.commentsDefault);
    const bodyChars = numArg(a.body_chars, "body_chars", 0, ISSUE_LIMITS.bodyMax, ISSUE_LIMITS.bodyDefault);
    const needle = a.contains ? a.contains.toLowerCase() : null;
    st.comment_calls++;
    let all = [], page = 1, more = true;
    while (more && page <= ISSUE_LIMITS.pagesMax) {
      const q = new URLSearchParams({ per_page: "100", page: String(page) });
      if (since) q.set("since", since);
      const got = (await gh("GET", `/repos/${a.owner}/${a.repo}/issues/${n}/comments?${q}`)).data || [];
      all = all.concat(got);
      more = got.length === 100;
      page++;
    }
    st.comments_scanned += all.length;
    const who = (c) => String((c.user && c.user.login) || "").toLowerCase();
    let hits = all.filter((c) =>
      (!authors.length || authors.includes(who(c))) && !exclude.includes(who(c)) &&
      (!needle || String(c.body || "").toLowerCase().includes(needle)) && (!until || c.created_at < until));
    hits.sort((x, y) => (x.created_at < y.created_at ? -1 : x.created_at > y.created_at ? 1 : x.id - y.id));
    if (sort === "newest") hits.reverse();
    const matched = hits.length;
    hits = hits.slice(0, limit);
    return {
      owner: a.owner, repo: a.repo, number: n, scanned: all.length, matched, returned: hits.length,
      more_matched: matched > hits.length, ...(more ? { scan_stopped: `only the first ${all.length} comments were read; narrow with since` } : {}),
      comments: hits.map((c) => slimComment(c, bodyChars)),
    };
  }

  async function create_repository_from_template(a = {}) {
    const denied = uncheckableWriteRefusal("create_repository_from_template") || copyWriteRefusal("create_repository_from_template"); // TODO 376b review (baOC02); copy option 2026-12-15
    if (denied) throw new Error(denied);
    if (!OWNER_RE.test(a.template_owner || "") || !REPO_RE.test(a.template_repo || "")) throw new Error("bad template_owner / template_repo");
    const owner = a.owner || a.template_owner;
    checkRepo(owner, a.name); // the NEW repository must be under an allowed owner
    for (const k of ["private", "include_all_branches"]) if (a[k] !== undefined && typeof a[k] !== "boolean") throw new Error(`${k} must be true or false`);
    let t;
    try { t = (await gh("GET", `/repos/${a.template_owner}/${a.template_repo}`)).data; } catch (e) {
      if (e.status === 404) throw new Error(`template ${a.template_owner}/${a.template_repo} not found (or not readable with this token)`);
      throw e;
    }
    if (!t || !t.is_template) throw new Error(`${a.template_owner}/${a.template_repo} is not marked as a template repository (Settings > Template repository)`);
    const body = { owner, name: a.name, private: a.private !== false, include_all_branches: a.include_all_branches === true };
    if (a.description !== undefined) body.description = String(a.description);
    let r;
    try { r = (await gh("POST", `/repos/${a.template_owner}/${a.template_repo}/generate`, body)).data; } catch (e) {
      if (e.status === 422) throw new Error(`GitHub refused: ${String(e.message || e).slice(0, 200)} (a repository with that name may already exist)`);
      throw e;
    }
    st.repos_created++;
    return {
      created: true, full_name: r.full_name, url: r.html_url, private: !!r.private, default_branch: r.default_branch || null,
      template: `${a.template_owner}/${a.template_repo}`, include_all_branches: body.include_all_branches,
      note: "GitHub copies the template's files in the background; they appear within a few seconds.",
    };
  }

  return { stats: () => ({ ...st }), tools: { milestones, read_issue_comments, create_repository_from_template } };
}
