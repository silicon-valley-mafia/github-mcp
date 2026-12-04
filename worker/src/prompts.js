// MCP prompts (#83 P2): ready-made task starters for clients that show them as slash commands (Claude Desktop /
// claude.ai, VS Code, Cursor). Copilot Studio and ChatGPT ignore prompts - nothing changes for them. A prompt only
// returns text that tells the model which of OUR tools to use; every tool call it leads to is still checked against
// the connection's profile, so prompts grant nothing. Answered by the Worker alone (no runner, nothing read).

const arg = (name, description, required = true) => ({ name, description, required });
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

export const PROMPTS = [
  {
    name: "review_pr",
    title: "Review a pull request",
    description: "Read a PR (files, checks, reviews) and write a review: summary, risks, concrete line comments. Writes nothing unless you then ask.",
    arguments: [arg("owner", "Repository owner"), arg("repo", "Repository name"), arg("pull_number", "PR number"),
      arg("focus", "Optional: what to look at most (e.g. security, tests, naming)", false)],
    text: (a) => [
      `Review pull request #${a.pull_number} in ${a.owner}/${a.repo}.`,
      `1. Call read_pull_requests {owner:"${a.owner}", repo:"${a.repo}", numbers:[${a.pull_number}], include:["files","reviews","checks"]}.`,
      "2. For files where the patch is cut, read them with read_file_any_size (ref = the PR head sha, offset/length for big files).",
      `3. If checks are still running, call wait_for_checks {owner:"${a.owner}", repo:"${a.repo}", pull_number:${a.pull_number}} and include failed-step lines.`,
      "4. Answer with: a 3-line summary, risks (ordered by impact), and line comments as path:line - comment.",
      a.focus ? `Focus most on: ${a.focus}.` : "",
      "Do NOT submit a review, comment or merge unless I ask in a later message.",
    ],
  },
  {
    name: "triage_ci",
    title: "Find why CI failed",
    description: "Wait for / read the checks of a branch, commit or PR and explain the failure with the failing lines.",
    arguments: [arg("owner", "Repository owner"), arg("repo", "Repository name"),
      arg("ref", "Branch, tag, commit sha - or a PR number written as #12")],
    text: (a) => {
      const pr = /^#?(\d+)$/.exec(String(a.ref).trim());
      const where = pr ? `pull_number:${pr[1]}` : `ref:"${a.ref}"`;
      return [
        `Find out why CI fails on ${pr ? `PR #${pr[1]}` : a.ref} in ${a.owner}/${a.repo}.`,
        `1. Call wait_for_checks {owner:"${a.owner}", repo:"${a.repo}", ${where}}. Repeat with its \`next\` while it says pending.`,
        "2. For each failed job, quote the failed step and the error lines it returns; read more with get_job_logs (tail_lines) only if needed.",
        "3. Answer: what failed, the most likely cause (file + line if visible), and the smallest fix. Change nothing.",
      ];
    },
  },
  {
    name: "repo_tour",
    title: "Explain a repository",
    description: "One-call overview of a repository (languages, layout, key files, README), then a short guided tour.",
    arguments: [arg("owner", "Repository owner"), arg("repo", "Repository name"), arg("question", "Optional: what you want to find or do in it", false)],
    text: (a) => [
      `Give me a tour of ${a.owner}/${a.repo}.`,
      `1. Call repo_overview {owner:"${a.owner}", repo:"${a.repo}"}.`,
      "2. Read at most 3 key files it lists (read_file_any_size, small slices) where the overview is not enough.",
      "3. Answer: what it is, how it is laid out (main folders), how to build/run/test it, and where to start reading.",
      a.question ? `Then answer this: ${a.question} - use grep_repo to find the exact places and cite path:line.` : "",
    ],
  },
  {
    name: "safe_edit",
    title: "Make a reviewed file change",
    description: "Preview an edit as a diff first (dry_run), apply it only after you confirm, then report the commit for undo_commit.",
    arguments: [arg("owner", "Repository owner"), arg("repo", "Repository name"), arg("branch", "Branch to change"),
      arg("change", "What to change, in words (file(s) and the edit)")],
    text: (a) => [
      `Change ${a.owner}/${a.repo} on branch ${a.branch}: ${a.change}`,
      "1. Read the current file(s) first (read_file_any_size or grep_repo) - never edit from memory.",
      "2. Build the edit with patch_text (exact old -> new) for small changes or commit_files for new/whole files, and call it with dry_run:true.",
      "3. Show me the diff from the dry run and STOP. Wait for my OK.",
      "4. After I confirm, repeat the same call with plan:<the token> (no dry_run). If it says the plan is stale, run the dry run again and show me the new diff.",
      "5. Tell me the commit sha; undo_commit {commit:<sha>} reverts it if needed.",
    ],
  },
];

const BY_NAME = new Map(PROMPTS.map((p) => [p.name, p]));
// prompt name -> its argument names (used by completions.js)
export const PROMPTS_ARGS = Object.fromEntries(PROMPTS.map((p) => [p.name, p.arguments.map((a) => a.name)]));

export function listPrompts() {
  return PROMPTS.map(({ name, title, description, arguments: args }) => ({ name, title, description, arguments: args }));
}

// Returns { result } or { error: { code, message } } (JSON-RPC -32602 Invalid params).
export function getPrompt(params = {}) {
  const p = BY_NAME.get(params && params.name);
  if (!p) return { error: { code: -32602, message: `Unknown prompt: ${String(params && params.name).slice(0, 80)}. Prompts: ${PROMPTS.map((x) => x.name).join(", ")}` } };
  const given = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)) ? params.arguments : {};
  const known = p.arguments.map((x) => x.name);
  const unknown = Object.keys(given).filter((k) => !known.includes(k));
  if (unknown.length) return { error: { code: -32602, message: `${p.name}: unknown argument(s) ${unknown.join(", ")}; it takes ${known.join(", ")}` } };
  const a = {};
  for (const d of p.arguments) {
    const v = given[d.name] === undefined || given[d.name] === null ? "" : String(given[d.name]).trim();
    if (d.required && !v) return { error: { code: -32602, message: `${p.name}: argument "${d.name}" is required (${d.description})` } };
    if (v.length > 2000) return { error: { code: -32602, message: `${p.name}: argument "${d.name}" is longer than 2000 characters` } };
    a[d.name] = v;
  }
  if ((a.owner && !NAME_RE.test(a.owner)) || (a.repo && !NAME_RE.test(a.repo))) {
    return { error: { code: -32602, message: `${p.name}: owner / repo may only contain letters, digits, . _ -` } };
  }
  if (a.pull_number && !/^\d{1,9}$/.test(a.pull_number)) return { error: { code: -32602, message: `${p.name}: pull_number must be a number` } };
  // Arguments are user text placed inside the prompt; quotes are escaped so a value cannot close the tool-call examples.
  const safe = Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v.replace(/[\\"]/g, (c) => `\\${c}`).replace(/[\r\n]+/g, " ")]));
  const text = p.text(safe).filter(Boolean).join("\n");
  return { result: { description: p.description, messages: [{ role: "user", content: { type: "text", text } }] } };
}
