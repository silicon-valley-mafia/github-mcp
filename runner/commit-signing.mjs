// Unsigned bot commits by default (owner 2026-12-09: "verified tag only if it is deliberate").
//
// GitHub signs a commit with its own key and shows "Verified" whenever a GitHub App creates it through the API
// WITHOUT custom author / committer information (docs: "Signature verification for bots"). So every write of the
// reserve app (svm-mcp-reserve) looked verified - which reads like a deliberate, checked signature. Now:
//   - our own requests (token-pool fetch): a commit-creating request sent with the app token gets the bot as explicit
//     committer + author -> GitHub does not sign it (same bot name and avatar, no badge);
//   - the official push_files / create_or_update_file / delete_file (GitHub's own server builds those requests, we
//     cannot change them) run through our own commit code (commitChanges) whenever they would use the app token;
//   - deliberate signing: argument `signed: true` on the call, or BOT_COMMIT_SIGNING=on for the whole server.
// Commits made with a personal token are never signed by GitHub, so they are left alone.
// Not covered: merge commits GitHub makes itself (merge_pull_request, update branch) - GitHub signs those as
// web-flow for every token type; that is GitHub's merge, not an agent's commit.
import { commitSigningRequested } from "./call-context.mjs";

export const signingStats = { unsigned: 0, signed_on_request: 0, routed_official: 0, route_errors: 0, last: null };

export function signingWanted(env = process.env) {
  return commitSigningRequested() || String(env.BOT_COMMIT_SIGNING || "").trim().toLowerCase() === "on";
}

const API_PREFIX = /^https:\/\/api\.github\.com/i;
// POST /repos/o/r/git/commits and PUT / DELETE /repos/o/r/contents/<path> create commits.
export function isCommitCreate(method, url) {
  const m = String(method || "GET").toUpperCase();
  const p = String(url || "").replace(API_PREFIX, "").split("?")[0];
  if (m === "POST" && /^\/repos\/[^/]+\/[^/]+\/git\/commits\/?$/.test(p)) return true;
  return (m === "PUT" || m === "DELETE") && /^\/repos\/[^/]+\/[^/]+\/contents\/./.test(p);
}

// body: JSON text or a plain object. Adds committer / author = who where missing. A body with its own signature, a
// body that already names both, raw bytes or non-JSON text are returned unchanged (same reference).
export function addCommitter(body, who) {
  let o;
  if (typeof body === "string") { try { o = JSON.parse(body); } catch { return body; } }
  else if (body && typeof body === "object" && !(body instanceof Uint8Array)) o = body;
  else return body;
  if (!o || typeof o !== "object" || Array.isArray(o) || o.signature) return body;
  if (o.committer && o.author) return body;
  const out = { ...o, committer: o.committer || who, author: o.author || who };
  return typeof body === "string" ? JSON.stringify(out) : out;
}

// The bot's own git identity: "<slug>[bot]" with GitHub's noreply address (links the commit to the bot account).
export function botIdentityFrom(slug, id) {
  if (!slug) return { name: "github-mcp[bot]", email: "github-mcp-bot@users.noreply.github.com" };
  const name = `${slug}[bot]`;
  return { name, email: id ? `${id}+${name}@users.noreply.github.com` : `${name}@users.noreply.github.com` };
}

export const UNSIGNED_ROUTE_TOOLS = new Set(["push_files", "create_or_update_file", "delete_file"]);

const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");
const clean = (p) => String(p || "").replace(/^\/+/, "");

async function currentBlob(gh, owner, repo, p, ref) {
  const r = await gh("GET", `/repos/${owner}/${repo}/contents/${encPath(p)}?ref=${encodeURIComponent(ref)}`, undefined, { allow: [404] });
  if (r.status === 404) return null;
  if (Array.isArray(r.data)) throw new Error(`${p} is a folder; nothing written`);
  return r.data && r.data.sha ? r.data.sha : null;
}

// The token source the official tool would run with - the same order as server.mjs makeCallOfficial: a repository
// rule, then an extra token for the repository, then the pool's current pick (explicit token choice, rate-limit switch,
// connection limits). Anything unclear -> null (the official tool runs unchanged). Inside the rerouted write every
// GitHub request still goes through pool.fetch, so a rate-limited app switches to the main token mid-write exactly as
// before (those requests are then plain PAT commits - never signed anyway).
export async function officialTokenName(pool, tool, owner, repo) {
  try {
    if (pool.ruleToken) {
      const rt = pool.ruleToken({ owner, repo, write: true });
      if (rt && rt.error) return null;
      if (rt) return rt.src ? rt.src.name : `extra:${rt.name}`; // no src = an extra (other-account) token
    }
    if (pool.extraFor) {
      const ex = await pool.extraFor({ owner, repo, write: true });
      if (ex) return `extra:${ex.name || ""}`;
    }
    const tok = pool.current(tool);
    return tok ? pool.nameOf(tok) : null;
  } catch { return null; }
}

const fail = (name, m) => ({ content: [{ type: "text", text: `${name} failed: ${m}` }], isError: true });

// (name, args) -> MCP tool result, or null = not ours (the official server runs the call as before).
// pool: { current(tool) -> token, nameOf(token) -> source name }. commitChanges: aggregator.mjs commitChanges.
export function makeUnsignedOfficialWrites({ gh, pool, commitChanges, env = process.env, stats = signingStats }) {
  return async (name, args) => {
    if (!UNSIGNED_ROUTE_TOOLS.has(name) || !args || typeof args !== "object" || !pool || !commitChanges) return null;
    if (signingWanted(env)) return null;
    const { owner, repo, branch, message } = args;
    if (![owner, repo, branch, message].every((x) => typeof x === "string" && x)) return null; // GitHub's own error
    if ((await officialTokenName(pool, name, owner, repo)) !== "app") return null;
    let files;
    if (name === "push_files") {
      if (!Array.isArray(args.files) || !args.files.length || !args.files.every((f) => f && typeof f.path === "string" && typeof f.content === "string")) return null;
      files = args.files.map((f) => ({ path: clean(f.path), bytes: Buffer.from(f.content, "utf8") }));
    } else if (name === "create_or_update_file") {
      if (typeof args.path !== "string" || typeof args.content !== "string") return null;
      files = [{ path: clean(args.path), bytes: Buffer.from(args.content, "utf8") }];
    } else {
      if (typeof args.path !== "string") return null;
      files = [{ path: clean(args.path), delete: true }];
    }
    const p0 = files[0].path;
    const build = async (head) => {
      if (name === "create_or_update_file") {
        const cur = await currentBlob(gh, owner, repo, p0, head);
        if (cur && !args.sha) throw new Error(`"sha" wasn't supplied: ${p0} already exists on ${branch} (blob ${cur}); pass its sha to update it; nothing written`);
        if (args.sha && cur !== args.sha) throw new Error(`${p0} does not match ${args.sha} (it is ${cur || "missing"} on ${branch}); nothing written`);
      } else if (name === "delete_file") {
        const cur = await currentBlob(gh, owner, repo, p0, head);
        if (!cur) throw new Error(`${p0} not found on ${branch}; nothing written`);
        if (args.sha && cur !== args.sha) throw new Error(`${p0} does not match ${args.sha} (it is ${cur} on ${branch}); nothing written`);
      }
      return files;
    };
    try {
      const r = await commitChanges(gh, { owner, repo, branch, message, build });
      if (!r || !r.commit) throw new Error("nothing was committed");
      stats.routed_official++;
      stats.last = { tool: name, at: new Date().toISOString() };
      const commit = { sha: r.commit, message, html_url: `https://github.com/${owner}/${repo}/commit/${r.commit}` };
      let out;
      if (name === "push_files") out = { ref: `refs/heads/${branch}`, object: { sha: r.commit, type: "commit" }, commit, files: Object.keys(r.files || {}).length };
      else if (name === "create_or_update_file") {
        const f = (r.files || {})[p0] || {};
        out = { content: { name: p0.split("/").pop(), path: p0, sha: f.blob_sha || null, size: f.bytes ?? null }, commit };
      } else out = { content: null, commit };
      out.unsigned_bot_commit = true;
      out.note = "written by the runner as an unsigned bot commit (pass signed: true for a GitHub-signed one)";
      return { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], isError: false };
    } catch (e) {
      stats.route_errors++;
      return fail(name, String((e && e.message) || e));
    }
  };
}
