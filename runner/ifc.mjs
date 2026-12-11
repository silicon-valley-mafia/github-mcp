// custom GitHub MCP - information-flow labels on tool results (research #83 item 33). Same schema and policy as the
// official server's `ifc_labels` feature (github-mcp-server pkg/ifc, v2.3.0): result._meta.ifc =
// { integrity: trusted|untrusted, confidentiality: public|private }. A client with an IFC engine can then keep
// attacker-writable text (public issues, PR bodies, files anyone can land by pull request) away from instruction
// slots, and private data away from public sinks. A missing label means UNKNOWN, never "safe".
//   official + hosted tools: the official server labels them itself (run.sh / makeRemote turn on `ifc_labels`)
//   our tools (here):
//     content  - file / blob / folder / grep / PR / comment / check / fetch reads: private repo -> private+trusted
//                (only collaborators can write it), public repo -> public+untrusted (anyone can land content)
//     metadata - writes and repository facts: integrity trusted, confidentiality from the repository
//     search   - joined over every repository in the results (all private -> private+trusted, all public ->
//                public+untrusted, mixed -> private+untrusted, none -> public+untrusted)
//     server   - server_info / wake_runner: private+trusted (this deployment's own settings)
// Repository visibility is looked up (GET /repos/o/r) and cached for 10 minutes; a failed lookup leaves the label out
// rather than guess. Error results are never labelled. Setting IFC_LABELS: on (default) | off.
import { parseResearchId } from "../worker/src/research-ids.js";
import { DRY_RUN_TOOLS } from "../worker/src/profiles.js";
import { internalGh } from "./call-context.mjs";

export const PT = Object.freeze({ integrity: "trusted", confidentiality: "private" });
export const PU = Object.freeze({ integrity: "untrusted", confidentiality: "private" });
export const UT = Object.freeze({ integrity: "trusted", confidentiality: "public" });
export const UU = Object.freeze({ integrity: "untrusted", confidentiality: "public" });

const CONTENT = new Set(["read_file_any_size", "read_blob", "read_file_padded", "list_files", "grep_repo", "download_folder", "fetch_url",
  "read_pull_requests", "repo_overview", "read_issue_comments", "wait_for_checks", "search_job_log", "fetch", "git_session_open", "gh_run"]);
const METADATA = new Set(["write_binary", "commit_files", "append_text", "patch_text", "copy_path", "concat_parts", "update_ref",
  "delete_branch", "update_repository", "issue_dependencies", "sub_issues", "actions_cleanup", "upload_release_asset",
  "milestones", "git_push", "git_branch_transfer", "delete_repository", "wiki", "undo_commit"]);
const SERVER = new Set(["server_info", "wake_runner", "delete_upload", "upload_chunk"]);

export const contentLabel = (isPrivate) => (isPrivate ? PT : UU);
export const metadataLabel = (isPrivate) => (isPrivate ? PT : UT);
export function joinSearch(visibilities) {
  if (!visibilities.length) return UU;
  const anyPrivate = visibilities.some(Boolean), anyPublic = visibilities.some((v) => !v);
  if (anyPrivate && anyPublic) return PU;
  return anyPrivate ? PT : UU;
}

// The repository a call is about, or null (then: no label).
export function repoOf(tool, a = {}) {
  if (tool === "fetch") { const p = parseResearchId(a.id); return p.error ? null : { owner: p.owner, repo: p.repo }; }
  if (tool === "github_api") {
    const m = /^\/repos\/([^/?#]+)\/([^/?#]+)/.exec(String(a.path || ""));
    return m ? { owner: m[1], repo: m[2] } : null;
  }
  if (tool === "milestones" && a.action === "list") return a.owner && a.repo ? { owner: a.owner, repo: a.repo } : null;
  return a.owner && a.repo ? { owner: a.owner, repo: a.repo } : null;
}

export function ifcEnabled(env = process.env) {
  return String(env.IFC_LABELS ?? "").trim().toLowerCase() !== "off";
}

export function makeLabeler({ gh, env = process.env, now = () => Date.now(), ttlMs = 600000 }) {
  const enabled = ifcEnabled(env);
  const cache = new Map(); // "o/r" -> { priv, at }
  const st = { enabled, labelled: 0, unlabelled: 0, lookups: 0, lookup_failures: 0, last_failure: null };

  async function isPrivate(owner, repo) {
    const k = `${owner}/${repo}`.toLowerCase();
    const hit = cache.get(k);
    if (hit && now() - hit.at < ttlMs) return hit.priv;
    st.lookups++;
    try {
      const d = (await internalGh("labels", gh)("GET", `/repos/${owner}/${repo}`)).data; // #157
      if (!d || typeof d.private !== "boolean") throw new Error("no visibility");
      cache.set(k, { priv: d.private, at: now() });
      if (cache.size > 2000) cache.delete(cache.keys().next().value);
      return d.private;
    } catch (e) {
      st.lookup_failures++;
      // Live 2026-12-10: 2 of 3 lookups failed with no way to tell why. Keep the repository and a short reason.
      st.last_failure = { at: new Date(now()).toISOString(), repo: `${owner}/${repo}`, why: String((e && e.message) || e).slice(0, 120) };
      return null;
    }
  }

  // tool, its arguments, its (successful) output -> label or null.
  async function labelFor(tool, args = {}, out) {
    if (!enabled) return null;
    let label = null;
    if (SERVER.has(tool)) label = PT;
    else if (tool === "search") {
      const repos = [...new Set((out && Array.isArray(out.results) ? out.results : [])
        .map((r) => { const p = parseResearchId(r && r.id); return p.error ? null : `${p.owner}/${p.repo}`; }).filter(Boolean))];
      const vis = await Promise.all(repos.map((x) => { const [o, r] = x.split("/"); return isPrivate(o, r); }));
      label = vis.includes(null) ? null : joinSearch(vis);
    } else if (tool === "create_repository_from_template") {
      label = out && typeof out.private === "boolean" ? metadataLabel(out.private) : null;
    } else if (CONTENT.has(tool) || METADATA.has(tool) || tool === "github_api") {
      const r = repoOf(tool, args);
      const priv = r ? await isPrivate(r.owner, r.repo) : null;
      const content = CONTENT.has(tool) || tool === "github_api" || (tool === "milestones" && args.action === "list") ||
        (tool === "wiki" && ["list", "read", "search"].includes(args.action)) || // wiki pages are user content
        (args.dry_run === true && DRY_RUN_TOOLS.has(tool)); // a dry run shows file text (diffs)

      if (priv !== null) label = content ? contentLabel(priv) : metadataLabel(priv);
    }
    if (label) st.labelled++; else st.unlabelled++;
    return label ? { ...label } : null;
  }

  return { labelFor, stats: () => ({ ...st, cached_repos: cache.size }) };
}
