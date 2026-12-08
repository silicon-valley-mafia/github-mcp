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
import { workflowsAllowed, WORKFLOWS_OFF_TEXT, internalGh } from "./call-context.mjs";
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
  const out = [];
  for (const g of (root.data.tree || []).filter((e) => e.type === "tree" && /^\.github$/i.test(e.path))) {
    const t = await gh("GET", `/repos/${owner}/${repo}/git/trees/${g.sha}`);
    for (const w of (t.data.tree || []).filter((e) => /^workflows$/i.test(e.path))) out.push(`${g.path}/${w.path}:${w.sha}`);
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
  return `${what} would change files under .github/workflows/ (${detail}); ${WORKFLOWS_OFF_TEXT}. Nothing was changed`;
}

async function run(stats, what, fn) {
  if (workflowsAllowed()) return null;
  stats.checked++;
  try { return await fn(); } catch (e) {
    if (e instanceof Gone) return null; // GitHub gives its own 404 for the call itself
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
export function checkPullMergeWorkflows(gh, owner, repo, number, stats = workflowGuardStats) {
  gh = G(gh);
  return run(stats, `merging pull request #${number}`, async () => {
    const pr = await gh("GET", `/repos/${owner}/${repo}/pulls/${encodeURIComponent(number)}`, undefined, { allow: [404] });
    if (pr.status === 404) throw new Gone("no such pull request");
    const base = pr.data.base && pr.data.base.ref, head = pr.data.head && pr.data.head.sha;
    if (!base || !head) throw new Error("pull request without base / head");
    const mb = await mergeBase(gh, owner, repo, base, head);
    const [a, b] = await Promise.all([workflowsSig(gh, owner, repo, mb), workflowsSig(gh, owner, repo, head)]);
    return a === b ? null : refused(stats, `merging pull request #${number}`, "the pull request changes them");
  });
}

// Moving / creating refs/<ref> ("heads/x" or "tags/v1") at commit `sha`; `old` = its current commit or null.
export function checkRefWorkflows(gh, owner, repo, ref, sha, old, stats = workflowGuardStats) {
  gh = G(gh);
  const what = `moving refs/${ref} to ${String(sha).slice(0, 12)}`;
  return run(stats, what, async () => {
    const target = await workflowsSig(gh, owner, repo, sha);
    if (old) {
      let prev = null;
      try { prev = await workflowsSig(gh, owner, repo, old); } catch (e) { if (!(e instanceof Gone)) throw e; }
      if (prev === target) return null;
    }
    const info = await gh("GET", `/repos/${owner}/${repo}`);
    const def = info.data && info.data.default_branch;
    if (!def) throw new Error("no default branch");
    if (await workflowsSig(gh, owner, repo, def) === target) return null;
    const mb = await mergeBase(gh, owner, repo, def, sha);
    if (await workflowsSig(gh, owner, repo, mb) === target) return null;
    return refused(stats, what, `that commit has workflow files that are not on ${old ? `refs/${ref} or ` : ""}${def}`);
  });
}

async function currentRef(gh, owner, repo, ref) {
  const r = await gh("GET", `/repos/${owner}/${repo}/git/ref/${enc(ref)}`, undefined, { allow: [404] });
  return r.status === 404 || !r.data || !r.data.object ? null : r.data.object.sha;
}

// github_api calls that merge or move refs. Returns a refusal text or null. `call` = parseApiCall result.
export async function checkApiWorkflows(gh, call, body, readRef = currentRef, stats = workflowGuardStats) {
  if (!call || call.graphql || !call.write || call.scope !== "repo") return null;
  gh = G(gh);
  const { owner, repo } = call;
  const rest = call.path.replace(/^\/repos\/[^/]+\/[^/]+/, "");
  let m;
  if (call.method === "PUT" && (m = /^\/pulls\/(\d+)\/merge\/?$/.exec(rest))) return checkPullMergeWorkflows(gh, owner, repo, m[1], stats);
  if (call.method === "POST" && /^\/merges\/?$/.test(rest) && body && body.base && body.head) return checkMergeWorkflows(gh, owner, repo, String(body.base), String(body.head), `merging ${body.head} into ${body.base}`, stats);
  if (call.method === "POST" && /^\/git\/refs\/?$/.test(rest) && body && typeof body.ref === "string" && body.sha) {
    const ref = body.ref.replace(/^refs\//, "");
    if (/^(heads|tags)\//.test(ref)) return checkRefWorkflows(gh, owner, repo, ref, String(body.sha), null, stats);
  }
  if (call.method === "PATCH" && (m = /^\/git\/refs\/((?:heads|tags)\/.+?)\/?$/.exec(rest)) && body && body.sha) {
    const ref = decodeURIComponent(m[1]);
    const old = readRef ? await readRef(gh, owner, repo, ref).catch(() => null) : null;
    return checkRefWorkflows(gh, owner, repo, ref, String(body.sha), old, stats);
  }
  return null;
}
