// custom GitHub MCP - read_pull_requests (research #83 item 22 "batch PR reads"; official server issues #2301/#2302).
// One call reads up to 30 pull requests of one repository: the main facts of each (state, draft, merged, mergeable,
// branches, head SHA, author, labels, size, dates, a trimmed body) and, on request, the changed files, the latest review
// of each reviewer and a one-line CI summary. A PR that can't be read (wrong number, no access) becomes an item with
// `error` - the others are still returned, so one bad number never fails the whole call. Reads only; checks
// ALLOWED_OWNERS. Loaded by runner/server.mjs.
import { numArg } from "./num-arg.mjs";
import { checkRepo } from "./aggregator.mjs";
import { normalise, verdict } from "./ci-tools.mjs";

export const PR_LIMITS = { numbersMax: 30, bodyDefault: 300, bodyMax: 5000, filesMax: 100, concurrency: 5 };
export const PR_INCLUDE = ["files", "reviews", "checks"];
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
const short = (e) => String((e && e.message) || e).slice(0, 200);

export const PR_TOOLS = [
  {
    name: "read_pull_requests",
    description:
      "Read several pull requests of one repository in ONE call (up to 30). Each item has the main facts: title, " +
      "state, draft, merged, mergeable state, head/base branch, head SHA, author, labels, additions/deletions/changed " +
      "files, comment and commit counts, dates, link and the body trimmed to body_chars. include adds per PR: \"files\" " +
      "(changed files, max 100), \"reviews\" (latest review of each reviewer + requested reviewers), \"checks\" (one CI " +
      "summary: state + counts; use wait_for_checks for details). A PR that can't be read comes back as {number, error}; " +
      "the others are still returned. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", description: "Repository owner" },
        repo: { type: "string", description: "Repository name" },
        numbers: { type: "array", items: { type: "integer" }, description: "Pull request numbers (1-30, no repeats)" },
        include: { type: "array", items: { type: "string", enum: PR_INCLUDE }, description: "Extra parts per PR: files, reviews, checks" },
        body_chars: { type: "integer", description: "Body characters kept per PR (0-5000, default 300; 0 = no body)" },
      },
      required: ["owner", "repo", "numbers"],
      additionalProperties: false,
    },
  },
];

// The facts kept from GitHub's PR object (the full object is ~25 KB, mostly repository copies and URL templates).
export function summarise(p, bodyChars) {
  const out = {
    number: p.number, title: p.title, state: p.state, draft: !!p.draft, merged: !!p.merged,
    mergeable: p.mergeable === undefined ? null : p.mergeable, mergeable_state: p.mergeable_state || null,
    author: (p.user && p.user.login) || null,
    head: { ref: p.head && p.head.ref, sha: p.head && p.head.sha, repo: (p.head && p.head.repo && p.head.repo.full_name) || null },
    base: { ref: p.base && p.base.ref },
    labels: (p.labels || []).map((l) => (typeof l === "string" ? l : l.name)),
    additions: p.additions, deletions: p.deletions, changed_files: p.changed_files,
    commits: p.commits, comments: p.comments, review_comments: p.review_comments,
    created_at: p.created_at, updated_at: p.updated_at, closed_at: p.closed_at || null, merged_at: p.merged_at || null,
    merged_by: (p.merged_by && p.merged_by.login) || null, url: p.html_url,
  };
  if (bodyChars > 0) {
    const body = p.body || "";
    out.body = body.slice(0, bodyChars);
    if (body.length > bodyChars) out.body_truncated = body.length - bodyChars;
  }
  return out;
}

// Latest review per reviewer; COMMENTED does not replace an earlier APPROVED / CHANGES_REQUESTED (GitHub's own rule).
export function latestReviews(reviews = []) {
  const by = new Map();
  for (const r of reviews) {
    const who = (r.user && r.user.login) || "?";
    if (r.state === "PENDING") continue;
    const prev = by.get(who);
    if (prev && r.state === "COMMENTED" && prev.state !== "COMMENTED") continue;
    by.set(who, { user: who, state: r.state, submitted_at: r.submitted_at || null });
  }
  return [...by.values()];
}

const NOT_FOUND = Symbol("pr-404"); // internal mark, never in a reply

export function makePrTools({ gh }) {
  let calls = 0, prs = 0, errors = 0;

  async function one(a, n, include, bodyChars) {
    let p;
    try { p = (await gh("GET", `/repos/${a.owner}/${a.repo}/pulls/${n}`)).data; } catch (e) {
      if (e.status === 404) return { number: n, error: `pull request #${n} not found in ${a.owner}/${a.repo}`, [NOT_FOUND]: true };
      return { number: n, error: short(e) };
    }
    if (!p || typeof p.number !== "number") return { number: n, error: "GitHub returned no pull request" };
    const item = summarise(p, bodyChars);
    if (include.includes("files")) {
      try {
        const f = (await gh("GET", `/repos/${a.owner}/${a.repo}/pulls/${n}/files?per_page=${PR_LIMITS.filesMax}`)).data || [];
        item.files = f.map((x) => ({ path: x.filename, status: x.status, additions: x.additions, deletions: x.deletions, ...(x.previous_filename ? { previous_path: x.previous_filename } : {}) }));
        if ((p.changed_files || 0) > item.files.length) item.files_truncated = p.changed_files - item.files.length;
      } catch (e) { item.files_error = short(e); }
    }
    if (include.includes("reviews")) {
      try {
        const r = (await gh("GET", `/repos/${a.owner}/${a.repo}/pulls/${n}/reviews?per_page=100`)).data || [];
        item.reviews = latestReviews(r);
        if (r.length >= 100) item.reviews_truncated = true; // low list: first 100 reviews only
      } catch (e) { item.reviews_error = short(e); }
      item.requested_reviewers = [...(p.requested_reviewers || []).map((u) => u.login), ...(p.requested_teams || []).map((t) => `team:${t.slug}`)];
    }
    if (include.includes("checks") && p.head && p.head.sha) {
      const sha = p.head.sha, warn = [];
      let runs = [], statuses = [], refused = 0;
      try { runs = ((await gh("GET", `/repos/${a.owner}/${a.repo}/commits/${sha}/check-runs?filter=latest&per_page=100`)).data || {}).check_runs || []; } catch (e) {
        if (e.status !== 403) { item.checks_error = short(e); return item; }
        refused++; warn.push("check runs need \"Checks: read\" on this token");
      }
      try { statuses = ((await gh("GET", `/repos/${a.owner}/${a.repo}/commits/${sha}/status?per_page=100`)).data || {}).statuses || []; } catch (e) {
        if (e.status !== 403) { item.checks_error = short(e); return item; }
        refused++; warn.push("commit statuses need \"Commit statuses: read\" on this token");
      }
      if (refused === 2) item.checks_error = warn.join("; ");
      else {
        const checks = normalise(runs, statuses);
        const v = verdict(checks);
        item.checks = { ...(runs.length >= 100 || statuses.length >= 100 ? { truncated: true } : {}), state: v.state, counts: v.counts, failed: checks.filter((c) => c.status === "completed" && ["failure", "timed_out", "action_required", "startup_failure"].includes(c.conclusion)).map((c) => c.name).slice(0, 20) };
        const cancelled = checks.filter((c) => c.status === "completed" && c.conclusion === "cancelled").map((c) => c.name).slice(0, 20);
        if (cancelled.length) item.checks.cancelled = cancelled; // no result (e.g. no runner), not a failure
        if (warn.length) item.checks.warnings = warn;
      }
    }
    return item;
  }

  return {
    stats: () => ({ calls, prs, errors }),
    tools: {
      async read_pull_requests(a = {}) {
        checkRepo(a.owner, a.repo);
        const nums = a.numbers;
        if (!Array.isArray(nums) || !nums.length) throw new Error("numbers must be a list of 1-30 pull request numbers");
        if (nums.length > PR_LIMITS.numbersMax) throw new Error(`numbers: at most ${PR_LIMITS.numbersMax} pull requests per call (got ${nums.length}); split into several calls`);
        const list = nums.map((x) => Number(x));
        // name the offender (live 2026-12-10: "numbers contains a repeat" did not say which)
        const badN = nums.filter((x, i) => !Number.isInteger(list[i]) || list[i] < 1);
        if (badN.length) throw new Error(`numbers must be whole numbers of 1 or more (not ${badN.slice(0, 5).map((x) => JSON.stringify(x)).join(", ")})`);
        const dup = [...new Set(list.filter((x, i) => list.indexOf(x) !== i))];
        if (dup.length) throw new Error(`numbers contains a repeat: ${dup.slice(0, 10).join(", ")} - give each pull request once`);
        if (a.include !== undefined && (!Array.isArray(a.include) || a.include.some((x) => !PR_INCLUDE.includes(x)))) throw new Error(`include: only ${PR_INCLUDE.join(", ")}`);
        const include = a.include || [];
        const bodyChars = numArg(a.body_chars, "body_chars", 0, PR_LIMITS.bodyMax, PR_LIMITS.bodyDefault);
        calls++;
        const out = new Array(list.length);
        let next = 0;
        const worker = async () => { while (next < list.length) { const i = next++; out[i] = await one(a, list[i], include, bodyChars); } };
        await Promise.all(Array.from({ length: Math.min(PR_LIMITS.concurrency, list.length) }, worker));
        // Bug hunt 2026-12-10: a repository that does not exist (or this token can't see) answered "ok" with every PR
        // "not found in owner/repo" - it read like missing PRs. When EVERY item is a 404, look at the repository once.
        if (out.every((x) => x[NOT_FOUND])) {
          let repoMissing = false;
          try { await gh("GET", `/repos/${a.owner}/${a.repo}`); } catch (e) { repoMissing = e.status === 404; }
          if (repoMissing) {
            errors += list.length;
            throw new Error(`repository ${a.owner}/${a.repo} not found, or this token cannot see it (check the owner/repo names and the token's repository access); nothing read`);
          }
        }
        for (const x of out) delete x[NOT_FOUND];
        const bad = out.filter((x) => x.error).length;
        prs += list.length - bad; errors += bad;
        return { owner: a.owner, repo: a.repo, requested: list.length, read: list.length - bad, failed: bad, pull_requests: out };
      },
    },
  };
}
