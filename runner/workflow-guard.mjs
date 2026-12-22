// TODO #126: workflow files can also reach a branch WITHOUT a file write - by merging a pull request or by moving a
// branch / tag onto a commit someone built elsewhere (update_ref, github_api git/refs, merges). TODO #122 left these
// open ("not covered"); this module closes them for connections whose workflow writes are off (call-context.mjs).
//
// Rule (cheap: compares tree shas, never file lists, so it works for any PR size):
//   * merge of head into base: refused when head's .github/workflows tree differs from the merge base's
//     (= the PR itself changes workflow files; changes that came from base are already on base);
//   * a branch / tag moved or created at commit N: allowed when N's workflows tree equals the ref's old commit, the
//     default branch head, or the merge base of the default branch and N (= content already in the repository);
//     otherwise refused.
// The check fails CLOSED (it is a permission check): if GitHub can't answer, the call is refused with the reason,
// except a 404 for the PR / commit itself, which is left to GitHub (it answers 404 too and nothing changes).
import { workflowsAllowed, WORKFLOWS_OFF_TEXT, internalGh, codeGuard, uncheckableWriteRefusal, copyWriteRefusal } from "./call-context.mjs";
import { matchingRefBase } from './ref-base-policy.mjs';
import { decodedPath } from "../worker/src/profiles.js";
const G = (gh) => internalGh("guards", gh); // #157: these reads are the server's own safety checks

const enc = (s) => String(s).split("/").map(encodeURIComponent).join("/");
export const workflowGuardStats = { checked: 0, refused: 0, last: null };

class Gone extends Error {}

// Signature of everything under .github/workflows at `rev` (sorted "name:tree-sha" of every matching folder; "" =
// none). Case-insensitive like the other workflow guards.
export async function workflowsSig(gh, owner, repo, rev) {
  // per-segment encoding: GitHub refuses %2F inside a branch name (e.g. feat/x)
  const root = await gh("GET", `/repos/${owner}/${repo}/git/trees/${enc(rev)}`, undefined, { allow: [404, 422] });
  if (root.status === 404 || root.status === 422) throw new Gone(`commit ${rev} not found in ${owner}/${repo}`);
  if (!Array.isArray(root.data?.tree) || root.data.truncated) throw Error('incomplete root tree');
  const out = [];
  // G8: in a guarded repository the server-code folders count too (merges / ref moves that change them are refused)
  const code = codeGuard().get(`${owner}/${repo}`.toLowerCase());
  if (code) for (const e of root.data.tree || []) if (code.has(String(e.path).toLowerCase())) out.push(`${e.path}:${e.type}:${e.sha}`);
  for (const g of (root.data.tree || []).filter((e) => e.type === "tree" && /^\.github$/i.test(e.path))) {
    const t = await gh("GET", `/repos/${owner}/${repo}/git/trees/${g.sha}`);
    if (!Array.isArray(t.data?.tree) || t.data.truncated) throw Error('incomplete .github tree');
    // Match direct writes: local actions are ordinary code unless separately guarded.
    for (const w of t.data.tree.filter(e=>/^workflows$/i.test(e.path))) out.push(`${g.path}/${w.path}:${w.sha}`);
  }
  return out.sort().join(",");
}

async function mergeBase(gh, owner, repo, base, head) {
  const r = await gh("GET", `/repos/${owner}/${repo}/compare/${enc(base)}...${enc(head)}?per_page=1`, undefined, { allow: [404] });
  if (r.status === 404) throw new Gone(`could not compare ${base}...${head}`);
  const sha = r.data && r.data.merge_base_commit && r.data.merge_base_commit.sha;
  if (!sha) throw new Error(`no merge base for ${base}...${head}`);
  return sha;
}

function refused(stats, what, detail) {
  stats.refused++;
  stats.last = { what, at: new Date().toISOString() };
  return `${what} would change files under .github/workflows/ or guarded server code (${detail}); ${WORKFLOWS_OFF_TEXT}. Nothing was changed`;
}

async function run(stats, what, fn) {
  // TODO 376b: every merge / ref move / fork sync comes through here; with protected paths they are refused like the
  // Worker does (they change files they don't name), whatever the workflow setting.
  const denied = uncheckableWriteRefusal(what);
  if (denied) { stats.checked++; stats.refused++; stats.last = { what, at: new Date().toISOString() }; return denied; }
  if (workflowsAllowed()) return null;
  stats.checked++;
  try { return await fn(); } catch (e) {
    stats.refused++;
    stats.last = { what, at: new Date().toISOString(), error: true };
    return `${what}: could not check whether it changes .github/workflows/ (${String((e && e.message) || e).slice(0, 200)}); ${WORKFLOWS_OFF_TEXT}. Nothing was changed - try again`;
  }
}

// Merging `head` into `base` (branch names or shas).
export function checkMergeWorkflows(gh, owner, repo, base, head, what = "this merge", stats = workflowGuardStats) {
  gh = G(gh);
  return run(stats, what, async () => {
    const mb = await mergeBase(gh, owner, repo, base, head);
    const [a, b] = await Promise.all([workflowsSig(gh, owner, repo, mb), workflowsSig(gh, owner, repo, head)]);
    return a === b ? null : refused(stats, what, `${head} changes them compared with ${base}`);
  });
}

// Merging pull request `number`.
export function checkPullMergeWorkflows(gh, owner, repo, number, stats = workflowGuardStats, pin) {
  gh = G(gh);
  return run(stats, `merging pull request #${number}`, async () => {
    const pr = await gh("GET", `/repos/${owner}/${repo}/pulls/${encodeURIComponent(number)}`, undefined, { allow: [404] });
    if (pr.status === 404) return 'pull request not found';
    const base = pr.data.base && pr.data.base.ref, head = pr.data.head && pr.data.head.sha;
    if (!base || !head) throw new Error("pull request without base / head");
    const mb = await mergeBase(gh, owner, repo, base, head);
    const [a, b] = await Promise.all([workflowsSig(gh, owner, repo, mb), workflowsSig(gh, owner, repo, head)]);
    return a === b ? pin?.(head) ?? null : refused(stats, `merging pull request #${number}`, "the pull request changes them");
  });
}

// Moving / creating refs/<ref> ("heads/x" or "tags/v1") at commit `sha`; `old` = its current commit or null.
export function checkRefWorkflows(gh, owner, repo, ref, sha, old, stats = workflowGuardStats) {
  gh = G(gh);
  const what = `moving refs/${ref} to ${String(sha).slice(0, 12)}`;
  return run(stats, what, async () => {
    let target;
    for(let depth=0;;depth++){
      try {target=await workflowsSig(gh,owner,repo,sha);break}
      catch(e){
        if(!(e instanceof Gone) || depth>=16)throw e;
        const tag=await gh('GET',`/repos/${owner}/${repo}/git/tags/${enc(sha)}`);
        const obj=tag.data?.object;
        if(!obj?.sha || !['tag','commit'].includes(obj.type))throw e;
        sha=obj.sha;
      }
    }
    // An orphan branch with no protected content needs no common ancestor.
    if(!old && !target && ref.startsWith('heads/'))return null;
    if (old) {
      let prev = null;
      try { prev = await workflowsSig(gh, owner, repo, old); } catch (e) { if (!(e instanceof Gone)) throw e; }
      if (prev === target) return null;
    }
    const info = await gh("GET", `/repos/${owner}/${repo}`);
    const def = info.data && info.data.default_branch;
    if (!def) throw new Error("no default branch");
    if(def===sha)return null;
    const matched = await matchingRefBase(def,
      async base => {
        // The default tree already matched or differed before this fallback.
        // An unrelated branch has no additional historical baseline.
        try {return await mergeBase(gh,owner,repo,base,sha)}
        catch(e){if(e instanceof Gone && !old && ref.startsWith('heads/'))return null;throw e}
      },
      async base => await workflowsSig(gh, owner, repo, base) === target);
    if (matched) return null;
    return refused(stats, what, `that commit has workflow files that are not on ${old ? `refs/${ref} or ` : ""}${def}`);
  });
}

async function currentRef(gh, owner, repo, ref) {
  const r = await gh("GET", `/repos/${owner}/${repo}/git/ref/${enc(ref)}`, undefined, { allow: [404] });
  return r.status === 404 || !r.data || !r.data.object ? null : r.data.object.sha;
}

async function releaseGuard(gh,o,r,tag,target,stats) {
  if(workflowsAllowed() || !tag)return null;
  const ref='tags/'+tag;
  try {
    if(await currentRef(gh,o,r,ref))return null;
    const rev=target || (await gh('GET',`/repos/${o}/${r}`)).data?.default_branch;
    if(!rev)throw Error();
    return await checkRefWorkflows(gh,o,r,ref,rev,null,stats);
  }catch{return 'Could not verify release tag workflows. Nothing was changed'}
}

// github_api calls that merge or move refs. Returns a refusal text or null. `call` = parseApiCall result.
export async function checkApiWorkflows(gh, call, body={}, readRef = currentRef, stats = workflowGuardStats) {
  if (!call || call.graphql || !call.write || call.scope !== "repo") return null;
  gh = G(gh);
  const { owner, repo } = call;
  const rest = call.path.replace(/^\/repos\/[^/]+\/[^/]+/, "");
  // baOC02 PR #409 round 5: GitHub accepts percent-encoded segments (/pulls/%34%32/merge) - match the decoded path too
  const drest = decodedPath(rest);
  let m;
  if(call.method==='POST' && /^\/releases\/?$/.test(drest))
    return releaseGuard(gh,owner,repo,body?.tag_name,body?.target_commitish,stats);
  if(call.method==='PATCH' && /^\/releases\/\d+\/?$/.test(drest) && !workflowsAllowed() && (body?.tag_name || body?.target_commitish)){
    const tag=body.tag_name || (await gh('GET',call.path)).data?.tag_name;
    if(!tag)return 'Could not verify release tag. Nothing was changed';
    return releaseGuard(gh,owner,repo,tag,body.target_commitish,stats);
  }
  if (call.method === "PUT" && (m = /^\/pulls\/(\d+)\/merge\/?$/.exec(drest)))
    return checkPullMergeWorkflows(gh,owner,repo,m[1],stats,sha=>{
      if(Array.isArray(body) || (body.sha && body.sha!==sha))return 'Pull request head changed. Nothing was changed';
      body.sha=sha;
    });
  if (call.method === "POST" && /^\/merges\/?$/.test(drest) && body?.base && body.head){
    const label=`merging ${body.head} into ${body.base}`;
    if(!workflowsAllowed() && !/^[a-f0-9]{40}$/i.test(body.head)){
      const tip=await currentRef(gh,owner,repo,'heads/'+body.head);
      if(!tip)return `${label}: cannot resolve head. Nothing was changed`;
      body.head=tip;
    }
    return checkMergeWorkflows(gh,owner,repo,String(body.base),String(body.head),label,stats);
  }
  if (call.method === "POST" && /^\/git\/refs\/?$/.test(drest) && body && typeof body.ref === "string" && body.sha) {
    const ref = body.ref.replace(/^refs\//, "");
    if (/^(heads|tags)\//.test(ref)) return checkRefWorkflows(gh, owner, repo, ref, String(body.sha), null, stats);
  }
  const pm = call.method === "PATCH" && body && body.sha ? (/^\/git\/refs\/((?:heads|tags)\/.+?)\/?$/.exec(rest) || /^\/git\/refs\/((?:heads|tags)\/.+?)\/?$/.exec(drest)) : null;
  if (pm) {
    m = pm;
    let ref = m[1]; try { ref = decodeURIComponent(m[1]); } catch { /* already decoded */ }
    const old = readRef ? await readRef(gh, owner, repo, ref).catch(() => null) : null;
    return checkRefWorkflows(gh, owner, repo, ref, String(body.sha), old, stats);
  }
  return null;
}

// gh_run (found 2026-12-11): two gh commands change a branch without a file write and never reached the checks above -
// `gh pr merge` (also with --auto: GitHub merges later) and `gh repo sync` (brings the parent's branch into a fork).
// Options that take a value, per command, so the value is not mistaken for the pull request number.
const PR_MERGE_VALUE_OPTS = new Set(["--body", "-b", "--body-file", "-F", "--subject", "-t", "--author-email", "-A", "--match-head-commit"]);
function ghPositionals(args, valueOpts) {
  const out = [];
  for (let i = 2; i < args.length; i++) {
    const a = String(args[i]);
    if (a.startsWith("-") && a !== "-") { if (!a.includes("=") && valueOpts.has(a)) i++; continue; }
    out.push(a);
  }
  return out;
}
function ghOption(args, names) {
  for (let i = 2; i < args.length; i++) {
    const a = String(args[i]);
    for (const n of names) {
      if (a === n) return args[i + 1] === undefined ? null : String(args[i + 1]);
      if (n.startsWith("--") && a.startsWith(`${n}=`)) return a.slice(n.length + 1);
    }
  }
  return null;
}

// `call` = parseGhCall result, `args` = the gh argument list. Returns a refusal text or null.
export function checkGhWorkflows(gh, call, args, stats = workflowGuardStats) {
  if (!call || call.error || !Array.isArray(args)) return null;
  const { owner, repo } = call;
  if(call.group==='release' && ['create','edit'].includes(call.sub)){
    const values=new Set(['--notes','-n','--notes-file','-F','--title','-t','--target','--discussion-category','--notes-start-tag']);
    values.add('--tag');
    let tag,target,rename;
    for(let i=2;i<args.length;i++){
      const arg=args[i];
      if(arg==='--'){tag??=args[i+1];break}
      if(!arg.startsWith('-')){tag??=arg;continue}
      const name=arg.split('=')[0];
      if(!values.has(name))continue;
      const value=arg.includes('=')?arg.slice(name.length+1):args[++i];
      if(name==='--target')target=value;
      if(name==='--tag')rename=value;
    }
    if(call.sub==='edit' && !target && !rename)return null;
    return releaseGuard(G(gh),owner,repo,rename||tag,target,stats);
  }
  if (call.group === "pr" && call.sub === "merge") {
    const n = ghPositionals(args, PR_MERGE_VALUE_OPTS)[0];
    if (n !== undefined && /^\d+$/.test(n)) return checkPullMergeWorkflows(gh,owner,repo,Number(n),stats,sha=>{
      let expected;
      for(let i=2;i<args.length && args[i]!=='--';i++){
        const key=args[i].split('=')[0];
        if(!PR_MERGE_VALUE_OPTS.has(key))continue;
        const v=args[i].includes('=')?args[i].slice(key.length+1):args[++i];
        if(key==='--match-head-commit')expected=v;
      }
      if(expected!==undefined && expected!==sha)return 'Cannot pin --match-head-commit: pull request head changed. Nothing was changed';
      if(!expected)call.checkedHead=sha;
    });
    return run(stats, "gh pr merge", async () => {
      stats.refused++;
      stats.last = { what: "gh pr merge", at: new Date().toISOString() };
      return `gh pr merge: give the pull request NUMBER (e.g. ["pr","merge","12","--squash"]) so the merge can be checked for .github/workflows/ changes; ${WORKFLOWS_OFF_TEXT}. Nothing was changed`;
    });
  }
  if (call.group === "repo" && call.sub === "sync") {
    const cw = copyWriteRefusal("gh repo sync"); // 2026-12-15 copy_needs_workflows
    if (cw) { stats.checked++; stats.refused++; stats.last = { what: "gh repo sync", at: new Date().toISOString() }; return Promise.resolve(cw); }
    const g = G(gh);
    const what = `gh repo sync of ${owner}/${repo}`;
    return run(stats, what, async () => {
      const info = await g("GET", `/repos/${owner}/${repo}`);
      const d = info.data || {};
      const branch = ghOption(args, ["--branch", "-b"]) || d.default_branch;
      const src = ghOption(args, ["--source", "-s"]) || (d.parent && d.parent.full_name);
      if (!src) return null; // not a fork and no --source: gh refuses it itself
      const [so, sr] = String(src).split("/");
      if (!so || !sr || !branch) throw new Error(`can't tell the source (${src}) or branch (${branch})`);
      const [mine, theirs] = await Promise.all([workflowsSig(g, owner, repo, branch), workflowsSig(g, so, sr, branch)]);
      return mine === theirs ? null : refused(stats, what, `${src} ${branch} has other workflow files than ${owner}/${repo} ${branch}`);
    });
  }
  return null;
}
