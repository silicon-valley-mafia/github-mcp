// custom GitHub MCP - GitHub CLI layer (TODO-6 #94c): gh_run runs ONE allow-listed `gh` command against owner/repo.
// What it adds over the API tools: release asset uploads from given files, encrypted Actions secrets (gh does the
// libsodium sealing), variables, workflow enable / disable / run, re-runs, caches, rulesets check, pr / issue helpers.
// Safety: argv only (never a shell); the command table, option rules and effect come from parseGhCall in
// worker/src/profiles.js (the Worker judges permissions with the same function). The repository is fixed by GH_REPO;
// -R / --repo / --hostname / --web, org- and user-level secrets / variables, URLs and other repositories are refused.
// Each call has a private hosts.yml outside the empty work folder (no inherited config, aliases or extensions); "files" are
// written there first (relative names only) and the folder is deleted afterwards. Secret values only travel in
// stdin_text, never in args; the token and stdin_text are scrubbed from the output. Owner must be in ALLOWED_OWNERS.
// Limits: 100 s per command, files <= 100 MB in total, output capped.
import { hasGitMetadata } from './git-path-policy.mjs';
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scratchRoot, childEnvBase } from "./paths.mjs";
import { parseGhCall, GH_COMMANDS } from "../worker/src/profiles.js";
import { noteRequest } from "./call-context.mjs";

const MAX_OUT = 60000;
const MAX_FILES_BYTES = 100 * 1048576;

export const GH_RUN_TOOL = {
  name: "gh_run",
  description:
    "Run one GitHub CLI (gh) command against owner/repo, e.g. args [\"release\",\"create\",\"v1.0\",\"app.zip\",\"--notes\",\"First\"] " +
    "with files [{name:\"app.zip\", content_base64:...}], or [\"secret\",\"set\",\"API_KEY\"] with stdin_text = the value. " +
    "Allowed: " + Object.entries(GH_COMMANDS).map(([g, t]) => `${g} (${Object.keys(t).join("/")})`).join("; ") + ". " +
    "No shell, no -R/--repo (the repository is always owner/repo), no org/user secrets, no URLs. Returns exit_code, stdout, stderr.",
  inputSchema: {
    type: "object",
    properties: {
      owner: { type: "string" }, repo: { type: "string" },
      args: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 60, description: "gh arguments without the leading \"gh\", e.g. [\"release\",\"list\",\"--limit\",\"5\"]" },
      stdin_text: { type: "string", description: "Text given to the command on standard input (secret values for \"secret set\"; never echoed back)" },
      files: { type: "array", maxItems: 50, description: "Release assets staged in the empty work folder; use exact relative names",
        items: { type: "object", properties: { name: { type: "string" }, text: { type: "string" }, content_base64: { type: "string" } }, required: ["name"], additionalProperties: false } },
    },
    required: ["owner", "repo", "args"],
    additionalProperties: false,
  },
};

export function checkFileName(n) {
  const s = String(n || "");
  if (!s || hasGitMetadata(s) || s.length > 200 || s.includes("\u0000") || s.includes(":") || s.startsWith("/") || s.startsWith("~") || s.includes("\\") ||
      s.split("/").some((x) => x === "" || x === "." || x === "..")) return `file name "${s.slice(0, 80)}" must be a relative path without . or .. parts`;
  return null;
}

/** Pure: names that can't all be written (same name twice, or a file where another needs a folder) -> text or null. */
export function fileNameClash(names) {
  const seen = new Set();
  for (const n of names) {
    const s = String(n || "");
    if (seen.has(s)) return `file "${s.slice(0, 80)}" is given twice`;
    seen.add(s);
  }
  for (const s of seen) {
    const parts = s.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (seen.has(dir)) return `"${dir.slice(0, 80)}" is both a file and the folder of "${s.slice(0, 80)}"`;
    }
  }
  return null;
}

// Bug hunt 2026-12-13: output was joined chunk by chunk as raw Buffers, so a UTF-8 character split across two chunks
// (long non-ASCII release notes / PR bodies) came back as two U+FFFD. setEncoding keeps split characters whole.
export function spawnGh(args, { cwd, env, timeoutMs, input, cmd = "gh" }) {
  return new Promise((resolve) => {
    let out = "", err = "", done = false;
    const p = spawn(cmd, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    const t = setTimeout(() => { if (!done) { err += `\n[stopped after ${timeoutMs} ms]`; p.kill("SIGKILL"); } }, timeoutMs);
    p.stdout.on("data", (d) => { if (out.length < 4 * MAX_OUT) out += d; });
    p.stderr.on("data", (d) => { if (err.length < 4 * MAX_OUT) err += d; });
    p.on("error", (e) => { done = true; clearTimeout(t); resolve({ code: 127, stdout: out, stderr: `${err}${e.message}` }); });
    p.on("close", (code) => { done = true; clearTimeout(t); resolve({ code: code === null ? 137 : code, stdout: out, stderr: err }); });
    p.stdin.on("error", () => {});
    p.stdin.end(input || "");
  });
}

// Bug hunt 2026-12-10: `gh repo view` (no argument) failed with "not a git repository" - gh honours GH_REPO only on
// commands that have --repo; the others look for a git remote in the working folder. Each call now gets a minimal
// git directory (outside the files folder, via GIT_DIR / GIT_WORK_TREE) whose origin is github.com/owner/repo.
// Written by hand (HEAD, config, objects/, refs/) - no git process needed, nothing fetched.
export function writeOriginGitDir(gitDir, owner, repo) {
  for (const d of ["objects", "refs/heads", "refs/tags"]) fs.mkdirSync(path.join(gitDir, d), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 });
  fs.writeFileSync(path.join(gitDir, "config"),
    "[core]\n\trepositoryformatversion = 0\n\tbare = false\n" +
    `[remote "origin"]\n\turl = https://github.com/${owner}/${repo}.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`, { mode: 0o600 });
}

const activeCalls = new Set();
const STALE_CALL_MS = 10 * 60 * 1000;
// Only remove this tool's own prior mkdtemp directories. Never follow links.
export function sweepGhScratch(root, now = Date.now()) {
  let entries;
  try {
    if (!fs.lstatSync(root).isDirectory()) return;
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^c-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const dir = path.resolve(root, entry.name);
    if (activeCalls.has(dir)) continue;
    try {
      const st = fs.lstatSync(dir);
      if (st.isDirectory() && now - st.mtimeMs > STALE_CALL_MS)
        fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* a locked directory is retried on the next call */ }
  }
}

export function makeGhCli({ token, secrets: extraSecrets = null, env = process.env, root = path.join(scratchRoot(env), "gh-cli"), exec = spawnGh, timeoutMs = 100000,
  tokenFor = null, sourceOf = null, guard = null } = {}) {
  // guard(call, args) -> refusal text or null: the workflow check for `pr merge` / `repo sync` (workflow-guard.mjs).
  // #131 tokenFor(owner, repo, write) -> an extra account's token for this repository, or null (main token).
  sweepGhScratch(root);
  const stats = { calls: 0, refused: 0, failed: 0 };
  const allowedOwners = () => String(env.ALLOWED_OWNERS || "").split(/[\s,]+/).filter(Boolean).map((a) => a.toLowerCase());
  const refuse = (m) => { stats.refused++; throw new Error(`gh_run: ${m}. Nothing was changed.`); };
  const cap = (t) => (t.length > MAX_OUT ? `${t.slice(0, MAX_OUT)}\n...[${t.length - MAX_OUT} more characters cut]` : t);

  async function gh_run(a = {}) {
    sweepGhScratch(root);
    // Recheck local and forwarded requests alike. Execute only the immutable
    // argv we checked, even if an asynchronous guard retains its input.
    a = { ...a, args: Array.isArray(a.args) ? Object.freeze([...a.args]) : a.args };
    const call = parseGhCall(a);
    if (call.error) refuse(call.error);
    const owners = allowedOwners();
    if (owners.length && !owners.includes(call.owner.toLowerCase())) refuse(`owner ${call.owner} is not in ALLOWED_OWNERS`);
    if (a.stdin_text !== undefined && typeof a.stdin_text !== "string") refuse("stdin_text must be a string");
    if (call.group === "secret" && call.sub === "set" && !a.stdin_text) refuse("give the secret value in stdin_text");
    if (guard && call.effect !== "read") {
      const why = await guard(call, a.args);
      if (why) { stats.refused++; throw new Error(`gh_run: ${why}`); }
    }
    const files = Array.isArray(a.files) ? a.files : [];
    if (files.length > 50) refuse("at most 50 files");
    // Bug hunt 2026-12-13: the same name twice, or "a" next to "a/b", failed later with a raw EEXIST / ENOTDIR error
    // naming the runner's temp folder. Refused up front with a clear message instead.
    const clash = fileNameClash(files.map((f) => f && f.name));
    if (clash) refuse(clash);
    const bufs = [];
    let total = 0;
    for (const f of files) {
      const bad = checkFileName(f && f.name);
      if (bad) refuse(bad);
      if (typeof f.text !== "string" && typeof f.content_base64 !== "string") refuse(`file ${f.name}: give text or content_base64`);
      const b = typeof f.text === "string" ? Buffer.from(f.text, "utf8") : Buffer.from(f.content_base64, "base64");
      total += b.length;
      if (total > MAX_FILES_BYTES) refuse("files are larger than 100 MB in total");
      bufs.push([f.name, b]);
    }
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(path.join(root, "c-"));
    activeCalls.add(path.resolve(dir));
    try {
      const work = path.join(dir, "work"), home = path.join(dir, "home");
      fs.mkdirSync(work, { mode: 0o700 }); fs.mkdirSync(home, { mode: 0o700 });
      const gitDir = path.join(dir, "git");
      writeOriginGitDir(gitDir, call.owner, call.repo);
      for (const [name, b] of bufs) {
        const p = path.join(work, name);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, b, { flag: "wx", mode: 0o600 });
      }
      const extraTok = tokenFor ? await tokenFor(call.owner, call.repo, call.effect !== "read").catch(() => null) : null;
      const tok = extraTok || (typeof token === "function" ? token() : token);
      // #160: gh calls GitHub itself; count one request per gh run as "<source>/gh" for the usage page.
      noteRequest(`${(sourceOf && tok && sourceOf(tok)) || "unknown"}/gh`);
      const cenv = {
        // No inherited authentication, pager, editor, proxy or debug settings.
        ...childEnvBase(env), HOME: home, LANG: "C.UTF-8", TMPDIR: home, TEMP: home, TMP: home,
        GH_HOST: "github.com", GH_REPO: `${call.owner}/${call.repo}`,
        GH_CONFIG_DIR: path.join(home, "gh"), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1",
        GH_NO_EXTENSION_UPDATE_NOTIFIER: "1", GH_SPINNER_DISABLED: "1", GH_PAGER: "", NO_COLOR: "1",
        CLICOLOR: "0", BROWSER: "false", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_DIR: gitDir, GIT_WORK_TREE: work,
      };
      // Bind positional uploads to the files actually staged, not the original request.
      const checked = parseGhCall({owner:call.owner,repo:call.repo,args:a.args,stdin_text:a.stdin_text,
        files:bufs.map(([name])=>({name}))});
      if (checked.error) refuse(checked.error);
      // Authentication never travels in argv, the environment or caller stdin.
      // JSON quoting gives a single YAML scalar even for punctuation in a token.
      fs.mkdirSync(cenv.GH_CONFIG_DIR, { mode: 0o700 });
      if (tok) {
        const hosts = `github.com:\n    git_protocol: https\n    oauth_token: ${JSON.stringify(tok)}\n`;
        fs.writeFileSync(path.join(cenv.GH_CONFIG_DIR, 'hosts.yml'), hosts, { flag: 'wx', mode: 0o600 });
      }
      stats.calls++;
      let r;
      try {
        const argv=call.checkedHead ? [...a.args.slice(0,2),'--match-head-commit',call.checkedHead,...a.args.slice(2)] : a.args;
        r = await exec(argv, { cwd: work, env: cenv, timeoutMs, input: a.stdin_text || "" });
      } catch {
        stats.failed++;
        throw new Error('gh_run: CLI execution failed');
      }
      if (r.code !== 0) stats.failed++;
      const toks = [tok, ...(extraSecrets ? extraSecrets() : [])].filter(Boolean);
      const secrets = [...toks, ...toks.map((x) => Buffer.from(`x-access-token:${x}`).toString("base64")), a.stdin_text]
        .filter((x) => typeof x === "string" && x.length >= 4);
      const scrub = (t) => { let s = String(t || ""); for (const x of secrets) s = s.split(x).join("***"); return cap(s); };
      // Bug hunt 2026-12-10: a failed gh command (exit 1 "HTTP 404", 4 = not logged in, ...) answered isError: false, so a
      // client that only checks the flag saw success. failed: true -> the handler sets isError (body unchanged).
      // Exit 8 is gh's "checks still pending" (gh pr checks), an answer rather than a failure.
      const failed = r.code !== 0 && r.code !== 8;
      const truncated = (r.stdout || '').length > MAX_OUT;
      const jsonOutput = a.args.some(x=>x==='--json' || x.startsWith('--json='));
      const hint = 'Output exceeded 60000 characters. Request fewer fields or narrow the result with --jq.';
      return { exit_code: r.code, ...(failed ? { failed: true } : {}), command: `gh ${call.group} ${call.sub}`, effect: call.effect, repo: `${call.owner}/${call.repo}`,
        stdout: truncated && jsonOutput ? JSON.stringify({truncated:true,hint}) : scrub(r.stdout), stderr: scrub(r.stderr),
        ...(truncated ? {stdout_truncated:true,output_note:hint} : {}),
        ...((r.stderr||'').length>MAX_OUT ? {stderr_truncated:true} : {}) };
    } finally {
      // Also remove credentials on nonzero exit, timeout, setup or spawn failure.
      activeCalls.delete(path.resolve(dir));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return { tools: { gh_run }, stats: () => ({ ...stats }) };
}
