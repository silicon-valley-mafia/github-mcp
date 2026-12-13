// custom GitHub MCP - undo a commit (research #83 item 31; "no GitHub/git MCP has undo").
//   undo_commit {owner, repo, commit, branch?, paths?, message?, dry_run?, plan?}
// Stateless: the commit itself is the journal. For every file the commit changed (parent tree vs commit tree):
//   the file is still exactly as the commit left it  -> put back the parent's version (or delete a file it added)
//   the file is already back at the parent's version -> already undone (nothing to do)
//   anyone changed the file since                     -> SKIPPED and reported (never overwrites later work)
// Everything restorable lands in ONE new commit on top of the branch (nothing is rewritten, never forced). It goes
// through commitChanges, so dry_run (show the diff, write nothing) and plan (write exactly that) work as for
// commit_files. Refused: merge commits, commits not on the branch, workflow files (write-path rules), repositories
// whose trees GitHub truncates. Executable files, symlinks and submodules are skipped (use git sessions: git revert).
import { checkRepo, checkWritePath, commitChanges } from "./aggregator.mjs";
import { rawBlob } from "./file-tools.mjs";
import { DRY_RUN_DOC, DRY_RUN_PROPS, planArgs } from "./plan.mjs";

const SHA_RE = /^[0-9a-f]{7,40}$/i;
export const UNDO_LIMITS = { maxPaths: 300, maxBytes: 100 * 1024 * 1024 };

export const UNDO_TOOLS = [{
  name: "undo_commit",
  description:
    "Undo one commit on a branch with ONE new commit (history is never rewritten). Every file the commit changed and " +
    "that nobody changed since is put back as it was before the commit (files it added are deleted, files it deleted " +
    "come back); files changed since are skipped and listed, never overwritten. paths limits it to some files. Merge " +
    "commits are refused; executable files, symlinks and submodules are skipped (use git sessions: git revert). " + DRY_RUN_DOC,
  inputSchema: {
    type: "object",
    properties: {
      owner: { type: "string" }, repo: { type: "string" },
      commit: { type: "string", description: "The commit to undo (sha, 7-40 hex), e.g. the `commit` a write tool returned" },
      branch: { type: "string", description: "Branch the commit is on and the undo is committed to (default: the default branch)" },
      paths: { type: "array", items: { type: "string" }, maxItems: 300, description: "Only undo these files of the commit" },
      message: { type: "string", description: "Commit message (default: \"Undo <sha7>: <subject>\")" },
      ...DRY_RUN_PROPS,
    },
    required: ["owner", "repo", "commit"],
    additionalProperties: false,
  },
}];

// path -> { sha, mode, type } for a whole tree (refuses truncated trees: an incomplete map would mis-judge files).
async function treeMap(gh, owner, repo, treeSha) {
  const d = (await gh("GET", `/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`)).data;
  if (!d || !Array.isArray(d.tree)) throw new Error("could not read the tree; nothing written");
  if (d.truncated) throw new Error("this repository's tree is too large for GitHub to list in one piece; use git sessions (git revert) instead; nothing written");
  return new Map(d.tree.map((e) => [e.path, { sha: e.sha, mode: e.mode, type: e.type, ...(Number.isFinite(e.size) ? { size: e.size } : {}) }]));
}
const same = (a, b) => (!a && !b) || (!!a && !!b && a.sha === b.sha && a.mode === b.mode && a.type === b.type);
const plain = (e) => !e || (e.type === "blob" && e.mode === "100644");

// Decide every path: { restore: [{path, from: entry|null}], already: [path], skipped: [{path, reason}] }.
export function planUndo({ parent, target, head, paths = null }) {
  const changed = new Set();
  for (const [p, e] of target) if (e.type !== "tree" && !same(e, parent.get(p))) changed.add(p);
  for (const [p, e] of parent) if (e.type !== "tree" && !same(e, target.get(p))) changed.add(p);
  const out = { restore: [], already: [], skipped: [], not_in_commit: [] };
  if (paths) for (const p of paths) if (!changed.has(p)) out.not_in_commit.push(p);
  for (const p of [...changed].sort()) {
    if (paths && !paths.includes(p)) continue;
    const P = parent.get(p) && parent.get(p).type !== "tree" ? parent.get(p) : null;
    const X = target.get(p) && target.get(p).type !== "tree" ? target.get(p) : null;
    const H = head.get(p) || null;
    if (!plain(P) || !plain(X) || (H && H.type === "blob" && !plain(H)) || (H && H.type === "commit")) {
      out.skipped.push({ path: p, reason: "executable file, symlink or submodule: use git sessions (git revert)" });
    } else if (same(H, X)) {
      out.restore.push({ path: p, from: P });
    } else if (same(H, P)) {
      out.already.push(p);
    } else {
      out.skipped.push({ path: p, reason: H && H.type === "tree" ? "a folder is at this path now" : "changed since the commit", now: H ? H.sha : null });
    }
  }
  return out;
}

export function makeUndoTools({ gh }) {
  const st = { calls: 0, undone_commits: 0, files_restored: 0, files_skipped: 0 };

  async function undo_commit(a = {}) {
    checkRepo(a.owner, a.repo);
    const want = String(a.commit || "");
    if (!SHA_RE.test(want)) throw new Error("commit must be a commit sha (7-40 hex characters)");
    if (a.paths !== undefined && (!Array.isArray(a.paths) || !a.paths.length || a.paths.length > UNDO_LIMITS.maxPaths || a.paths.some((p) => typeof p !== "string" || !p))) {
      throw new Error(`paths must list 1-${UNDO_LIMITS.maxPaths} file paths`);
    }
    if (a.message !== undefined && (typeof a.message !== "string" || !a.message.trim())) throw new Error("message must be a non-empty string");
    const pa = planArgs(a);
    st.calls++;
    const base = `/repos/${a.owner}/${a.repo}`;
    const branch = a.branch || (await gh("GET", base)).data.default_branch;
    const notFound = () => new Error(`commit ${want} not found in ${a.owner}/${a.repo}`);
    // The git database API takes full shas only; a short sha is resolved first (this media type returns just the sha).
    let full = want.toLowerCase();
    if (full.length < 40) {
      try { full = String(await gh("GET", `${base}/commits/${full}`, undefined, { accept: "application/vnd.github.sha", raw: true })).trim(); } catch (e) {
        if (e.status === 404 || e.status === 422) throw notFound();
        throw e;
      }
      if (!/^[0-9a-f]{40}$/.test(full)) throw notFound();
    }
    const c = (await gh("GET", `${base}/git/commits/${full}`, undefined, { allow: [404, 422] }));
    if (c.status !== 200 || !c.data || !c.data.sha) throw notFound();
    const sha = c.data.sha;
    const parents = c.data.parents || [];
    if (parents.length !== 1) throw new Error(parents.length ? `${sha.slice(0, 7)} is a merge commit (${parents.length} parents); undo_commit takes ordinary commits only (git sessions: git revert -m 1)` : `${sha.slice(0, 7)} is the first commit of the repository; there is nothing before it to go back to`);
    const cmp = await gh("GET", `${base}/compare/${sha}...${encodeURIComponent(branch)}?per_page=1`, undefined, { allow: [404] });
    if (cmp.status === 404) throw new Error(`branch ${branch} not found in ${a.owner}/${a.repo}`);
    if (!["ahead", "identical"].includes(cmp.data.status)) throw new Error(`${sha.slice(0, 7)} is not on branch ${branch} (compare: ${cmp.data.status}); nothing written`);
    const parentCommit = (await gh("GET", `${base}/git/commits/${parents[0].sha}`)).data;
    const parent = await treeMap(gh, a.owner, a.repo, parentCommit.tree.sha);
    const target = await treeMap(gh, a.owner, a.repo, c.data.tree.sha);
    const subject = String(c.data.message || "").split("\n")[0].slice(0, 200);
    const message = a.message || `Undo ${sha.slice(0, 7)}: ${subject}\n\nPuts back the files ${sha} changed, where nobody changed them since.`;

    let decision = null;
    const build = async (head) => {
      const hc = (await gh("GET", `${base}/git/commits/${head}`)).data;
      decision = planUndo({ parent, target, head: await treeMap(gh, a.owner, a.repo, hc.tree.sha), paths: a.paths || null });
      if (decision.restore.length > UNDO_LIMITS.maxPaths) throw new Error(`the commit changed ${decision.restore.length} restorable files (limit ${UNDO_LIMITS.maxPaths}); pass paths or use git sessions (git revert); nothing written`);
      const files = [];
      // paths this server never writes (.github/workflows, .git) are reported as skipped, the rest still undone
      decision.restore = decision.restore.filter((r) => {
        try { checkWritePath(r.path, a.owner, a.repo); return true; } catch (e) { decision.skipped.push({ path: r.path, reason: e.message }); return false; }
      });
      // Bug hunt 2026-12-13: UNDO_LIMITS.maxBytes was declared but never checked - undoing a commit that deleted many
      // big files read them all into memory. Checked up front from the tree sizes, and while reading (sizes can be missing).
      const tooBig = (n) => new Error(`the undo would put back ${n} bytes or more (limit ${UNDO_LIMITS.maxBytes}); pass paths to undo part of it, or use git sessions (git revert); nothing written`);
      const known = decision.restore.reduce((n, r) => n + ((r.from && r.from.size) || 0), 0);
      if (known > UNDO_LIMITS.maxBytes) throw tooBig(known);
      let read = 0;
      for (const r of decision.restore) {
        if (!r.from) { files.push({ path: r.path, delete: true }); continue; }
        const bytes = await rawBlob(gh, a.owner, a.repo, r.from.sha);
        read += bytes.length;
        if (read > UNDO_LIMITS.maxBytes) throw tooBig(read);
        files.push({ path: r.path, bytes });
      }
      if (!files.length) throw Object.assign(new Error("nothing to undo"), { nothingToUndo: true });
      return files;
    };
    const report = () => ({
      undo_of: sha, branch,
      undone: decision.restore.map((r) => ({ path: r.path, action: r.from ? "restored" : "deleted" })),
      already_undone: decision.already, skipped: decision.skipped,
      ...(decision.not_in_commit.length ? { not_in_commit: decision.not_in_commit } : {}),
    });
    let r;
    try {
      r = await commitChanges(gh, { owner: a.owner, repo: a.repo, branch, message, build, ...pa });
    } catch (e) {
      if (!e.nothingToUndo) throw e;
      st.files_skipped += decision.skipped.length;
      return { written: false, ...report(), note: !decision.skipped.length ? "nothing to undo: every file is already back as before the commit"
        : decision.already.length ? `nothing left to undo: ${decision.already.length} file(s) already back as before the commit; the other ${decision.skipped.length} changed again since (see skipped)`
        : "nothing can be undone: every changed file was changed again since (see skipped)" };
    }
    if (pa.dryRun) return { ...r, ...report() };
    st.undone_commits++; st.files_restored += decision.restore.length; st.files_skipped += decision.skipped.length;
    return { written: true, commit: r.commit, parent: r.parent, ...report(), attempts: r.attempts,
      ...(decision.skipped.length ? { note: "some files were changed since the commit and were NOT undone (see skipped)" } : {}) };
  }

  return { tools: { undo_commit }, stats: () => ({ ...st }) };
}
