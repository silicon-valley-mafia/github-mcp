// F4: Skills extension (io.modelcontextprotocol/skills, SEP-2640, spec revision beta against MCP 2026-07-28).
// The server's proven recipes as Agent Skills: skill://github-mcp/<name>/SKILL.md, read with resources/read, listed by
// skills/list, confirmed by skills/get. Answered by the Worker alone (no runner, no GitHub call, same for every
// connection). Worker variable SKILLS=off removes the extension, the methods and the resources.
// Content is generic (no deployment-specific names): forks serve the same skills.

export const SKILLS_EXT = "io.modelcontextprotocol/skills";
export const SKILLS_CACHE = { ttlMs: 300000, cacheScope: "public" };
const PREFIX = "skill://github-mcp/";
export const skillsOn = (env) => String((env && env.SKILLS) ?? "").trim().toLowerCase() !== "off";

const SKILL_DEFS = [
  {
    name: "safe-code-change",
    description: "Change files in a GitHub repository through this server without clashing with other writers: branch, edit, pull request, checks, merge. Use for any code or docs change.",
    body: `# Safe code change

1. **Base commit.** \`github {api: {method: "GET", path: "/repos/OWNER/REPO/git/ref/heads/main"}}\` -> \`object.sha\` (full 40 characters).
2. **Branch.** \`update_ref {owner, repo, ref: "heads/BRANCH", sha, create_if_missing: true}\`. Never force.
3. **Edit.**
   - Existing text files: \`patch_text\` - edits with exactly one target each: \`old\`, \`regex\`, \`after\` / \`before\`, \`between\`, \`lines\` (+ \`expect\`) or \`at_line\`. Several files in one commit: \`files: [{path, edits}]\`.
   - New files, many files, deletions: \`commit_files {files: [{path, text | content_base64 | delete | upload_id}]}\` (one atomic commit).
   - Before a \`lines\` edit read the range with \`read_file_any_size {lines: "120-160", numbered: true}\`.
4. **Risky or large writes:** \`dry_run: true\` first, check the diff, then repeat the same call with \`plan: <token>\`. Add \`idempotency_key\` (any unique string) so a retry after a timeout never writes twice.
5. **Pull request.** \`github {tool: "create_pull_request", arguments: {owner, repo, head: BRANCH, base: "main", title, body}}\`.
6. **Checks.** \`wait_for_checks {owner, repo, pull_number, timeout_s: 90, ignore: ["*macos*"]}\`; while it says \`finished: false\`, call again with its \`next\` arguments. On a failure follow the triage-ci-failure skill.
7. **Merge.** \`github {tool: "merge_pull_request", arguments: {owner, repo, pullNumber, merge_method: "squash", expectedHeadSha: <head sha you tested>}}\`.

## Rules
- Writes to the same branch from several agents are serialised by the server (branch lock); \`commit_files\` retries by itself when someone else pushed in between (it never force-pushes). Pass \`expected_head_sha\` / \`expected_blob_sha\` only when you must refuse instead.
- Files under \`.github/workflows/\` are refused unless the owner allowed workflow writes for this connection.
- The server's own code folders (by default \`runner/\`, \`scripts/\`, \`worker/\` of the server repository) follow the same rule, and the owner can lock both for every connection in one click (admin page -> Lock code).
- A file can never silently replace a folder (and the other way round); restructure file <-> folder in ONE \`commit_files\` call.
- After merging, report the merge commit sha; do not assume a deploy happened - check it (troubleshoot-github-mcp skill, \`server_info\`).
`,
  },
  {
    name: "read-repository",
    description: "Read files, folders and search results from GitHub repositories (private too) exactly and completely, including files over 1 MiB and long listings. Use before answering questions about a repository's content.",
    body: `# Read a repository

- **One file:** \`read_file_any_size {owner, repo, path, ref?}\`. Whole lines: \`lines: "120-160"\` (+ \`numbered: true\`). Big files: \`offset\` / \`length\` slices (max 200000 bytes inline per call). Only facts (size, SHA-256, blob sha): \`as: "none"\`.
- **Folder listing:** \`list_files {owner, repo, path, recursive}\` - pages with \`offset\`; keep calling with \`next_offset\` until it is \`null\`.
- **Search text:** \`grep_repo {owner, repo, pattern, regex?, ignore_case?, path_prefix?, path_regex?, context?, max_matches?}\` - works on private repositories where GitHub code search returns nothing.
- **Whole folder at once:** \`download_folder {owner, repo, path, format: "files"}\` (manifest + small files inline).
- **Old versions:** \`read_blob {owner, repo, blob_sha}\` with a blob sha from \`list_files\` or a tree.
- **As a resource:** \`github://OWNER/REPO/PATH?ref=BRANCH\` via resources/read (same permissions as read_file_any_size).

## Rules
- Every list reply that has \`next_offset\`, \`next_page\` or \`next\` is incomplete until that value is \`null\`. Never report a count or "not found" from the first page.
- A not-found read suggests close real paths ("did you mean ...") - check them before giving up.
- Report exact values (sha, sizes, line numbers) from the reply; do not round or guess.
`,
  },
  {
    name: "triage-ci-failure",
    description: "Find why a GitHub Actions run or pull request check failed and point to the exact failing test or step. Use when checks are red or a workflow run failed.",
    body: `# Triage a CI failure

1. **Which check failed.** \`wait_for_checks {owner, repo, pull_number | ref, timeout_s: 90}\` -> each check has \`name\`, \`conclusion\`, \`job_id\`. Use \`ignore\` / \`names\` glob patterns (\`"*macos*"\`) to skip or pick jobs.
2. **Where in the log.** \`search_job_log {owner, repo, job_id, pattern: "not ok|FAIL|Error|error:|panic", context: 3}\` searches the whole log (any size). More matches: call again with \`offset\` = \`next_offset\`.
3. **Read around it** with a narrower pattern (the failing test name) and a larger \`context\`.
4. **Name the cause**: failing test / step, the assertion or error line, the commit it ran on. Separate a real failure from infrastructure noise (runner lost, network, cancelled because a newer push superseded it).
5. **Fix** with the safe-code-change skill, then \`wait_for_checks\` again.

## Rules
- A queued or cancelled job is not a failure of the code; say which it is.
- Quote the log lines you base the diagnosis on.
`,
  },
  {
    name: "troubleshoot-github-mcp",
    description: "Recover from this server's own errors (RUNNER_STARTING, PERMISSION_DENIED, RATE_LIMITED, GitHub 403/404, a tool that fails) and check which version is live. Use when a call to this server fails or before assuming a deploy.",
    body: `# Troubleshoot this server

| Reply starts with / says | Meaning | Do |
|---|---|---|
| \`RUNNER_STARTING\` | the worker machine was asleep | call \`wake_runner\` (or wait about 60 s) and repeat the SAME call |
| \`PERMISSION_DENIED\` | this connection's owner settings refuse the call | do not retry or work around it; tell the user which permission is missing |
| \`RATE_LIMITED (connection ...)\` | too many calls this minute for this connection | wait about 60 s, repeat |
| GitHub 403 naming a permission | the token lacks that permission | report the named permission |
| \`REPO_TOKEN_RULE\` | an owner rule pins a token for that repository | report it; nothing was sent |
| not found + "did you mean" | wrong path / name | use the suggested path |
| \`IDEMPOTENCY_OUTCOME_UNKNOWN\` | an earlier call with that key ended unclear | check the current state; retry with a NEW key only if the change is missing |

- **What is live:** \`server_info\` -> \`commit\`, \`runner_version\`, \`tokens\` (calls left, which identity), \`lifecycle\`. Compare \`commit\` with the repository's main sha before saying a change is deployed.
- **Fallback:** if an official tool fails (or GitHub's hosted MCP is down), the same action is one \`github {api: {method, path, body}}\` (REST / GraphQL) or \`github {gh: {owner, repo, args: [...]}}\` call.
- **Find a tool:** \`github {find: "words"}\`; full argument schema: \`github {schema: ["tool_name"]}\`.
- **Which GitHub identity:** most tools take \`token: auto | user | reserve\`; leave \`auto\` unless the user asks.
`,
  },
];

const enc = new TextEncoder();
const yamlOf = (fm) => Object.entries(fm).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n"); // JSON strings are valid YAML
async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let catalog = null;
// [{ uri, frontmatter, resources: [{ uri, digest, size }], files: Map(uri -> { text, mimeType }) }]
export function skillCatalog() {
  if (!catalog) {
    catalog = Promise.all(SKILL_DEFS.map(async (s) => {
      const frontmatter = { name: s.name, description: s.description };
      const text = `---\n${yamlOf(frontmatter)}\n---\n\n${s.body}`;
      const uri = `${PREFIX}${s.name}/SKILL.md`;
      const bytes = enc.encode(text);
      const files = new Map([[uri, { text, mimeType: "text/markdown" }]]);
      return { uri, frontmatter, resources: [{ uri, digest: `sha256:${await sha256Hex(bytes)}`, size: bytes.length }], files };
    }));
  }
  return catalog;
}
const entryOf = (s) => ({ uri: s.uri, frontmatter: { ...s.frontmatter }, resources: s.resources.map((r) => ({ ...r })) });
const badParams = (message) => ({ error: { code: -32602, message } });

// skills/list: one page holds every skill (no cursor is ever issued, so any cursor is invalid).
export async function listSkills(params) {
  if (params && params.cursor !== undefined && params.cursor !== null) return badParams("skills/list: invalid cursor (this server returns every skill on one page)");
  return { result: { skills: (await skillCatalog()).map(entryOf), ...SKILLS_CACHE } };
}

export async function getSkill(params) {
  const uri = params && typeof params.uri === "string" ? params.uri : "";
  if (!uri) return badParams("skills/get: uri is required (the URI of a skill's SKILL.md)");
  const s = (await skillCatalog()).find((x) => x.uri === uri);
  if (!s) return badParams(`skills/get: no skill at ${uri.slice(0, 200)} (skills/list shows the ones served here)`);
  return { result: { skill: entryOf(s), ...SKILLS_CACHE } };
}

export const isSkillUri = (uri) => typeof uri === "string" && uri.startsWith("skill://");

// resources/read for skill:// URIs: { result } or { error }.
export async function readSkillResource(uri) {
  for (const s of await skillCatalog()) {
    const f = s.files.get(uri);
    if (f) return { result: { contents: [{ uri, mimeType: f.mimeType, text: f.text }], ...SKILLS_CACHE } };
  }
  return badParams(`resources/read: no skill file at ${String(uri).slice(0, 200)}`);
}

// resources/list entries (SKILL.md metadata per the spec: name + description from the frontmatter).
export async function skillResourceList() {
  return (await skillCatalog()).map((s) => ({ uri: s.uri, name: s.frontmatter.name, description: s.frontmatter.description, mimeType: "text/markdown",
    size: s.resources[0].size }));
}

export const SKILL_NAMES = SKILL_DEFS.map((s) => s.name);
